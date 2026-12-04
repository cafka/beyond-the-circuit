import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { inspect } from "node:util";
import {
  ViewerProjectionSchema,
  type EducationalCardLocale,
  type ViewerProjection,
} from "@btc/shared";
import {
  ArtifactLifecycleCoordinator,
  GlbValidator,
  OperationalRecorder,
} from "../src/catalog/application";
import {
  buildPythonOcpConverterArguments,
  normalizeGlbNodeName,
  parseGlbNamedMeshNodes,
  parseGlbRenderMetrics,
  parseGlbSceneMetadata,
  PYTHON_OCP_PACKAGE_VERSION,
  type GlbNamedMeshNode,
  type GlbRenderMetrics,
} from "../src/catalog/application/groupedRealCycleSupport";
import { LocalArtifactStore } from "../src/catalog/infrastructure/artifacts/localArtifactStore";
import { IsolatedProcessCadConverter } from "../src/catalog/infrastructure/conversion/cadConverter";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CatalogPublicationSnapshotRepository,
  CatalogRepository,
  EvidenceRepository,
  OperationRepository,
  ProvenanceRepository,
  SourceRepository,
  openMigratedCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";

const ROOT = resolve(import.meta.dirname, "../../..");
const DB = resolve(ROOT, "data/catalog/catalog.sqlite");
const ARTIFACT_ROOT = resolve(ROOT, "data/catalog-artifacts");
const WORK_ROOT = resolve(ROOT, "data/catalog-workspaces");
const WEB_ROOT = resolve(ROOT, "packages/web");
const CONVERTER_SCRIPT = resolve(ROOT, "packages/server/scripts/convert-step.py");
const MAX_OUTPUT_BYTES = 500 * 1024 * 1024;
const CONVERTER_ID = "btc-opencascade-step-glb";
const CONVERTER_VERSION = "1.1.0";
const PARAMETER_VERSION = "2.0";
const MAX_OFFICIAL_CAD_PARTS = 24;
const BASELINE: GlbRenderMetrics = {
  fileBytes: 50_632_456,
  nodes: 4_287,
  meshes: 2_711,
  primitives: 45_689,
  triangles: 1_198_922,
  materials: 27,
  textures: 0,
  images: 0,
  buffers: 1,
  animations: 0,
  estimatedDrawCalls: 45_689,
};

function redactDiagnosticSecrets(value: string): string {
  let sanitized = value;
  const configuredSecrets = Object.entries(process.env)
    .filter(([name, secret]) =>
      /(?:api[_-]?key|token|secret|password|authorization|credential)/i.test(name)
      && typeof secret === "string"
      && secret.length > 0)
    .map(([, secret]) => secret!)
    .sort((left, right) => right.length - left.length);
  for (const secret of configuredSecrets) sanitized = sanitized.replaceAll(secret, "[REDACTED]");
  return sanitized
    .replace(/\b(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:api[_-]?key|key|token|access_token|auth|authorization|signature|sig|password|secret)=)[^&#\s]*/gi, "$1[REDACTED]")
    .replace(/(\b(?:api[_-]?key|token|secret|password|authorization|credential)s?\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi, "$1[REDACTED]");
}

function formatDiagnosticError(error: unknown): string {
  const seen = new Set<object>();
  const sections: string[] = [];
  const visit = (value: unknown, label: string): void => {
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) {
        sections.push(`[${label}] [circular error reference]`);
        return;
      }
      seen.add(value);
    }
    if (value instanceof Error) {
      sections.push(`[${label}]\n${value.stack ?? `${value.name}: ${value.message}`}`);
      if (value instanceof AggregateError) {
        [...value.errors].forEach((nested, index) => visit(nested, `${label}.errors[${index}]`));
      }
      if (value.cause !== undefined) visit(value.cause, `${label}.cause`);
      return;
    }
    sections.push(`[${label}]\n${inspect(value, { depth: null, breakLength: 120 })}`);
  };
  visit(error, "error");
  return redactDiagnosticSecrets(sections.join("\n"));
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function collect(input: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input) { chunks.push(chunk); size += chunk.byteLength; }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function pythonRuntime(): { executablePath: string; launcherArguments: string[] } {
  const configured = process.env.BTC_CAD_PYTHON?.trim();
  const candidates = configured === undefined || configured.length === 0
    ? [{ command: "py", arguments: ["-3"] }, { command: "python", arguments: [] }, { command: "python3", arguments: [] }]
    : [{ command: configured, arguments: [] }];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate.command, [...candidate.arguments, "-c", "import json,sys; from importlib.metadata import version; print(json.dumps({'executable':sys.executable,'version':version('cadquery-ocp')}))"], {
      cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 30_000, shell: false,
    });
    if (probe.status !== 0 || probe.error !== undefined) continue;
    try {
      const value = JSON.parse(probe.stdout.trim()) as { executable?: unknown; version?: unknown };
      if (typeof value.executable === "string" && value.version === PYTHON_OCP_PACKAGE_VERSION) {
        return { executablePath: value.executable, launcherArguments: [] };
      }
    } catch { /* try next local runtime */ }
  }
  throw new Error(`cadquery-ocp ${PYTHON_OCP_PACKAGE_VERSION} is unavailable`);
}

