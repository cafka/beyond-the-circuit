import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PDFParse } from "pdf-parse";
import {
  BudgetAuthorizationSchema,
  PreflightManifestSchema,
  PreflightReviewSchema,
  PublicHtmlRequestHeaderProfileSchema,
  ViewerProjectionSchema,
  type ApplicabilityScope,
  type BudgetAuthorization,
  type EducationalCardProjection,
  type PreflightManifest,
  type PreflightReview,
  type PublicHtmlRequestHeaderProfile,
  type SourceCandidate,
  type SourceRecord,
  type ViewerComponent,
  type ViewerProjection,
} from "@btc/shared";
import { AnalysisIngestor } from "../src/catalog/application/analysisIngestor";
import { ArtifactLifecycleCoordinator } from "../src/catalog/application/artifactLifecycleCoordinator";
import { BudgetGuard } from "../src/catalog/application/budgetGuard";
import { GlbValidator } from "../src/catalog/application/glbValidator";
import {
  extractStepEntries,
  glbNodeNames,
  mapVerifiableComponents,
  normalizeDocumentedFacts,
  projectGroupedSourceCandidate,
  sha256,
  type DocumentedFact,
  type VerifiableComponentMapping,
} from "../src/catalog/application/groupedRealCycleSupport";
import { OperationalRecorder } from "../src/catalog/application/operationalRecorder";
import {
  calculatePreflightManifestChecksum,
  configuredConverterFromManifest,
  RealE2EPreflightCoordinator,
} from "../src/catalog/application/realE2EPreflightCoordinator";
import { LocalArtifactStore } from "../src/catalog/infrastructure/artifacts/localArtifactStore";
import { IsolatedProcessCadConverter } from "../src/catalog/infrastructure/conversion/cadConverter";
import {
  HttpResourceRetriever,
  NodeDnsResolver,
  NodeHttpsTransport,
  SystemRetrievalClock,
} from "../src/catalog/infrastructure/retrieval/httpResourceRetriever";
import {
  calculateRequestHeaderProfileChecksum,
  requestHeaderProfileReference,
  validatePublicHtmlRequestHeaderProfile,
} from "../src/catalog/infrastructure/retrieval/requestHeaderProfile";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  BudgetRepository,
  CatalogPublicationSnapshotRepository,
  CatalogRepository,
  OperationRepository,
  PreflightRepository,
  ProvenanceRepository,
  SourceRepository,
  openMigratedCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite/index";
import { bindAdapterProducedResourceLocator } from "../src/catalog/ports/resourceRetriever";

const ROOT = resolve(import.meta.dirname, "../../..");
const DATA = resolve(ROOT, "data/preflight/raspberry-pi-5");
const DB = resolve(ROOT, "data/catalog/catalog.sqlite");
const ARTIFACT_ROOT = resolve(ROOT, "data/catalog-artifacts");
const WORK_ROOT = resolve(ROOT, "data/catalog-workspaces");
const WEB_ROOT = resolve(ROOT, "packages/web");
const IDENTIFICATION = resolve(ROOT, ".kiro/specs/board-documentation-3d-catalog/inputs/raspberry-pi-5-identification-result.v1.json");
const PHOTO = resolve(ROOT, "pruebas-reales/fotos/4.png");
const WORKER = resolve(ROOT, "packages/server/scripts/opencascade-step-to-glb-worker.ts");
const MANIFEST_PATH = resolve(DATA, "task-19.6-grouped-cad-cycle.manifest.v1.json");
const REVIEW_PATH = resolve(DATA, "task-19.6-grouped-cad-cycle.review.v1.json");
const AUTH_PATH = resolve(DATA, "task-19.6-grouped-cad-cycle.authorization.v1.json");
const PROFILE_PATH = resolve(DATA, "task-19.6-grouped-cad-cycle.request-profile.v1.json");
const RESULT_PATH = resolve(DATA, "task-19.6-grouped-cad-cycle.result.v1.json");
const CONVERTER_RESOURCE = "npm:opencascade-tools@0.0.9";
const ADAPTER = "official-publisher-raspberry-pi@1.0.0";
const MAX_DOWNLOAD_TOTAL = 100 * 1024 * 1024;
const MAX_CONVERTER_OUTPUT = 500 * 1024 * 1024;
export const GROUPED_RESOURCES = [
  { key: "product_page", kind: "product_page", locator: "https://pip.raspberrypi.com/categories/892-raspberry-pi-5", media: "text/html" },
  { key: "cad_zip", kind: "cad", locator: "https://pip-assets.raspberrypi.com/categories/892-raspberry-pi-5/documents/RP-010083-CA-1-rpi-5%203D%20STEP%20-%20No%20Graphics%20small%20file.zip", media: "application/zip" },
  { key: "product_brief", kind: "other", locator: "https://pip-assets.raspberrypi.com/categories/892-raspberry-pi-5/documents/RP-008348-DS-10-raspberry-pi-5-product-brief.pdf", media: "application/pdf" },
  { key: "mechanical", kind: "mechanical", locator: "https://pip-assets.raspberrypi.com/categories/892-raspberry-pi-5/documents/RP-008347-DS-1-raspberry-pi-5-mechanical-drawing.pdf", media: "application/pdf" },
  { key: "rp1", kind: "pinout", locator: "https://pip-assets.raspberrypi.com/categories/892-raspberry-pi-5/documents/RP-008370-DS-1-rp1-peripherals.pdf", media: "application/pdf" },
] as const;
const RESOURCES = GROUPED_RESOURCES;

const SCOPE: ApplicabilityScope = {
  manufacturer: "Raspberry Pi",
  family: "Raspberry Pi",
  commercial_model: "Raspberry Pi 5",
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  throw new TypeError("Grouped cycle records must be JSON-compatible");
}

async function bytes(input: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input) { chunks.push(chunk); size += chunk.byteLength; }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

async function stream(value: Uint8Array): Promise<AsyncIterable<Uint8Array>> {
  return (async function* () { yield value; })();
}

async function pdfText(value: Uint8Array): Promise<string> {
  const parser = new PDFParse({ data: value });
  try { return (await parser.getText()).text; } finally { await parser.destroy(); }
}

function profile(): PublicHtmlRequestHeaderProfile {
  const draft = {
    schema_version: "btc-request-header-profile/1.0",
    id: "raspberry-pi-public-resources",
    version: "1.0.0",
    publisher: "Raspberry Pi Ltd",
    purpose: "public_html_discovery",
    approval: { status: "project_owner_approved", approved_for: "Raspberry Pi Ltd" },
    headers: {
      "user-agent": "BeyondTheCircuit/0.1 (+local educational catalog; no credentials)",
      accept: "text/html,application/pdf,application/zip;q=0.9,*/*;q=0.1",
      "accept-language": "en,es;q=0.8",
      "accept-encoding": "gzip, deflate, br",
    },
  } as const;
  return validatePublicHtmlRequestHeaderProfile({ ...draft, profile_sha256: calculateRequestHeaderProfileChecksum(draft as never) });
}