function requireFixedBaseline(observed: GlbRenderMetrics): void {
  for (const key of Object.keys(BASELINE) as Array<keyof GlbRenderMetrics>) {
    if (observed[key] !== BASELINE[key]) {
      throw new Error(`Active baseline ${key} changed: expected ${BASELINE[key]}, observed ${observed[key]}`);
    }
  }
}

function usefulCadPartNodes(nodes: readonly GlbNamedMeshNode[]): readonly GlbNamedMeshNode[] {
  const normalizedCounts = new Map<string, number>();
  nodes.forEach((node) => normalizedCounts.set(node.normalizedName, (normalizedCounts.get(node.normalizedName) ?? 0) + 1));
  return nodes
    .filter((node) => normalizedCounts.get(node.normalizedName) === 1)
    .filter((node) => node.normalizedName.length >= 3)
    .filter((node) => !/^(?:solid|face|shell|body|part|compound|shape|mesh|node|item|product)[ _.-]*\d*$/iu.test(node.normalizedName))
    .sort((left, right) => left.normalizedName.localeCompare(right.normalizedName, "en") || left.index - right.index)
    .slice(0, MAX_OFFICIAL_CAD_PARTS);
}

function buildOfficialCadPartProjection(input: {
  readonly prior: ViewerProjection;
  readonly locale: EducationalCardLocale;
  readonly nodes: readonly GlbNamedMeshNode[];
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly sourceLocator: string;
  readonly applicability: ViewerProjection["cards"][number]["source_links"][number]["applicability"];
}): Pick<ViewerProjection, "mappings" | "components" | "cards"> {
  const mappings = [...input.prior.mappings];
  const components = [...input.prior.components];
  const cards = [...input.prior.cards];
  const occupiedNodes = new Set(mappings.map((mapping) => mapping.glb_node_name));
  for (const node of input.nodes) {
    if (occupiedNodes.has(node.name)) continue;
    const suffix = digest(`${node.index}:${node.name}`).slice(0, 16);
    const componentId = `official-cad-part-${suffix}`;
    const mappingId = `mapping-official-cad-part-${suffix}`;
    const geometryPartId = `geometry-official-cad-part-${suffix}`;
    const cardId = `card-official-cad-part-${suffix}-${input.locale}`;
    const evidenceId = `evidence-official-cad-node-${suffix}`;
    const identityUnknownId = `unknown-official-cad-identity-${suffix}`;
    const functionUnknownId = `unknown-official-cad-function-${suffix}`;
    const spanish = input.locale === "es";
    mappings.push({
      schema_version: input.prior.schema_version,
      id: mappingId,
      component_id: componentId,
      entity_kind: "component",
      geometry_part_id: geometryPartId,
      glb_node_name: node.name,
      face: "front",
      evidence_ids: [evidenceId],
      selectable: true,
    });
    components.push({
      component_id: componentId,
      entity_kind: "component",
      label: spanish ? `Parte CAD oficial: ${node.name}` : `Official CAD part: ${node.name}`,
      accessible_label: spanish ? `Parte seleccionable del CAD oficial ${node.name}` : `Selectable official CAD part ${node.name}`,
      educational_card_id: cardId,
      faces: {
        front: { available: true, mapping_id: mappingId, geometry_part_id: geometryPartId },
        rear: { available: false, mapping_id: null, geometry_part_id: null },
      },
      evidence_ids: [evidenceId],
    });
    cards.push({
      schema_version: input.prior.schema_version,
      card: {
        schema_version: input.prior.schema_version,
        id: cardId,
        component_id: componentId,
        locale: input.locale,
        title: spanish ? `Parte CAD oficial: ${node.name}` : `Official CAD part: ${node.name}`,
        summary: spanish
          ? `El CAD oficial contiene el nodo «${node.name}». Su identidad eléctrica y su función no están verificadas.`
          : `The official CAD contains the node “${node.name}”. Its electrical identity and function are not verified.`,
        claim_ids: [],
        unknown_attribute_ids: [identityUnknownId, functionUnknownId],
        contradiction_ids: [],
        source_ids: [input.sourceId],
      },
      sections: {
        officially_verified: [],
        nonofficially_supported: [],
        inferred: [],
        contradictions: [],
        unknowns: [
          {
            attribute_id: identityUnknownId,
            label: spanish ? "Identidad eléctrica" : "Electrical identity",
            description: spanish ? "Desconocida; el nombre del nodo CAD no identifica por sí solo un componente eléctrico." : "Unknown; the CAD node name alone does not identify an electrical component.",
            applicability: input.applicability,
          },
          {
            attribute_id: functionUnknownId,
            label: spanish ? "Función" : "Function",
            description: spanish ? "Desconocida; no se infiere una función por la forma o posición." : "Unknown; no function is inferred from shape or position.",
            applicability: input.applicability,
          },
        ],
      },
      source_links: [{
        source_id: input.sourceId,
        label: input.sourceLabel,
        locator: input.sourceLocator,
        applicability: input.applicability,
      }],
    });
    occupiedNodes.add(node.name);
  }
  return { mappings, components, cards };
}