export function parseMatchingRequestProfile(
  text: string,
  expected: PublicHtmlRequestHeaderProfile,
): PublicHtmlRequestHeaderProfile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Existing request-profile is not valid JSON; preserve it and replace it only through a new reviewed authorization");
  }
  const parsed = PublicHtmlRequestHeaderProfileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Existing request-profile failed strict validation: ${parsed.error.issues[0]?.message ?? "invalid contract"}`);
  }
  const validated = validatePublicHtmlRequestHeaderProfile(parsed.data);
  if (canonicalJson(validated) !== canonicalJson(expected)) {
    throw new Error("Existing request-profile differs from the exact authorized ID/version/checksum/static headers; refusing overwrite or broadened reuse");
  }
  return validated;
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

interface GroupedResourceDescriptor {
  readonly key: string;
  readonly kind: string;
  readonly locator: string;
  readonly media: string;
}

export interface GroupedRetrievalPolicy {
  readonly key: string;
  readonly expectedMediaType: string;
  readonly acceptedMediaTypes: readonly string[];
  readonly requestHeaderProfile: PublicHtmlRequestHeaderProfile | null;
  readonly authorizationRequestHeaderProfile: ReturnType<typeof requestHeaderProfileReference> | null;
}

function profileAcceptsMedia(profile: PublicHtmlRequestHeaderProfile, mediaType: string): boolean {
  const accepted = profile.headers.accept.toLowerCase().split(",").map((entry) => entry.split(";", 1)[0]!.trim());
  return accepted.includes(mediaType.toLowerCase()) || accepted.includes("*/*");
}

/** Projects immutable manifest policy per exact resource and rejects ambiguous/global media policy. */
export function projectGroupedRetrievalPolicies(
  manifest: PreflightManifest,
  authorization: BudgetAuthorization,
  headerProfile: PublicHtmlRequestHeaderProfile,
  descriptors: readonly GroupedResourceDescriptor[] = GROUPED_RESOURCES,
): readonly GroupedRetrievalPolicy[] {
  if (manifest.resources.length !== descriptors.length) {
    throw new Error("Reviewed manifest resource count differs from the grouped resource set");
  }
  const expectedProfile = requestHeaderProfileReference(headerProfile);
  const authorizedProfiles = authorization.request_header_profiles ?? [];
  if (authorizedProfiles.length !== 1 || !sameJson(authorizedProfiles[0], expectedProfile)) {
    throw new Error("Authorization request profile is ambiguous or differs from the reviewed checksum");
  }
  return descriptors.map((descriptor) => {
    const matches = manifest.resources.filter((resource) => resource.exact_locator === descriptor.locator);
    if (matches.length !== 1) {
      throw new Error(`Reviewed manifest must contain exactly one policy for ${descriptor.locator}`);
    }
    const resource = matches[0]!;
    if (resource.operation_kind !== "download" || resource.resource_kind !== descriptor.kind
        || !authorization.exact_resources.includes(descriptor.locator)) {
      throw new Error(`Reviewed resource scope differs for ${descriptor.locator}`);
    }
    if (!sameJson(resource.accepted_media_types, [descriptor.media])
        || !authorization.allowed_formats.includes(descriptor.media)) {
      throw new Error(`Reviewed media policy is not exact for ${descriptor.locator}`);
    }
    const acceptsHtml = resource.accepted_media_types.some((mediaType) =>
      mediaType.toLowerCase().split(";", 1)[0]!.trim() === "text/html");
    const profileReference = resource.request_header_profile ?? null;
    if (acceptsHtml && profileReference === null) {
      throw new Error(`Public HTML resource lacks its checksum-bound request profile: ${descriptor.locator}`);
    }
    if (profileReference !== null) {
      if (!sameJson(profileReference, expectedProfile)
          || !authorizedProfiles.some((profileReferenceFromAuthorization) =>
            sameJson(profileReferenceFromAuthorization, expectedProfile))
          || !profileAcceptsMedia(headerProfile, descriptor.media)) {
        throw new Error(`Request profile policy is ambiguous or not checksum-bound for ${descriptor.locator}`);
      }
    }
    return {
      key: descriptor.key,
      expectedMediaType: descriptor.media,
      acceptedMediaTypes: [...resource.accepted_media_types],
      requestHeaderProfile: profileReference === null ? null : headerProfile,
      authorizationRequestHeaderProfile: profileReference,
    };
  });
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeImmutableJson(path: string, value: unknown, label: string): Promise<void> {
  const existing = await readOptionalText(path);
  if (existing !== null) {
    let parsed: unknown;
    try { parsed = JSON.parse(existing); } catch { throw new Error(`Existing ${label} is invalid JSON and will not be overwritten`); }
    if (!sameJson(parsed, value)) throw new Error(`Existing ${label} differs from the resumed exact result and will not be overwritten`);
    return;
  }
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}

function assertExactProfileBindings(
  manifest: PreflightManifest,
  authorization: BudgetAuthorization,
  headerProfile: PublicHtmlRequestHeaderProfile,
): void {
  projectGroupedRetrievalPolicies(manifest, authorization, headerProfile);
}

async function approvedRecords(headerProfile: PublicHtmlRequestHeaderProfile): Promise<{
  manifest: PreflightManifest;
  review: PreflightReview;
  authorization: BudgetAuthorization;
}> {
  const [manifestText, reviewText, authorizationText] = await Promise.all([
    readFile(MANIFEST_PATH, "utf8"), readFile(REVIEW_PATH, "utf8"), readFile(AUTH_PATH, "utf8"),
  ]);
  const manifest = PreflightManifestSchema.parse(JSON.parse(manifestText));
  const review = PreflightReviewSchema.parse(JSON.parse(reviewText));
  const authorization = BudgetAuthorizationSchema.parse(JSON.parse(authorizationText));
  if (calculatePreflightManifestChecksum(manifest) !== manifest.manifest_sha256) {
    throw new Error("Existing grouped manifest checksum mismatch; refusing resume");
  }
  assertExactProfileBindings(manifest, authorization, headerProfile);
  return { manifest, review, authorization };
}

async function groupedRecords(headerProfile: PublicHtmlRequestHeaderProfile): Promise<{ manifest: PreflightManifest; review: PreflightReview; authorization: BudgetAuthorization }> {
  const [identificationBytes, photoBytes] = await Promise.all([readFile(IDENTIFICATION), readFile(PHOTO)]);
  const created = new Date();
  const validUntil = new Date(created.getTime() + 24 * 60 * 60 * 1000);
  const createdAt = created.toISOString();
  const validUntilText = validUntil.toISOString();
  const profileRef = requestHeaderProfileReference(headerProfile);
  const coordinator = new RealE2EPreflightCoordinator(() => createdAt);
  const draft = {
    schema_version: "1.0",
    preflight_contract_version: "2.0",
    id: "rpi5-grouped-cad-cycle-task-19.6",
    version: 1,
    stage: "full_real_e2e",
    state: "ready",
    created_at: createdAt,
    valid_from: createdAt,
    valid_until: validUntilText,
    identification_result: { artifact_id: "rpi5-identification-result-v1", sha256: sha256(identificationBytes), schema_version: "1.0" },
    photographs: [{ artifact_id: "img1_a0f3a388", sha256: sha256(photoBytes), label: "identification-source-image" }],
    resources: RESOURCES.map((resource) => ({
      operation_kind: "download" as const,
      resource_kind: resource.kind,
      exact_locator: resource.locator,
      source_adapter_id: "official-publisher-raspberry-pi",
      source_adapter_version: "1.0.0",
      publisher: "Raspberry Pi Ltd",
      official_only: true as const,
      accepted_media_types: [resource.media],
      request_header_profile: profileRef,
    })),
    storage: { catalog_database_path: DB, artifact_root: ARTIFACT_ROOT, private_working_root: WORK_ROOT },
    converter: {
      id: "btc-opencascade-step-glb",
      version: "1.0.0",
      executable_id: "opencascade-tools",
      executable_version: "0.0.9",
      executable_path: process.execPath,
      fixed_arguments: ["--import", "tsx", WORKER, "--input", "{input}", "--output", "{output}"],
      shell: false as const,
      allowed_input_formats: ["step"],
      output_format: "glb" as const,
    },
    glb_validation_limits: {
      max_bytes: MAX_CONVERTER_OUTPUT,
      max_nodes: 100_000,
      max_meshes: 50_000,
      max_materials: 50_000,
      max_buffers: 128,
      max_buffer_views: 200_000,
      max_accessors: 200_000,
      max_primitives: 200_000,
      max_triangles: 10_000_000,
      max_textures: 4_096,
      max_images: 4_096,
      max_dimension_mm: 10_000,
      allowed_extensions: [],
    },
    isolation: {
      workspace_policy: "private-local-workspace-mode-0700-v1",
      process_policy: "direct-node-worker-shell-false-no-network-code-v1",
      network_egress_policy: "five-exact-official-https-get-resources-concurrency-two-v1",
      credential_policy: "empty-converter-environment-no-credentials-v1",
    },
    limits: {
      network_attempts: 12,
      conversion_attempts: 3,
      concurrent_operations: 2,
      redirects: 2,
      response_bytes: MAX_DOWNLOAD_TOTAL,
      decompressed_bytes: MAX_DOWNLOAD_TOTAL,
      operation_timeout_ms: 60_000,
      converter_cpu_ms: 600_000,
      converter_output_bytes: MAX_CONVERTER_OUTPUT,
    },
    operations: [
      ...RESOURCES.map((resource) => ({ operation_kind: "resource_retrieval" as const, method: "GET" as const, exact_resource: resource.locator, required_attempts: 1, conservative_amount: 0, currency_or_credit: "USD" })),
      { operation_kind: "cad_conversion" as const, method: null, exact_resource: CONVERTER_RESOURCE, required_attempts: 1, conservative_amount: 0, currency_or_credit: "USD" },
    ],
    conservative_totals: [{ amount: 0, currency_or_credit: "USD" }],
    required_attempt_count: 6,
    rate_basis_version: "official-http-and-local-conversion-zero-usd-v1",
    deterministic_prerequisite_record_id: "task-19.4-execution-7ace1969-3a99-479f-b00d-72262c5beb4d",
    required_outcome_coverage: {
      outcome: "first_acceptance_gate" as const,
      acceptance_gate_eligible: true,
      required_official_resource_kinds: ["product_page", "mechanical", "cad", "pinout", "other"],
      required_board_faces: ["front" as const, "rear" as const],
      required_component_ids: ["component-rpi5-broadcom-2712zpkfsb00c1t"],
      requires_official_component_evidence: true,
      requires_selectable_component_mappings: true,
      requires_educational_cards: true,
      requires_immutable_catalog_publication: true,
    },
    blocking_conditions: [],
    known_downstream_blocking_conditions: [
      "The grouped run may publish partial component coverage when official text and unique CAD node names do not verify the observed chip marking.",
      "The single supplied photograph does not independently establish the rear face; official CAD may still expose real geometry without satisfying the complete acceptance gate.",
    ],
  } as const;
  const manifest = coordinator.createManifest(draft);
  const reviewedAt = new Date(created.getTime() + 1).toISOString();
  const review = PreflightReviewSchema.parse({ schema_version: "1.0", id: "rpi5-grouped-cad-cycle-task-19.6-review", manifest_id: manifest.id, manifest_version: manifest.version, manifest_sha256: manifest.manifest_sha256, decision: "approved", reviewed_by: "project-owner-explicit-grouped-cad-decision", reviewed_at: reviewedAt });
  const authorization = BudgetAuthorizationSchema.parse({
    schema_version: "1.0",
    id: "rpi5-grouped-cad-cycle-task-19.6-authorization",
    kind: "real_e2e",
    state: "active",
    preflight_manifest_id: manifest.id,
    preflight_manifest_version: manifest.version,
    preflight_manifest_sha256: manifest.manifest_sha256,
    reviewed_by_review_id: review.id,
    operation_kinds: ["resource_retrieval", "cad_conversion"],
    exact_resources: [...RESOURCES.map((resource) => resource.locator), CONVERTER_RESOURCE],
    adapter_ids_and_versions: [ADAPTER],
    request_header_profiles: [profileRef],
    official_publishers: ["Raspberry Pi Ltd"],
    official_only: true,
    converter_id_and_version: "btc-opencascade-step-glb@1.0.0",
    allowed_formats: ["text/html", "application/zip", "application/pdf", "step", "glb"],
    isolation: draft.isolation,
    limits: draft.limits,
    max_attempts: 6,
    max_amounts: [{ amount: 0, currency_or_credit: "USD" }],
    valid_from: createdAt,
    valid_until: validUntilText,
    authorized_by: "project-owner-explicit-grouped-cad-decision",
    created_at: new Date(created.getTime() + 2).toISOString(),
  });
  if (calculatePreflightManifestChecksum(manifest) !== manifest.manifest_sha256) throw new Error("Grouped manifest checksum mismatch");
  return { manifest, review, authorization };
}

function factSource(fact: DocumentedFact, sources: ReadonlyMap<string, SourceRecord>): SourceRecord {
  const result = sources.get(fact.sourceKey);
  if (result === undefined) throw new Error(`Missing official source for ${fact.id}`);
  return result;
}

function partialCard(componentId: string, locale: "es" | "en", title: string, unknownId: string): EducationalCardProjection {
  return {
    schema_version: "1.0",
    card: {
      schema_version: "1.0",
      id: `card-${componentId}-${locale}`,
      component_id: componentId,
      locale,
      title,
      summary: locale === "es" ? "La identidad o ubicación exacta de este componente aún no está verificada por la evidencia oficial y el CAD." : "Official evidence and CAD do not yet verify this component's exact identity or location.",
      claim_ids: [],
      unknown_attribute_ids: [unknownId],
      contradiction_ids: [],
      source_ids: [],
    },
    sections: {
      officially_verified: [], nonofficially_supported: [], inferred: [], contradictions: [],
      unknowns: [{ attribute_id: unknownId, label: locale === "es" ? "Mapeo pendiente" : "Mapping pending", description: locale === "es" ? "No hay un nombre de nodo CAD único y evidencia oficial aplicable para confirmar el mapeo." : "No unique CAD node name and applicable official evidence confirm this mapping.", applicability: SCOPE }],
    },
    source_links: [],
  };
}

function mappedCard(mapping: VerifiableComponentMapping, fact: DocumentedFact, sourceRecord: SourceRecord, locale: "es" | "en"): EducationalCardProjection {
  const evidenceId = `evidence-${mapping.factId}-official`;
  const attributeId = `attribute-${mapping.factId}-name`;
  const claimId = `claim-${mapping.factId}-${locale}`;
  const text = mapping.factId === "bcm2712"
    ? (locale === "es" ? "BCM2712 es el procesador principal documentado para Raspberry Pi 5." : "BCM2712 is the main processor documented for Raspberry Pi 5.")
    : (locale === "es" ? "RP1 es el controlador de E/S documentado para Raspberry Pi 5." : "RP1 is the documented I/O controller for Raspberry Pi 5.");
  return {
    schema_version: "1.0",
    card: { schema_version: "1.0", id: `card-${mapping.componentId}-${locale}`, component_id: mapping.componentId, locale, title: mapping.officialName, summary: text, claim_ids: [claimId], unknown_attribute_ids: [], contradiction_ids: [], source_ids: [sourceRecord.id] },
    sections: {
      officially_verified: [{
        id: claimId, attribute_id: attributeId, evidence_state: "officially_verified", text, applicability: SCOPE,
        evidence_ids: [evidenceId], source_ids: [sourceRecord.id], evidence_links: [{ evidence_id: evidenceId, source_id: sourceRecord.id, artifact_id: null, source_pointer: fact.sourcePointer, applicability: SCOPE }],
      }],
      nonofficially_supported: [], inferred: [], contradictions: [], unknowns: [],
    },
    source_links: [{ source_id: sourceRecord.id, label: mapping.officialName, locator: sourceRecord.locator, applicability: SCOPE }],
  };
}

function components(mappings: readonly VerifiableComponentMapping[], locale: "es" | "en"): ViewerComponent[] {
  const mapped = mappings.map((mapping) => ({
    component_id: mapping.componentId,
    entity_kind: "component" as const,
    label: mapping.officialName,
    accessible_label: locale === "es" ? `${mapping.officialName}. Geometría disponible en: frontal.` : `${mapping.officialName}. Geometry available on: front.`,
    educational_card_id: `card-${mapping.componentId}-${locale}`,
    faces: { front: { available: true, mapping_id: `mapping-${mapping.factId}`, geometry_part_id: `part-${mapping.factId}` }, rear: { available: false, mapping_id: null, geometry_part_id: null } },
    evidence_ids: [`evidence-${mapping.factId}-official`, `evidence-${mapping.factId}-cad-node`],
  }));
  mapped.push({
    component_id: "component-rpi5-broadcom-2712zpkfsb00c1t", entity_kind: "component", label: "BROADCOM 2712ZPKFSB00C1T",
    accessible_label: locale === "es" ? "BROADCOM 2712ZPKFSB00C1T. Geometría no disponible." : "BROADCOM 2712ZPKFSB00C1T. Geometry unavailable.",
    educational_card_id: `card-component-rpi5-broadcom-2712zpkfsb00c1t-${locale}`,
    faces: { front: { available: false, mapping_id: null, geometry_part_id: null }, rear: { available: false, mapping_id: null, geometry_part_id: null } }, evidence_ids: [],
  });
  return mapped;
}

async function main(): Promise<void> {
  await mkdir(DATA, { recursive: true });
  const expectedHeaderProfile = profile();
  const existingProfileText = await readOptionalText(PROFILE_PATH);
  const headerProfile = existingProfileText === null
    ? expectedHeaderProfile
    : parseMatchingRequestProfile(existingProfileText, expectedHeaderProfile);
  if (existingProfileText === null) {
    await writeFile(PROFILE_PATH, `${JSON.stringify(headerProfile, null, 2)}\n`, { flag: "wx" });
  }
  const { manifest, review, authorization } = await approvedRecords(headerProfile);
  const retrievalPolicies = new Map(
    projectGroupedRetrievalPolicies(manifest, authorization, headerProfile).map((policy) => [policy.key, policy]),
  );

  const connection = openMigratedCatalogDatabase({ filename: DB, busyTimeoutMs: 5_000 });
  const store = await LocalArtifactStore.create({ root: ARTIFACT_ROOT, webRoot: WEB_ROOT, sqlitePath: DB, maxArtifactBytes: MAX_CONVERTER_OUTPUT });
  const operations = new OperationRepository(connection);
  const recorder = new OperationalRecorder({ repository: operations, secrets: [] });
  const lifecycle = new ArtifactLifecycleCoordinator({ store, connection, maxSweepBatch: 100 });
  const guard = new BudgetGuard({ connection, recorder, now: () => new Date().toISOString(), nextId: randomUUID });
  const preflights = new PreflightRepository(connection);
  const budgets = new BudgetRepository(connection);
  const artifacts = new ArtifactMetadataRepository(connection);
  const sourcesRepository = new SourceRepository(connection);
  const provenanceRepository = new ProvenanceRepository(connection);
  let analysisVersionId = "";
  try {
    const coordinator = new RealE2EPreflightCoordinator();
    const admitted = await coordinator.admit({
      manifest, review, authorization,
      context: {
        artifactRoots: [ROOT],
        identificationResult: { artifactId: manifest.identification_result.artifact_id, path: IDENTIFICATION, sha256: manifest.identification_result.sha256 },
        photographs: [{ artifactId: manifest.photographs[0]!.artifact_id, path: PHOTO, sha256: manifest.photographs[0]!.sha256 }],
        supportedIdentificationSchemaVersions: ["1.0"],
        sourceAdapters: [{ id: "official-publisher-raspberry-pi", version: "1.0.0", resourceKinds: RESOURCES.map((item) => item.kind) as never }],
        requestHeaderProfiles: [headerProfile],
        storage: manifest.storage,
        converter: manifest.converter === undefined ? null : configuredConverterFromManifest(manifest.converter),
        glbValidationLimits: manifest.glb_validation_limits,
        isolation: manifest.isolation,
        limits: manifest.limits,
        deterministicPrerequisiteRecordId: manifest.deterministic_prerequisite_record_id,
      },
    });
    const persistedManifest = preflights.getManifest(manifest.id, manifest.version);
    if (persistedManifest === null) preflights.saveManifest(manifest);
    else if (!sameJson(persistedManifest, manifest)) throw new Error("Persisted manifest differs from the exact reviewed manifest");
    const persistedReview = preflights.getReview(review.id);
    if (persistedReview === null) preflights.appendReview(review);
    else if (!sameJson(persistedReview, review)) throw new Error("Persisted review differs from the exact approved review");
    const persistedAuthorization = budgets.getAuthorization(authorization.id);
    if (persistedAuthorization === null) budgets.saveAuthorization(authorization);
    else if (!sameJson(persistedAuthorization, authorization)) throw new Error("Persisted authorization differs from the exact approved scope");

    const initialAvailability = budgets.getAvailability(authorization.id, "USD");
    const resultText = await readOptionalText(RESULT_PATH);
    if (resultText !== null) {
      const result = JSON.parse(resultText) as {
        manifest_sha256?: unknown;
        authorization_id?: unknown;
        downloaded_artifacts?: Array<{ artifact_id?: unknown; sha256?: unknown }>;
        glb?: { artifact_id?: unknown; sha256?: unknown };
        catalog?: { entry_id?: unknown; version?: unknown };
      };
      if (result.manifest_sha256 !== manifest.manifest_sha256 || result.authorization_id !== authorization.id
          || !Array.isArray(result.downloaded_artifacts) || result.downloaded_artifacts.length !== RESOURCES.length
          || typeof result.glb?.artifact_id !== "string" || typeof result.glb.sha256 !== "string"
          || typeof result.catalog?.entry_id !== "string" || typeof result.catalog.version !== "string") {
        throw new Error("Existing grouped result is not bound to the exact manifest and authorization");
      }
      for (const item of [...result.downloaded_artifacts, result.glb]) {
        if (typeof item.artifact_id !== "string" || typeof item.sha256 !== "string") throw new Error("Existing grouped result has invalid artifact metadata");
        const artifact = await lifecycle.verifyActive(item.artifact_id);
        if (artifact.sha256 !== item.sha256) throw new Error(`Existing result checksum mismatch for ${item.artifact_id}`);
      }
      const published = new CatalogRepository(connection).getEntry(result.catalog.entry_id);
      if (published?.active_analysis_version_id !== result.catalog.version) {
        throw new Error("Existing grouped result does not match the active immutable catalog publication");
      }
      process.stdout.write(`${canonicalJson(result)}\n`);
      return;
    }
    if (initialAvailability.remainingAttempts === 0) {
      throw new Error("Authorization has no attempts remaining and no checksum-verified completed result; obtain a new exact authorization");
    }

    const idSeed = manifest.manifest_sha256.slice(0, 16);
    const idCounts = new Map<string, number>();
    const nextIngestionId = (kind: string): string => {
      const count = (idCounts.get(kind) ?? 0) + 1;
      idCounts.set(kind, count);
      return `task-19-6-${kind}-${idSeed}-${count}`;
    };
    const stableAnalysisVersionId = `task-19-6-analysis-${idSeed}-1`;
    const analyses = new AnalysisRepository(connection);
    if (analyses.getById(stableAnalysisVersionId) === null) {
      const ingestion = new AnalysisIngestor(connection, {
        rulesVersion: "task-19.6-grouped-real-cycle/1.0",
        nextId: nextIngestionId as never,
      }).ingest(admitted.identificationResult);
      analysisVersionId = ingestion.analysis.analysis.id;
      if (analysisVersionId !== stableAnalysisVersionId) throw new Error("Stable grouped analysis identifier drifted");
    } else {
      analysisVersionId = stableAnalysisVersionId;
    }

    const retriever = new HttpResourceRetriever({
      connection, budgetGuard: guard, artifactLifecycle: lifecycle, recorder,
      dnsResolver: new NodeDnsResolver(), transport: new NodeHttpsTransport(), clock: new SystemRetrievalClock(), nextId: randomUUID,
      publisherPolicies: [{ publisher: "Raspberry Pi Ltd", allowedHostnames: ["pip.raspberrypi.com", "pip-assets.raspberrypi.com"], allowedPorts: [443] }],
      hardLimits: manifest.limits,
    });
    const now = new Date().toISOString();
    const sourceByKey = new Map<string, SourceRecord>();
    const resourceByKey = new Map<string, { source: SourceRecord; artifactId: string; attemptId: string; mediaType: string }>();
    const queue = [...RESOURCES];
    let downloaded = 0;
    const priorLocalFailureCounts = new Map<string, number>();
    const operationIdFor = (key: string): string => `task-19-6-download-${key}-${idSeed}`;
    const resumeDownload = async (resource: (typeof RESOURCES)[number]): Promise<boolean> => {
      const operationId = operationIdFor(resource.key);
      const rows = connection.prepare(
        "SELECT id, source_id, result, artifact_id FROM resource_attempts WHERE operation_id = ? ORDER BY rowid",
      ).all([operationId]);
      const successfulRows = rows.filter((row) => row.result === "ok");
      if (successfulRows.length > 1) throw new Error(`Multiple successful persisted attempts exist for exact operation ${operationId}`);
      const row = successfulRows[0];
      if (row !== undefined) {
        if (typeof row.id !== "string" || typeof row.artifact_id !== "string" || typeof row.source_id !== "string") {
          throw new Error(`Successful operation ${operationId} lacks reusable artifact metadata`);
        }
        const storedSource = sourcesRepository.getById(row.source_id);
        const metadata = artifacts.getById(row.artifact_id);
        if (storedSource === null || storedSource.locator !== resource.locator || metadata === null
            || metadata.media_type !== resource.media) {
          throw new Error(`Persisted metadata for ${operationId} does not match the exact authorized resource`);
        }
        if (metadata.state === "pending") await lifecycle.recover(metadata.id);
        const verified = await lifecycle.verifyActive(metadata.id);
        sourceByKey.set(resource.key, storedSource);
        resourceByKey.set(resource.key, { source: storedSource, artifactId: verified.id, attemptId: row.id, mediaType: verified.media_type });
        downloaded += verified.byte_size;
        return true;
      }
      const reserved = connection.prepare(
        "SELECT id FROM attempt_reservations WHERE authorization_id = ? AND operation_id = ? AND state <> 'rejected'",
      ).get([authorization.id, `${operationId}:hop:0`]);
      if (reserved !== undefined) {
        const partialArtifact = artifacts.getById(`artifact-${resource.key}-${idSeed}`);
        if (partialArtifact !== null) await lifecycle.recover(partialArtifact.id).catch(() => undefined);
        throw new Error(`Reservation for ${operationId} was already consumed without complete attempt metadata; refusing duplicate external access`);
      }
      if (rows.some((failedRow) => !["blocked_security", "authorization_rejected"].includes(String(failedRow.result))
          || failedRow.artifact_id !== null)) {
        throw new Error(`Exact operation ${operationId} has a non-retriable persisted failure`);
      }
      priorLocalFailureCounts.set(resource.key, rows.length);
      if (budgets.getAvailability(authorization.id, "USD").remainingAttempts < 1) {
        throw new Error(`No authorized attempt remains for unfinished operation ${operationId}`);
      }
      return false;
    };
    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        const resource = queue.shift();
        if (resource === undefined) return;
        if (await resumeDownload(resource)) continue;
        const operationId = operationIdFor(resource.key);
        const id = `source-${resource.key}-${idSeed}`;
        const candidate: SourceCandidate = { schema_version: "1.0", id, publisher: "Raspberry Pi Ltd", official: true, locator: resource.locator, resource_kind: resource.kind, publication_date: null, applicability: SCOPE, discovery_basis: ["Exact official resource explicitly authorized by project owner"] };
        const projected = projectGroupedSourceCandidate({ candidate, analysisVersionId, createdAt: now });
        const storedSource = sourcesRepository.save(projected.source);
        sourceByKey.set(resource.key, storedSource);
        const retrievalPolicy = retrievalPolicies.get(resource.key);
        if (retrievalPolicy === undefined || retrievalPolicy.expectedMediaType !== resource.media) {
          throw new Error(`No exact reviewed retrieval policy exists for ${resource.locator}`);
        }
        const result = await retriever.retrieve({
          source: storedSource,
          adapterLocator: bindAdapterProducedResourceLocator({ candidate: projected.candidate, source: storedSource, adapterId: "official-publisher-raspberry-pi", adapterVersion: "1.0.0" }),
          requestHeaderProfile: retrievalPolicy.requestHeaderProfile,
          authorization: { authorizationId: authorization.id, conservativeAmount: 0, currencyOrCredit: "USD", isolation: manifest.isolation, limits: manifest.limits, format: retrievalPolicy.expectedMediaType, requestHeaderProfile: retrievalPolicy.authorizationRequestHeaderProfile },
          operationKind: "resource_retrieval",
          operationId,
          correlationId: "task-19-6-grouped-cad-cycle",
          analysisVersionId,
          attemptId: priorLocalFailureCounts.get(resource.key) === undefined
            ? `attempt-download-${resource.key}-${idSeed}`
            : `attempt-download-${resource.key}-${idSeed}-retry-${priorLocalFailureCounts.get(resource.key)}`,
          artifactId: `artifact-${resource.key}-${idSeed}`,
          provenanceId: `provenance-download-${resource.key}-${idSeed}`,
          artifactLinkId: `artifact-link-${resource.key}-${idSeed}`,
          acceptedMediaTypes: retrievalPolicy.acceptedMediaTypes,
        }, new AbortController().signal);
        if (!result.ok) throw new Error(`Official GET failed for ${resource.locator}: ${result.attempt.failure?.message ?? result.attempt.result}`);
        downloaded += result.artifact.byte_size;
        if (downloaded > MAX_DOWNLOAD_TOTAL) throw new Error("Grouped downloads exceed the approved 100 MB total");
        resourceByKey.set(resource.key, { source: result.source, artifactId: result.artifact.id, attemptId: result.attempt.id, mediaType: result.mediaType });
      }
    };
    await Promise.all([worker(), worker()]);
    if (downloaded > MAX_DOWNLOAD_TOTAL) throw new Error("Grouped downloads exceed the approved 100 MB total");

    const artifactBytes = new Map<string, Uint8Array>();
    for (const [key, value] of resourceByKey) {
      const aggregate = connection.prepare("SELECT store_key FROM artifacts WHERE id = ?").get([value.artifactId]);
      if (aggregate === undefined || typeof aggregate.store_key !== "string") throw new Error(`Missing stored artifact ${value.artifactId}`);
      artifactBytes.set(key, await bytes((await store.open(aggregate.store_key)).bytes));
    }
    const zip = artifactBytes.get("cad_zip");
    if (zip === undefined) throw new Error("Official STEP ZIP was not stored");
    const steps = extractStepEntries(zip, { maxArchiveBytes: MAX_DOWNLOAD_TOTAL, maxTotalBytes: MAX_CONVERTER_OUTPUT, maxEntries: 64 });
    const cadSource = resourceByKey.get("cad_zip")!;
    const cadInputs: Array<{ artifactId: string; sha256: string; attemptId: string }> = [];
    for (const [index, step] of steps.entries()) {
      const suffix = `${index + 1}-${step.sha256.slice(0, 16)}`;
      const artifactId = `artifact-step-${suffix}`;
      const provenanceId = `provenance-step-extract-${suffix}`;
      const linkId = `link-step-${suffix}`;
      if (provenanceRepository.getById(provenanceId) === null) {
        provenanceRepository.save({ schema_version: "1.0", id: provenanceId, analysis_version_id: analysisVersionId, kind: "conversion", source_ids: [cadSource.source.id], resource_attempt_ids: [cadSource.attemptId], artifact_ids: [cadSource.artifactId], artifact_checksums: [sha256(zip), step.sha256], transformations: [{ id: `transform-zip-extract-${suffix}`, kind: "extraction", tool_id: "btc-safe-zip-extractor", tool_version: "1.0", parameters: { entry: step.name, traversal_policy: "reject", crc: "required" }, input_artifact_ids: [cadSource.artifactId], output_artifact_ids: [artifactId], started_at: manifest.created_at, duration_ms: 0, result: "succeeded", warnings: [] }], adapters: [{ id: "official-publisher-raspberry-pi", version: "1.0.0" }], created_at: manifest.created_at });
      }
      const link = { schema_version: "1.0" as const, id: linkId, analysis_version_id: analysisVersionId, role: "cad_input" as const, provenance_id: provenanceId };
      const existingArtifact = artifacts.getById(artifactId);
      const stored = existingArtifact === null
        ? await lifecycle.storeAndActivate({ schemaVersion: "1.0", artifactId, mediaType: "model/step", createdAt: manifest.created_at, bytes: await stream(step.bytes), expectation: { maxBytes: MAX_CONVERTER_OUTPUT, expectedSha256: step.sha256 }, link })
        : { artifact: (await lifecycle.recover(artifactId, link)).artifact };
      if (stored.artifact.state !== "active" || stored.artifact.sha256 !== step.sha256) {
        throw new Error(`Extracted STEP artifact ${artifactId} failed checksum-verified resume`);
      }
      const attemptId = `attempt-step-extract-${suffix}`;
      const existingAttempt = sourcesRepository.listAttempts(cadSource.source.id).find((attempt) => attempt.id === attemptId);
      if (existingAttempt === undefined) {
        sourcesRepository.appendAttempt({ schema_version: "1.0", id: attemptId, source_id: cadSource.source.id, operation_id: `operation-step-extract-${suffix}`, started_at: manifest.created_at, duration_ms: 0, result: "ok", request_header_profile: null, failure: null, artifact_id: stored.artifact.id });
      } else if (existingAttempt.result !== "ok" || existingAttempt.artifact_id !== stored.artifact.id) {
        throw new Error(`Existing STEP extraction metadata differs for ${attemptId}`);
      }
      cadInputs.push({ artifactId: stored.artifact.id, sha256: stored.artifact.sha256, attemptId });
    }

    const approvedConverter = manifest.converter;
    if (approvedConverter === undefined) throw new Error("Reviewed manifest omits the approved CAD converter");
    const converter = new IsolatedProcessCadConverter({
      id: approvedConverter.id,
      version: approvedConverter.version,
      executableId: approvedConverter.executable_id,
      executableVersion: approvedConverter.executable_version,
      executablePath: approvedConverter.executable_path,
      privateWorkingRoot: manifest.storage.private_working_root,
      inputFormats: approvedConverter.allowed_input_formats.map((format) => ({ format, extension: format })),
      parameterSets: [{ version: "1.0", rules: {} }],
      fixedEnvironment: {},
      maxInputBytes: manifest.limits.converter_output_bytes,
      buildArguments: ({ inputPath, outputPath }) => approvedConverter.fixed_arguments.map((argument) => {
        if (argument === "{input}") return inputPath;
        if (argument === "{output}") return outputPath;
        return argument;
      }),
      store, artifactLifecycle: lifecycle, connection, recorder, nextId: randomUUID, budgetGuard: guard,
      externalOperation: { exactResource: CONVERTER_RESOURCE, conservativeAmount: 0, currencyOrCredit: "USD" },
    });
    const conversionInput = cadInputs[0];
    if (conversionInput === undefined) throw new Error("Official CAD archive contains no resumable STEP input");
    const conversionOperationId = `task-19-6-cad-conversion-${idSeed}`;
    let conversionArtifactId: string;
    let conversionArtifactBytes: number;
    let conversionProvenanceId: string;
    const priorConversionReservation = connection.prepare(
      "SELECT id FROM attempt_reservations WHERE authorization_id = ? AND operation_id = ? AND state <> 'rejected'",
    ).get([authorization.id, conversionOperationId]);
    if (priorConversionReservation !== undefined) {
      const priorRecords = connection.prepare(
        "SELECT metadata_json FROM operational_records WHERE analysis_version_id = ? AND kind = 'cad_conversion' AND result = 'succeeded' ORDER BY rowid",
      ).all([analysisVersionId]);
      if (priorRecords.length !== 1 || typeof priorRecords[0]?.metadata_json !== "string") {
        throw new Error(`Conversion reservation ${conversionOperationId} is exhausted without one reusable successful result`);
      }
      const metadata = JSON.parse(priorRecords[0].metadata_json) as { output_artifact_id?: unknown };
      if (typeof metadata.output_artifact_id !== "string") throw new Error("Persisted conversion result omits its output artifact");
      const verified = await lifecycle.verifyActive(metadata.output_artifact_id);
      conversionArtifactId = verified.id;
      conversionArtifactBytes = verified.byte_size;
      const provenanceRow = connection.prepare(
        "SELECT provenance_id FROM artifact_links WHERE artifact_id = ? AND role = 'geometry_output' ORDER BY id LIMIT 1",
      ).get([verified.id]);
      if (provenanceRow === undefined || typeof provenanceRow.provenance_id !== "string") throw new Error("Persisted conversion output lacks provenance");
      conversionProvenanceId = provenanceRow.provenance_id;
    } else {
      if (budgets.getAvailability(authorization.id, "USD").remainingAttempts < 1) {
        throw new Error(`No authorized attempt remains for unfinished operation ${conversionOperationId}`);
      }
      const conversion = await converter.convert({
        schemaVersion: "1.0", analysisVersionId, operationId: conversionOperationId, correlationId: "task-19-6-grouped-cad-cycle",
        input: { artifactId: conversionInput.artifactId, sha256: conversionInput.sha256, format: "step" }, parameters: { version: "1.0", values: {} },
        limits: { ...manifest.limits, converter_cpu_ms: manifest.limits.converter_cpu_ms!, converter_output_bytes: manifest.limits.converter_output_bytes! },
        authorization: { authorizationId: authorization.id, isolation: manifest.isolation }, provenance: { sourceIds: [cadSource.source.id], resourceAttemptIds: [conversionInput.attemptId] },
        outputArtifactId: `artifact-rpi5-real-glb-${idSeed}`, provenanceId: `provenance-cad-conversion-${idSeed}`, artifactLinkId: `link-cad-conversion-${idSeed}`,
      }, new AbortController().signal);
      if (!conversion.ok) throw new Error(`STEP to GLB conversion failed: ${conversion.message}`);
      conversionArtifactId = conversion.artifact.id;
      conversionArtifactBytes = conversion.artifact.byte_size;
      conversionProvenanceId = `provenance-cad-conversion-${idSeed}`;
    }
    const glbAggregate = connection.prepare("SELECT store_key FROM artifacts WHERE id = ?").get([conversionArtifactId]);
    if (glbAggregate === undefined || typeof glbAggregate.store_key !== "string") throw new Error("Converted GLB artifact is missing");
    const glbBytes = await bytes((await store.open(glbAggregate.store_key)).bytes);
    const names = glbNodeNames(glbBytes);
    const rootNode = names[0] ?? null;

    const productBrief = await pdfText(artifactBytes.get("product_brief")!);
    const mechanical = await pdfText(artifactBytes.get("mechanical")!);
    const rp1 = await pdfText(artifactBytes.get("rp1")!);
    const facts = normalizeDocumentedFacts({ productBrief, mechanical, rp1 });
    const mappings = mapVerifiableComponents(names, facts);
    const validator = new GlbValidator({
      id: "btc-glb-validator", version: "1.0", store, lifecycle,
      limits: { maxBytes: MAX_CONVERTER_OUTPUT, maxNodes: 100_000, maxMeshes: 50_000, maxMaterials: 50_000, maxBuffers: 128, maxBufferViews: 200_000, maxAccessors: 200_000, maxPrimitives: 200_000, maxTriangles: 10_000_000, maxTextures: 4_096, maxImages: 4_096, maxDimensionMm: 10_000 },
      allowedExtensions: [], maxDiagnostics: 100, maxDiagnosticBytes: 1_000,
    });
    const validation = await validator.validate({ validationId: `validation-glb-${idSeed}`, artifactId: conversionArtifactId, roots: { faces: {}, accessories: [] }, mappings: [], dimensions: null, provenance: { conversionProvenanceId, mappingManifestId: "task-19.6-partial-node-mapping-v1", evidenceIds: [] } });
    if (!validation.ok) throw new Error(`GLB validation failed: ${validation.diagnostics.map((item) => item.code).join(", ")}`);

    const analysis = analyses.getById(analysisVersionId);
    if (analysis === null) throw new Error("Analysis disappeared before publication");
    const boardEntity = analysis.entities.find((entity) => entity.kind === "board");
    if (boardEntity === undefined) throw new Error("Board entity is missing");
    for (const fact of facts) {
      const officialSource = factSource(fact, sourceByKey);
      const attributeId = `attribute-${fact.id}-official`;
      const path = fact.id === "board_dimensions" ? "dimensions.width" : "component.name";
      const entityId = fact.id === "board_dimensions" ? boardEntity.id : `entity-${fact.id}`;
      connection.transaction("immediate", (transaction) => {
        if (fact.id !== "board_dimensions") transaction.prepare("INSERT OR IGNORE INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label) VALUES (?, ?, 'component', ?, ?, ?)").run([entityId, analysisVersionId, boardEntity.id, fact.id, String(fact.value)]);
        transaction.prepare("INSERT OR IGNORE INTO technical_attributes(id, analysis_version_id, entity_id, path, value_json, value_type, unit, state, quality, applicability_json, derivation_json) VALUES (?, ?, ?, ?, ?, ?, ?, 'officially_verified', 'direct_scoped', ?, NULL)").run([attributeId, analysisVersionId, entityId, path, JSON.stringify(Array.isArray(fact.value) ? fact.value[0] : fact.value), Array.isArray(fact.value) ? "number" : "string", Array.isArray(fact.value) ? "mm" : null, JSON.stringify(SCOPE)]);
        transaction.prepare("INSERT OR IGNORE INTO evidence_records(id, attribute_id, source_id, artifact_id, polarity, source_pointer, applicability_json, observed_value_json) VALUES (?, ?, ?, NULL, 'supports', ?, ?, ?)").run([`evidence-${fact.id}-official`, attributeId, officialSource.id, fact.sourcePointer, JSON.stringify(SCOPE), JSON.stringify(fact.value)]);
      });
    }

    const catalogEntryId = "raspberry-pi-5-real-catalog";
    const geometryRecordId = `geometry-${analysisVersionId}`;
    const unknownManifestComponent = "component-rpi5-broadcom-2712zpkfsb00c1t";
    const sourceByFact = new Map(facts.map((fact) => [fact.id, factSource(fact, sourceByKey)]));
    const snapshots = new CatalogPublicationSnapshotRepository(connection);
    const catalogs = new CatalogRepository(connection);
    const gateReport = {
      classification: "unvalidated",
      real_steps: { official_gets: RESOURCES.length, conversion: true, glb_validation: true, immutable_publication: true },
      faces: { front: rootNode === null ? "unknown" : "available_from_official_cad", rear: "not_independently_evidence_mapped" },
      required_component: { id: unknownManifestComponent, official_evidence: false, selectable_mapping: false, bilingual_cards: true },
      blockers: ["Rear face is not independently mapped to a distinct validated root.", "The official documents do not verify the exact observed marking BROADCOM 2712ZPKFSB00C1T.", "No unique CAD node plus applicable official source verifies the required manifest component."],
    };
    const makeViewer = (locale: "es" | "en"): ViewerProjection => {
      const cards = mappings.map((mapping) => mappedCard(mapping, facts.find((fact) => fact.id === mapping.factId)!, sourceByFact.get(mapping.factId)!, locale));
      cards.push(partialCard(unknownManifestComponent, locale, "BROADCOM 2712ZPKFSB00C1T", "attribute-required-component-mapping-unknown"));
      return ViewerProjectionSchema.parse({
        schema_version: "1.0", catalog_entry_id: catalogEntryId, analysis_version_id: analysisVersionId, geometry_record_id: geometryRecordId, locale,
        glb_artifact: validation.activeArtifact,
        available_faces: rootNode === null ? [] : ["front"],
        face_roots: rootNode === null ? {} : { front: rootNode },
        accessory_roots: [],
        mappings: mappings.map((mapping) => ({ schema_version: "1.0", id: `mapping-${mapping.factId}`, component_id: mapping.componentId, entity_kind: "component", geometry_part_id: `part-${mapping.factId}`, glb_node_name: mapping.nodeName, face: "front", evidence_ids: [`evidence-${mapping.factId}-official`, `evidence-${mapping.factId}-cad-node`], selectable: true })),
        components: components(mappings, locale), cards,
        coverage: { schema_version: "1.0", faces: { front: rootNode === null ? { face: "front", state: "unavailable", supported_region_ids: [], unknown_region_ids: ["front-root-unresolved"], evidence_ids: [] } : { face: "front", state: "partial", supported_region_ids: ["official-cad-model"], unknown_region_ids: ["front-component-coverage-incomplete"], evidence_ids: [] }, rear: { face: "rear", state: "unavailable", supported_region_ids: [], unknown_region_ids: ["rear-root-unverified"], evidence_ids: [] } }, components: { manifest_id: "rpi5-key-components-v1", manifest_component_count: 1, supported_component_ids: [], omitted_component_ids: [], unknown_component_ids: [unknownManifestComponent] } },
      });
    };
    const existingCatalog = catalogs.getEntry(catalogEntryId);
    if (existingCatalog?.active_analysis_version_id !== analysisVersionId) {
      if (existingCatalog?.active_analysis_version_id != null) {
        throw new Error(`Catalog ${catalogEntryId} already publishes a different immutable analysis version`);
      }
      connection.transaction("immediate", (transaction) => {
        if (existingCatalog === null) catalogs.createEntry({ schema_version: "1.0", id: catalogEntryId, applicability: SCOPE, active_analysis_version_id: null, created_at: manifest.created_at }, transaction);
        catalogs.publish({ analysisVersionId, catalogEntryId, expectedActiveAnalysisVersionId: null, expectedGeometryRecordId: null, publishedAt: new Date().toISOString() }, transaction);
        snapshots.save({ catalogEntryId, analysisVersionId, locale: "es", viewer: makeViewer("es"), gateReport, createdAt: new Date().toISOString() }, transaction);
        snapshots.save({ catalogEntryId, analysisVersionId, locale: "en", viewer: makeViewer("en"), gateReport, createdAt: new Date().toISOString() }, transaction);
      });
    }

    const result = {
      schema_version: "btc-grouped-cad-cycle-result/1.0",
      manifest_sha256: manifest.manifest_sha256,
      authorization_id: authorization.id,
      package: { name: "opencascade-tools", version: "0.0.9", pdf_parser: "pdf-parse@2.4.5" },
      downloaded_artifacts: [...resourceByKey.entries()].map(([key, item]) => ({ key, locator: item.source.locator, artifact_id: item.artifactId, sha256: sha256(artifactBytes.get(key)!), bytes: artifactBytes.get(key)!.byteLength })),
      glb: { artifact_id: validation.activeArtifact.id, sha256: validation.activeArtifact.checksum, bytes: conversionArtifactBytes, validated: true, validator: `${validation.metadata.validatorId}@${validation.metadata.validatorVersion}`, node_count: validation.metadata.counts.nodes },
      catalog: { entry_id: catalogEntryId, version: analysisVersionId, url: `http://localhost:3000/catalog/${catalogEntryId}?version=${analysisVersionId}` },
      mapped_components: mappings.map((mapping) => ({ component_id: mapping.componentId, name: mapping.officialName, node: mapping.nodeName, cards: [`card-${mapping.componentId}-es`, `card-${mapping.componentId}-en`] })),
      partial_card: { component_id: unknownManifestComponent, cards: [`card-${unknownManifestComponent}-es`, `card-${unknownManifestComponent}-en`] },
      gate_report: gateReport,
    };
    await writeImmutableJson(RESULT_PATH, result, "grouped cycle result");
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    connection.close();
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`GROUPED REAL CYCLE FAILED: ${error instanceof Error ? error.message : "unknown failure"}. No fixture or simulated result was labeled real.\n`);
    process.exitCode = 2;
  });
}