async function main(): Promise<void> {
  const connection = openMigratedCatalogDatabase({ filename: DB, busyTimeoutMs: 5_000 });
  const store = await LocalArtifactStore.create({
    root: ARTIFACT_ROOT, webRoot: WEB_ROOT, sqlitePath: DB, maxArtifactBytes: MAX_OUTPUT_BYTES,
  });
  const lifecycle = new ArtifactLifecycleCoordinator({ store, connection, maxSweepBatch: 100 });
  const recorder = new OperationalRecorder({ repository: new OperationRepository(connection), secrets: [] });
  try {
    const active = connection.prepare(`
      SELECT entry.id AS catalog_entry_id, entry.active_analysis_version_id AS analysis_version_id,
             json_extract(snapshot.viewer_json, '$.glb_artifact.id') AS artifact_id
        FROM catalog_entries AS entry
        JOIN catalog_publication_snapshots AS snapshot
          ON snapshot.catalog_entry_id = entry.id
         AND snapshot.analysis_version_id = entry.active_analysis_version_id
         AND snapshot.locale = 'es'
       WHERE json_extract(snapshot.viewer_json, '$.glb_artifact.id') IS NOT NULL
       ORDER BY snapshot.rowid DESC LIMIT 1
    `).get();
    if (active === undefined || typeof active.catalog_entry_id !== "string"
        || typeof active.analysis_version_id !== "string" || typeof active.artifact_id !== "string") {
      throw new Error("No active published GLB is available for optimized reanalysis");
    }
    const catalogEntryId = active.catalog_entry_id;
    const predecessorAnalysisId = active.analysis_version_id;
    const activeArtifactId = active.artifact_id;
    const artifacts = new ArtifactMetadataRepository(connection);
    const oldArtifact = artifacts.getById(activeArtifactId);
    if (oldArtifact === null || oldArtifact.state !== "active") throw new Error("Active GLB metadata is unavailable");
    const oldBytes = await collect((await store.open(oldArtifact.store_key)).bytes);
    const oldMetrics = parseGlbRenderMetrics(oldBytes);
    requireFixedBaseline(oldMetrics);

    const conversionLink = connection.prepare(`
      SELECT provenance.data_json
        FROM artifact_links AS link JOIN provenance ON provenance.id = link.provenance_id
       WHERE link.artifact_id = ? AND link.role = 'geometry_output'
       ORDER BY link.rowid DESC LIMIT 1
    `).get([oldArtifact.id]);
    if (conversionLink === undefined || typeof conversionLink.data_json !== "string") {
      throw new Error("Active GLB has no conversion provenance");
    }
    const priorProvenance = JSON.parse(conversionLink.data_json) as {
      source_ids?: unknown; artifact_ids?: unknown; resource_attempt_ids?: unknown;
    };
    const sourceId = Array.isArray(priorProvenance.source_ids) && typeof priorProvenance.source_ids[0] === "string"
      ? priorProvenance.source_ids[0] : null;
    const inputArtifactId = Array.isArray(priorProvenance.artifact_ids) && typeof priorProvenance.artifact_ids[0] === "string"
      ? priorProvenance.artifact_ids[0] : null;
    if (sourceId === null || inputArtifactId === null) throw new Error("Conversion provenance omits source or STEP input");
    const sourceRepository = new SourceRepository(connection);
    const priorSource = sourceRepository.getById(sourceId);
    const inputArtifact = artifacts.getById(inputArtifactId);
    if (priorSource === null || inputArtifact === null || inputArtifact.state !== "active") {
      throw new Error("Verified STEP source chain is unavailable");
    }
    await lifecycle.verifyActive(inputArtifact.id);

    const seed = digest(`${predecessorAnalysisId}:${inputArtifact.sha256}:${CONVERTER_ID}@${CONVERTER_VERSION}:${PARAMETER_VERSION}`).slice(0, 16);
    const successorId = `task-19-6-analysis-optimized-${seed}`;
    const analyses = new AnalysisRepository(connection);
    const catalogs = new CatalogRepository(connection);
    let successor = analyses.getById(successorId);
    if (successor === null) {
      const predecessor = analyses.getById(predecessorAnalysisId);
      if (predecessor === null) throw new Error("Published predecessor analysis is unavailable");
      connection.transaction("immediate", (transaction) => {
        catalogs.createSuccessor({
          id: successorId,
          catalogEntryId,
          predecessorId: predecessorAnalysisId,
          schemaVersion: predecessor.analysis.schema_version,
          rulesVersion: "task-19.6-glb-optimization-1.1.0",
          createdAt: new Date().toISOString(),
          supersedeReason: "optimized-glb-renderability",
        }, transaction);
        analyses.initializeSuccessor({
          predecessorId: predecessorAnalysisId,
          successorId,
          identificationSnapshotId: `identification-optimized-${seed}`,
          entityIdsByPredecessorId: Object.fromEntries(predecessor.entities.map((entity, index) => [entity.id, `optimized-${seed}-entity-${index + 1}`])),
        }, transaction);
      });
      successor = analyses.getById(successorId);
    }
    if (successor === null || successor.analysis.status !== "draft") throw new Error("Optimized successor is not mutable");

    const optimizedSourceId = `source-cad-optimized-${seed}`;
    let optimizedSource = sourceRepository.getById(optimizedSourceId);
    if (optimizedSource === null) {
      optimizedSource = sourceRepository.save({
        ...priorSource,
        id: optimizedSourceId,
        analysis_version_id: successorId,
        created_at: new Date().toISOString(),
        accessed_at: null,
        retrieval_result: null,
      });
    }
    const reuseAttemptId = `attempt-step-reuse-${seed}`;
    if (!sourceRepository.listAttempts(optimizedSourceId).some((attempt) => attempt.id === reuseAttemptId)) {
      sourceRepository.appendAttempt({
        schema_version: optimizedSource.schema_version,
        id: reuseAttemptId,
        source_id: optimizedSourceId,
        operation_id: `reuse-verified-step-${seed}`,
        started_at: new Date().toISOString(),
        duration_ms: 0,
        result: "ok",
        request_header_profile: null,
        failure: null,
        artifact_id: inputArtifact.id,
      });
    }

    const runtime = pythonRuntime();
    const converter = new IsolatedProcessCadConverter({
      id: CONVERTER_ID,
      version: CONVERTER_VERSION,
      executableId: "cadquery-ocp",
      executableVersion: PYTHON_OCP_PACKAGE_VERSION,
      executablePath: runtime.executablePath,
      privateWorkingRoot: WORK_ROOT,
      inputFormats: [{ format: "step", extension: "step" }],
      parameterSets: [{ version: PARAMETER_VERSION, rules: {} }],
      fixedEnvironment: {},
      maxInputBytes: MAX_OUTPUT_BYTES,
      receiptFileSuffix: ".receipt.json",
      buildArguments: ({ inputPath, outputPath, inputFormat, inputSha256 }) => buildPythonOcpConverterArguments({
        launcherArguments: runtime.launcherArguments,
        converterScriptPath: CONVERTER_SCRIPT,
        inputPath, outputPath, inputFormat, inputSha256,
      }),
      store, artifactLifecycle: lifecycle, connection, recorder, nextId: randomUUID,
    });
    const outputArtifactId = `artifact-rpi5-optimized-glb-${seed}`;
    let newArtifact = artifacts.getById(outputArtifactId);
    const conversionProvenanceId = `provenance-cad-optimized-${seed}`;
    if (newArtifact === null) {
      const conversion = await converter.convert({
        schemaVersion: successor.analysis.schema_version,
        analysisVersionId: successorId,
        operationId: `task-19-6-cad-optimize-${seed}`,
        correlationId: "task-19-6-glb-optimization",
        input: { artifactId: inputArtifact.id, sha256: inputArtifact.sha256, format: "step" },
        parameters: { version: PARAMETER_VERSION, values: {} },
        limits: {
          network_attempts: 1, conversion_attempts: 1, concurrent_operations: 1, redirects: 1,
          response_bytes: 1, decompressed_bytes: 1, operation_timeout_ms: 600_000,
          converter_cpu_ms: 600_000, converter_output_bytes: MAX_OUTPUT_BYTES,
        },
        authorization: null,
        provenance: { sourceIds: [optimizedSourceId], resourceAttemptIds: [reuseAttemptId] },
        outputArtifactId,
        provenanceId: conversionProvenanceId,
        artifactLinkId: `link-cad-optimized-${seed}`,
      }, new AbortController().signal);
      if (!conversion.ok) throw new Error(`Optimized conversion failed: ${conversion.message}`);
      newArtifact = conversion.artifact;
    }
    await lifecycle.verifyActive(newArtifact.id);
    const newBytes = await collect((await store.open(newArtifact.store_key)).bytes);
    const newMetrics = parseGlbRenderMetrics(newBytes);
    const sceneMetadata = parseGlbSceneMetadata(newBytes);
    const namedMeshNodes = parseGlbNamedMeshNodes(newBytes);
    const snapshots = new CatalogPublicationSnapshotRepository(connection);
    const priorSnapshots = new Map<EducationalCardLocale, NonNullable<ReturnType<typeof snapshots.get>>>();
    for (const locale of ["es", "en"] as const) {
      const prior = snapshots.get(catalogEntryId, predecessorAnalysisId, locale);
      if (prior === null) throw new Error(`Published ${locale} viewer snapshot is unavailable`);
      priorSnapshots.set(locale, prior);
    }

    const nodeNameCounts = new Map<string, number>();
    namedMeshNodes.forEach((node) => nodeNameCounts.set(node.name, (nodeNameCounts.get(node.name) ?? 0) + 1));
    const priorEs = priorSnapshots.get("es")!;
    const retainedMappings = priorEs.viewer.mappings.filter((mapping) => nodeNameCounts.get(mapping.glb_node_name) === 1);

    const claims = new EvidenceRepository(connection).listClaims(predecessorAnalysisId);
    const exactNodeMappings = new Map<string, { node: GlbNamedMeshNode; evidenceIds: string[] }>();
    const usedExactNodes = new Set(retainedMappings.map((mapping) => mapping.glb_node_name));
    for (const component of priorEs.viewer.components) {
      if (retainedMappings.some((mapping) => mapping.component_id === component.component_id)) continue;
      if (component.educational_card_id === null
          || !priorEs.viewer.cards.some((card) => card.card.id === component.educational_card_id)) continue;
      const identityClaims = claims.filter((claim) => claim.attribute.entity_id === component.component_id
        && (claim.attribute.path === "component.name" || claim.attribute.path === "component.part_number")
        && claim.attribute.state === "officially_verified"
        && typeof claim.attribute.value === "string");
      for (const claim of identityClaims) {
        const officialEvidence = claim.evidenceRecords.filter((evidence) => {
          if (evidence.polarity !== "supports" || evidence.source_id === null) return false;
          return sourceRepository.getById(evidence.source_id)?.official === true;
        });
        if (officialEvidence.length === 0) continue;
        const normalized = normalizeGlbNodeName(claim.attribute.value as string);
        const matchingNodes = namedMeshNodes.filter((node) => node.normalizedName === normalized);
        if (matchingNodes.length === 1 && !usedExactNodes.has(matchingNodes[0]!.name)) {
          exactNodeMappings.set(component.component_id, {
            node: matchingNodes[0]!,
            evidenceIds: officialEvidence.map((evidence) => evidence.id).sort(),
          });
          usedExactNodes.add(matchingNodes[0]!.name);
          break;
        }
      }
    }

    const projectedByLocale = new Map<EducationalCardLocale, ViewerProjection>();
    for (const locale of ["es", "en"] as const) {
      const prior = priorSnapshots.get(locale)!;
      let mappings = prior.viewer.mappings.filter((mapping) => nodeNameCounts.get(mapping.glb_node_name) === 1);
      const components = prior.viewer.components.map((component) => {
        const exact = exactNodeMappings.get(component.component_id);
        if (exact === undefined || mappings.some((mapping) => mapping.component_id === component.component_id)) return component;
        const mappingId = `mapping-official-exact-${digest(`${component.component_id}:${exact.node.name}`).slice(0, 16)}`;
        const geometryPartId = `geometry-official-exact-${digest(`${component.component_id}:${exact.node.name}`).slice(0, 16)}`;
        mappings = [...mappings, {
          schema_version: prior.viewer.schema_version,
          id: mappingId,
          component_id: component.component_id,
          entity_kind: "component",
          geometry_part_id: geometryPartId,
          glb_node_name: exact.node.name,
          face: "front",
          evidence_ids: exact.evidenceIds,
          selectable: true,
        }];
        return {
          ...component,
          faces: { ...component.faces, front: { available: true, mapping_id: mappingId, geometry_part_id: geometryPartId } },
          evidence_ids: [...new Set([...component.evidence_ids, ...exact.evidenceIds])],
        };
      });
      let cards = prior.viewer.cards;
      let projected = { mappings, components, cards };
      if (retainedMappings.length + exactNodeMappings.size === 0) {
        projected = buildOfficialCadPartProjection({
          prior: { ...prior.viewer, mappings, components, cards },
          locale,
          nodes: usefulCadPartNodes(namedMeshNodes),
          sourceId: optimizedSourceId,
          sourceLabel: `${optimizedSource.publisher} — official CAD`,
          sourceLocator: optimizedSource.locator,
          applicability: optimizedSource.applicability,
        });
      }
      const supportedIds = [...new Set(projected.mappings.filter((mapping) => mapping.selectable).map((mapping) => mapping.component_id))];
      const priorComponentCoverage = prior.viewer.coverage.components;
      const priorFront = prior.viewer.coverage.faces.front;
      const frontSupported = ["official-cad-full-model"];
      const frontUnknownPrior = priorFront.unknown_region_ids.filter((id) => !frontSupported.includes(id));
      const frontUnknown = frontUnknownPrior.length > 0 ? frontUnknownPrior : ["component-identity-regions-unverified"];
      const manifestIds = priorComponentCoverage.manifest_id === null ? null : new Set([
        ...priorComponentCoverage.supported_component_ids,
        ...priorComponentCoverage.omitted_component_ids,
        ...priorComponentCoverage.unknown_component_ids,
      ]);
      const coverageSupported = manifestIds === null ? supportedIds : supportedIds.filter((id) => manifestIds.has(id));
      const coverageUnknown = priorComponentCoverage.unknown_component_ids.filter((id) => !coverageSupported.includes(id));
      const coverageOmitted = manifestIds === null
        ? priorComponentCoverage.omitted_component_ids.filter((id) => !coverageSupported.includes(id) && !coverageUnknown.includes(id))
        : [...manifestIds].filter((id) => !coverageSupported.includes(id) && !coverageUnknown.includes(id)).sort();
      const viewer = ViewerProjectionSchema.parse({
        ...prior.viewer,
        analysis_version_id: successorId,
        glb_artifact: { id: newArtifact.id, checksum: newArtifact.sha256, media_type: "model/gltf-binary" },
        available_faces: ["front"],
        face_roots: { front: sceneMetadata.resolvedRootName },
        mappings: projected.mappings,
        components: projected.components,
        cards: projected.cards,
        coverage: {
          ...prior.viewer.coverage,
          faces: {
            ...prior.viewer.coverage.faces,
            front: {
              ...priorFront,
              state: "partial",
              supported_region_ids: frontSupported,
              unknown_region_ids: frontUnknown,
              evidence_ids: [...new Set([...priorFront.evidence_ids, `evidence-official-cad-${seed}`])],
            },
          },
          components: {
            ...priorComponentCoverage,
            supported_component_ids: coverageSupported,
            omitted_component_ids: coverageOmitted,
            unknown_component_ids: coverageUnknown,
          },
        },
      });
      projectedByLocale.set(locale, viewer);
    }

    const validationMappings = projectedByLocale.get("es")!.mappings.map((mapping) => ({
      componentId: mapping.component_id,
      nodeName: mapping.glb_node_name,
      face: mapping.face,
    }));
    const validator = new GlbValidator({
      id: "btc-glb-validator", version: "1.1", store, lifecycle,
      limits: { maxBytes: MAX_OUTPUT_BYTES, maxNodes: 100_000, maxMeshes: 50_000, maxMaterials: 50_000, maxBuffers: 128, maxBufferViews: 200_000, maxAccessors: 200_000, maxPrimitives: 200_000, maxTriangles: 10_000_000, maxTextures: 4_096, maxImages: 4_096, maxDimensionMm: 10_000 },
      allowedExtensions: [], maxDiagnostics: 100, maxDiagnosticBytes: 1_000,
    });
    const validation = await validator.validate({
      validationId: `validation-glb-optimized-${seed}`,
      artifactId: newArtifact.id,
      roots: { faces: { front: sceneMetadata.resolvedRootName }, accessories: [] },
      mappings: validationMappings,
      dimensions: null,
      provenance: { conversionProvenanceId, mappingManifestId: "task-19.6-official-cad-node-mapping-v3", evidenceIds: [] },
    });
    if (!validation.ok) throw new Error(`Optimized GLB validation failed: ${validation.diagnostics.map((item) => item.code).join(",")}`);

    const materiallyMoreRenderable = newMetrics.primitives < oldMetrics.primitives
      && newMetrics.estimatedDrawCalls < oldMetrics.estimatedDrawCalls;
    const hierarchyPreserved = sceneMetadata.renderableMeshNodeIndices.length > 0
      && namedMeshNodes.length > 0;
    const materialsPreserved = newMetrics.materials === oldMetrics.materials && newMetrics.materials > 0;
    const publishable = materiallyMoreRenderable && hierarchyPreserved && materialsPreserved;
    let published = false;
    if (publishable) {
      for (const locale of ["es", "en"] as const) {
        const prior = priorSnapshots.get(locale)!;
        if (snapshots.get(catalogEntryId, successorId, locale) === null) {
          snapshots.save({
            catalogEntryId,
            analysisVersionId: successorId,
            locale,
            viewer: projectedByLocale.get(locale)!,
            gateReport: prior.gateReport,
            createdAt: new Date().toISOString(),
          });
        }
      }
      catalogs.publish({
        analysisVersionId: successorId,
        catalogEntryId,
        expectedActiveAnalysisVersionId: predecessorAnalysisId,
        expectedGeometryRecordId: null,
        publishedAt: new Date().toISOString(),
      });
      published = true;
    }

    const conversionRecord = connection.prepare(`
      SELECT metadata_json FROM operational_records
       WHERE kind = 'cad_conversion' AND json_extract(metadata_json, '$.output_artifact_id') = ?
       ORDER BY rowid DESC LIMIT 1
    `).get([newArtifact.id]);
    const provenance = new ProvenanceRepository(connection).getById(conversionProvenanceId);
    const selectedViewer = projectedByLocale.get("es")!;
    const output = JSON.stringify({
      old: { artifactId: oldArtifact.id, checksum: oldArtifact.sha256, metrics: oldMetrics },
      optimized: { artifactId: newArtifact.id, checksum: newArtifact.sha256, metrics: newMetrics, valid: true },
      reductions: {
        bytesPercent: (oldMetrics.fileBytes - newMetrics.fileBytes) / oldMetrics.fileBytes * 100,
        nodesPercent: (oldMetrics.nodes - newMetrics.nodes) / oldMetrics.nodes * 100,
        meshesPercent: (oldMetrics.meshes - newMetrics.meshes) / oldMetrics.meshes * 100,
        primitivesPercent: (oldMetrics.primitives - newMetrics.primitives) / oldMetrics.primitives * 100,
        trianglesPercent: (oldMetrics.triangles - newMetrics.triangles) / oldMetrics.triangles * 100,
        materialsPercent: (oldMetrics.materials - newMetrics.materials) / oldMetrics.materials * 100,
        estimatedDrawCallsPercent: (oldMetrics.estimatedDrawCalls - newMetrics.estimatedDrawCalls) / oldMetrics.estimatedDrawCalls * 100,
      },
      sceneRoot: sceneMetadata,
      materiallyMoreRenderable,
      hierarchyPreserved,
      materialsPreserved,
      published,
      catalogUrl: published ? `http://localhost:3000/catalog/${catalogEntryId}?version=${successorId}` : `http://localhost:3000/catalog/${catalogEntryId}?version=${predecessorAnalysisId}`,
      conversion: conversionRecord === undefined || typeof conversionRecord.metadata_json !== "string" ? null : JSON.parse(conversionRecord.metadata_json),
      receipt: provenance?.transformations[0]?.parameters && typeof provenance.transformations[0].parameters === "object"
        ? (provenance.transformations[0].parameters as Record<string, unknown>).receipt ?? null : null,
      mappingCoverage: {
        retained: retainedMappings.length,
        verifiedExact: exactNodeMappings.size,
        selectable: selectedViewer.mappings.filter((mapping) => mapping.selectable).length,
        cards: selectedViewer.cards.length,
        officialCadParts: selectedViewer.components.filter((component) => component.component_id.startsWith("official-cad-part-")).length,
      },
    }, null, 2);
    const outputIndex = process.argv.indexOf("--output");
    if (outputIndex >= 0 && process.argv[outputIndex + 1] !== undefined) {
      await writeFile(resolve(ROOT, process.argv[outputIndex + 1]!), `${output}\n`, "utf8");
    } else process.stdout.write(`${output}\n`);
  } finally {
    connection.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`GLB OPTIMIZATION FAILED\n${formatDiagnosticError(error)}\n`);
  process.exitCode = 2;
});
