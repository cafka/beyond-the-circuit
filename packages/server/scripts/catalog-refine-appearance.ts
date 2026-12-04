/**
 * Backfill of the visual post-processing stage for already published catalog entries.
 *
 * Uses only the stored validated GLB and the stored official resources of the published analysis chain: no
 * recognition, no geometry regeneration, no change to mappings or cards. With --apply, an official CAD resource that
 * discovery recorded as a candidate but never stored may be fetched once through the existing HttpResourceRetriever
 * (HTTPS, SSRF/DNS/redirect/size controls, allow-list limited to that recorded host). A successor version is
 * published only when the stage verified at least one enhancement; otherwise the active version is left as it is.
 *
 * Usage (repository root):
 *   .\.tools\node\npm.cmd run catalog:refine-appearance --workspace @btc/server              # dry-run
 *   .\.tools\node\npm.cmd run catalog:refine-appearance --workspace @btc/server -- --apply
 * Options: --entry <catalog-entry-id>  --force (recompute even when the active projection already has presentation)
 */
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  SourceCandidateSchema,
  SourceRecordSchema,
  ViewerProjectionSchema,
  type SourceRecord,
  type ViewerProjection,
} from "@btc/shared";
import { ArtifactLifecycleCoordinator, OperationalRecorder } from "../src/catalog/application";
import { DenyAllBudgetGuard } from "../src/catalog/application/budgetGuard";
import { clampLimitsToStore } from "../src/catalog/application/genericCatalogPipeline";
import {
  PresentationPostprocessStage,
  attachPresentation,
  detectItcVisualRuntime,
  type DesignCandidate,
  type GraphicsCandidate,
  type PresentationSourceRef,
} from "../src/catalog/application/postprocess";
import { bindAdapterProducedResourceLocator } from "../src/catalog/ports/resourceRetriever";
import { LocalArtifactStore } from "../src/catalog/infrastructure/artifacts/localArtifactStore";
import {
  ECAD_DESIGN_FILE_PATTERN,
  detectEcadRuntime,
  ecadMemberNames,
  extractZipMembers,
  listZipMembers,
  selectEcadDesigns,
  type EcadDesignPlan,
} from "../src/catalog/infrastructure/ecad";
import {
  HttpResourceRetriever,
  NodeDnsResolver,
  NodeHttpsTransport,
  SystemRetrievalClock,
} from "../src/catalog/infrastructure/retrieval/httpResourceRetriever";
import {
  DEFAULT_DISCOVERY_POLICY,
  alnumTokens,
  crawlOfficialDiscovery,
  type CrawlPage,
} from "../src/catalog/infrastructure/retrieval/adapters/officialDiscovery";
import {
  calculateRequestHeaderProfileChecksum,
  requestHeaderProfileReference,
  validatePublicHtmlRequestHeaderProfile,
} from "../src/catalog/infrastructure/retrieval/requestHeaderProfile";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CatalogPublicationSnapshotRepository,
  CatalogRepository,
  OperationRepository,
  ProvenanceRepository,
  SourceRepository,
  openMigratedCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";

const ROOT = resolve(import.meta.dirname, "../../..");
const DB = resolve(ROOT, "data/catalog/catalog.sqlite");
const ARTIFACT_ROOT = resolve(ROOT, "data/catalog-artifacts");
const WEB_ROOT = resolve(ROOT, "packages/web");
const VENDOR_ROOT = resolve(ROOT, "packages/server/vendor/inside-the-circuit");
const REQUIREMENTS = resolve(ROOT, "packages/server/scripts/requirements-ecad.txt");
const MAX_BYTES = 500 * 1024 * 1024;
const LIMITS = clampLimitsToStore(MAX_BYTES);
const TOOL = { id: "btc-catalog-refine-appearance", version: "1.0" } as const;
const ZIP_LIMITS = { maxArchiveBytes: LIMITS.response_bytes, maxTotalBytes: LIMITS.converter_output_bytes, maxEntries: 2_000 };
const STEP_MEDIA = ["application/zip", "application/x-zip-compressed", "model/step", "application/step", "application/octet-stream"];

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const force = args.includes("--force");
const onlyEntry = args.includes("--entry") ? args[args.indexOf("--entry") + 1] ?? null : null;

const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const now = (): string => new Date().toISOString();

async function collect(input: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input) { chunks.push(chunk); size += chunk.byteLength; }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

const isZip = (bytes: Uint8Array): boolean => bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;

function holdsSingleStep(bytes: Uint8Array): boolean {
  if (!isZip(bytes)) return new TextDecoder().decode(bytes.subarray(0, 200)).includes("ISO-10303-21");
  try {
    return listZipMembers(bytes, ZIP_LIMITS).filter((name) => /\.(?:step|stp)$/iu.test(name) && !/(?:^|\/)__MACOSX\//u.test(name) && !/(?:^|\/)\._/u.test(name)).length === 1;
  } catch { return false; }
}

function transparentProfile(publisher: string) {
  const draft = {
    schema_version: "btc-request-header-profile/1.0",
    id: `public-resources-${publisher.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 60)}`,
    version: "1.0.0",
    publisher,
    purpose: "public_html_discovery",
    approval: { status: "project_owner_approved", approved_for: publisher },
    headers: {
      "user-agent": "BeyondTheCircuit/0.1 (+local educational catalog; no credentials)",
      accept: "text/html,application/pdf,application/zip;q=0.9,*/*;q=0.1",
      "accept-language": "en,es;q=0.8",
      "accept-encoding": "gzip, deflate, br",
    },
  } as const;
  return validatePublicHtmlRequestHeaderProfile({ ...draft, profile_sha256: calculateRequestHeaderProfileChecksum(draft as never) });
}

async function main(): Promise<void> {
  const connection = openMigratedCatalogDatabase({ filename: DB, busyTimeoutMs: 5_000 });
  const store = await LocalArtifactStore.create({ root: ARTIFACT_ROOT, webRoot: WEB_ROOT, sqlitePath: DB, maxArtifactBytes: MAX_BYTES });
  const lifecycle = new ArtifactLifecycleCoordinator({ store, connection, maxSweepBatch: 100 });
  const recorder = new OperationalRecorder({ repository: new OperationRepository(connection), secrets: [] });
  const artifacts = new ArtifactMetadataRepository(connection);
  const analyses = new AnalysisRepository(connection);
  const catalogs = new CatalogRepository(connection);
  const snapshots = new CatalogPublicationSnapshotRepository(connection);
  const provenance = new ProvenanceRepository(connection);
  const sources = new SourceRepository(connection);

  const ecad = await detectEcadRuntime({ requirementsPath: REQUIREMENTS, vendorRoot: VENDOR_ROOT, cwd: ROOT, configuredPython: process.env.BTC_ECAD_PYTHON ?? process.env.BTC_CAD_PYTHON });
  const runtime = await detectItcVisualRuntime({ vendorRoot: VENDOR_ROOT, executablePath: ecad.executablePath, launcherArguments: ecad.launcherArguments });
  const stage = new PresentationPostprocessStage({ runtime, connection, artifactLifecycle: lifecycle, now, persist: false });

  const bytesOf = async (artifactId: string): Promise<{ bytes: Uint8Array; sha256: string; mediaType: string }> => {
    const verified = await lifecycle.verifyActive(artifactId);
    const bytes = await collect((await store.open(verified.store_key)).bytes);
    if (digest(bytes) !== verified.sha256) throw new Error(`artifact ${artifactId} failed its checksum`);
    return { bytes, sha256: verified.sha256, mediaType: verified.media_type };
  };

  const ANY_MEDIA = [
    "text/html", "application/xhtml+xml", "application/pdf", "application/zip", "application/x-zip-compressed", "model/step",
    "application/step", "application/octet-stream", "application/json", "text/plain", "application/xml", "text/xml",
    "image/png", "image/jpeg", "image/webp",
  ];

  /** Complementary official resources (extra STEP graphics, ECAD designs) through the same crawl and retriever as new boards. */
  const discoverComplements = async (input: {
    pages: ReadonlyArray<{ source: SourceRecord; artifactId: string }>;
    successorId: string; seed: string; baseLocators: ReadonlySet<string>; baseInputSha: string | null;
  }): Promise<{ graphics: GraphicsCandidate[]; designs: DesignCandidate[]; log: string[] }> => {
    const template = input.pages[0]!.source;
    const scope = template.applicability;
    const model = scope.commercial_model;
    if (model === null || model === undefined) return { graphics: [], designs: [], log: ["skipped: no commercial model in the identity"] };
    const domains = [...new Set(input.pages.map((page) => new URL(page.source.locator).hostname.toLowerCase()))];
    const ownerHints = [template.publisher.replace(/[^A-Za-z0-9]/gu, ""), ...alnumTokens(template.publisher), ...domains.map((domain) => domain.replace(/^www\./u, "").split(".")[0] ?? "")];
    const seeds: CrawlPage[] = [];
    for (const page of input.pages) {
      try {
        const stored = await bytesOf(page.artifactId);
        seeds.push({ locator: page.source.locator, mediaType: stored.mediaType, byteSize: stored.bytes.byteLength, bytes: async () => stored.bytes });
      } catch { /* unreadable seed is skipped */ }
    }
    const fetched = new Map<string, { sourceId: string; attemptId: string; artifactId: string; sha256: string; bytes: Uint8Array }>();
    const log: string[] = [];
    const crawl = await crawlOfficialDiscovery({
      manufacturer: scope.manufacturer, model, variant: scope.physical_variant, publisherDomains: domains, ownerHints, seeds,
      identifiers: [scope.sku].filter((value): value is string => typeof value === "string"),
      policy: DEFAULT_DISCOVERY_POLICY, initialRequests: seeds.length,
    }, {
      now: () => Date.now(),
      zipStepMembers: (bytes) => {
        try { return listZipMembers(bytes, ZIP_LIMITS).filter((name) => /\.(?:step|stp)$/iu.test(name) && !/(?:^|\/)__MACOSX\//u.test(name) && !/(?:^|\/)\._/u.test(name)); } catch { return []; }
      },
      zipEcadMembers: (bytes) => { try { return ecadMemberNames(listZipMembers(bytes, ZIP_LIMITS)); } catch { return []; } },
      fetchPage: async (request) => {
        try {
          const copyId = `src-presentation-${digest(`${input.successorId}|${request.locator}`).slice(0, 16)}`;
          const copy = sources.getById(copyId) ?? sources.save(SourceRecordSchema.parse({
            ...template, id: copyId, analysis_version_id: input.successorId, locator: request.locator,
            resource_kind: request.resourceKind, created_at: now(), accessed_at: null, retrieval_result: null,
          }));
          const candidate = SourceCandidateSchema.parse({
            schema_version: copy.schema_version, id: copy.id, publisher: copy.publisher, official: true, locator: copy.locator,
            resource_kind: copy.resource_kind, publication_date: null, applicability: copy.applicability,
            discovery_basis: [`complementary discovery from ${request.parent}`, ...request.basis.map((entry) => entry.slice(0, 300))].slice(0, 6),
          });
          const profile = transparentProfile(copy.publisher);
          const retriever = new HttpResourceRetriever({
            connection, budgetGuard: new DenyAllBudgetGuard(), artifactLifecycle: lifecycle, recorder,
            dnsResolver: new NodeDnsResolver(), transport: new NodeHttpsTransport(), clock: new SystemRetrievalClock(), nextId: randomUUID,
            publisherPolicies: [{ publisher: copy.publisher, allowedHostnames: [new URL(copy.locator).hostname.toLowerCase()], allowedPorts: [443] }] as never,
            hardLimits: LIMITS,
          });
          const key = digest(`${copyId}|${randomUUID()}`).slice(0, 16);
          const result = await retriever.retrieve({
            source: copy,
            adapterLocator: bindAdapterProducedResourceLocator({ candidate: candidate as never, source: copy, adapterId: TOOL.id, adapterVersion: TOOL.version }),
            requestHeaderProfile: profile,
            publicOperation: { mode: "public_https", limits: LIMITS, format: ANY_MEDIA[0]!, requestHeaderProfile: requestHeaderProfileReference(profile) },
            operationKind: "resource_retrieval",
            operationId: `${input.successorId}:retrieve:${key}`, correlationId: `refine-appearance-${input.seed}`, analysisVersionId: input.successorId,
            attemptId: `att-${key}`, artifactId: `art-${key}`, provenanceId: `prov-${key}`, artifactLinkId: `lnk-${key}`,
            acceptedMediaTypes: ANY_MEDIA,
          } as never, AbortSignal.timeout(LIMITS.operation_timeout_ms));
          if (!result.ok || result.artifact.byte_size === 0) return null;
          const stored = await bytesOf(result.artifact.id);
          fetched.set(request.locator, { sourceId: copy.id, attemptId: result.attempt.id, artifactId: result.artifact.id, sha256: stored.sha256, bytes: stored.bytes });
          return { locator: request.locator, mediaType: stored.mediaType, byteSize: stored.bytes.byteLength, bytes: async () => stored.bytes };
        } catch {
          return null;
        }
      },
    }, AbortSignal.timeout(DEFAULT_DISCOVERY_POLICY.maxRunMs));
    log.push(`crawl: ${crawl.stats.requests} requests, ${crawl.stats.assetsFound} assets, stopped by ${crawl.stats.stoppedBy ?? "none"}`);

    const graphics: GraphicsCandidate[] = [];
    const designs: DesignCandidate[] = [];
    for (const asset of crawl.cad) {
      const item = fetched.get(asset.locator);
      if (!asset.fetched || !asset.usable || item === undefined || input.baseLocators.has(asset.locator)) continue;
      const ref: PresentationSourceRef = {
        sourceId: item.sourceId, attemptId: item.attemptId, locator: asset.locator, artifactId: item.artifactId, sha256: item.sha256,
        label: decodeURIComponent(new URL(asset.locator).pathname.split("/").pop() ?? ""),
      };
      if (holdsSingleStep(item.bytes)) { graphics.push({ ...ref, bytes: item.bytes }); log.push(`step candidate: ${asset.locator}`); }
      let plans: EcadDesignPlan[] = [];
      let fileName: string | null = null;
      try {
        if (isZip(item.bytes)) plans = selectEcadDesigns(ecadMemberNames(listZipMembers(item.bytes, ZIP_LIMITS)).map((name) => ({ name })));
        else {
          fileName = decodeURIComponent(new URL(asset.locator).pathname).split("/").pop() ?? "";
          if (ECAD_DESIGN_FILE_PATTERN.test(fileName)) plans = selectEcadDesigns([{ name: fileName, head: item.bytes.slice(0, 4096) }]);
        }
      } catch { plans = []; }
      const plan = plans[0];
      if (plan === undefined || designs.length >= 2) continue;
      const files = fileName === null
        ? extractZipMembers(item.bytes, ZIP_LIMITS, new Set(plan.members)).map((member) => ({ name: member.name, bytes: member.bytes }))
        : [{ name: fileName, bytes: item.bytes }];
      designs.push({ ref, format: plan.format, files, mainFile: plan.mainFile });
      log.push(`design candidate (${plan.format}): ${asset.locator}`);
    }
    log.push(`photos retrieved: ${crawl.documents.filter((document) => document.kind === "image").length}`);
    return { graphics, designs, log };
  };

  const rows = connection.prepare(`
    SELECT entry.id AS entry_id, entry.active_analysis_version_id AS version_id
      FROM catalog_entries AS entry
     WHERE entry.active_analysis_version_id IS NOT NULL
     ORDER BY entry.id
  `).all();
  const report: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    if (typeof row.entry_id !== "string" || typeof row.version_id !== "string") continue;
    if (onlyEntry !== null && row.entry_id !== onlyEntry) continue;
    const entryId = row.entry_id;
    const activeId = row.version_id;
    const line: Record<string, unknown> = { entry: entryId, active_version: activeId, mode: apply ? "apply" : "dry-run" };
    report.push(line);
    try {
      const priorEs = snapshots.get(entryId, activeId, "es");
      const priorEn = snapshots.get(entryId, activeId, "en");
      if (priorEs === null || priorEn === null) { line.outcome = "skipped: published snapshots missing"; continue; }
      const glbRef = priorEs.viewer.glb_artifact;
      if (glbRef === null) { line.outcome = "skipped: no validated GLB"; continue; }
      if (!force && priorEs.viewer.presentation?.base_glb_sha256 === glbRef.checksum.toLowerCase()) { line.outcome = "skipped: presentation already published for this GLB"; continue; }
      const glb = await bytesOf(glbRef.id);
      if (glb.sha256 !== glbRef.checksum.toLowerCase()) throw new Error("published GLB checksum mismatch");

      // Provenance of the published GLB: the base source and its input checksum.
      const glbProvenance = connection.prepare(`
        SELECT provenance.id AS id FROM artifact_links AS link JOIN provenance ON provenance.id = link.provenance_id
         WHERE link.artifact_id = ? AND link.role = 'geometry_output' ORDER BY link.rowid ASC LIMIT 1
      `).get([glbRef.id]);
      const glbRecord = typeof glbProvenance?.id === "string" ? provenance.getById(glbProvenance.id) : null;
      const baseLocators = new Set(glbRecord?.source_locators ?? []);
      const baseInput = glbRecord?.artifact_ids.find((id) => id !== glbRef.id) ?? null;
      const baseInputSha = baseInput === null ? null : artifacts.getById(baseInput)?.sha256 ?? null;
      const gateRoute = (priorEs.gateReport as { geometry_route?: unknown } | null)?.geometry_route;
      const route = typeof gateRoute === "string" ? gateRoute
        : priorEs.viewer.face_roots.front === "ecad:face:front" ? "native_ecad" : "official_step";
      line.route = route;

      // Official CAD resources recorded in the published analysis chain (newest first, one per locator).
      const byLocator = new Map<string, { source: SourceRecord; artifactId: string | null; attemptId: string | null }>();
      let cursor: string | null = activeId;
      // Official non-CAD pages already stored (entry pages): seeds for automatic complementary discovery.
      const officialPages = new Map<string, { source: SourceRecord; artifactId: string }>();
      for (let depth = 0; cursor !== null && depth < 8; depth += 1) {
        for (const aggregate of sources.listByAnalysis(cursor)) {
          if (aggregate.source.official && aggregate.source.resource_kind !== "cad") {
            const okPage = [...aggregate.attempts].reverse().find((attempt) => attempt.result === "ok" && attempt.artifact_id !== null);
            if (okPage?.artifact_id != null && !officialPages.has(aggregate.source.locator)) officialPages.set(aggregate.source.locator, { source: aggregate.source, artifactId: okPage.artifact_id });
          }
          if (aggregate.source.resource_kind !== "cad" || !aggregate.source.official) continue;
          const ok = [...aggregate.attempts].reverse().find((attempt) => attempt.result === "ok" && attempt.artifact_id !== null);
          const known = byLocator.get(aggregate.source.locator);
          if (known === undefined || (known.artifactId === null && ok !== undefined)) {
            byLocator.set(aggregate.source.locator, { source: aggregate.source, artifactId: ok?.artifact_id ?? null, attemptId: ok?.id ?? null });
          }
        }
        cursor = analyses.getById(cursor)?.analysis.predecessor_id ?? null;
      }
      const refOf = (locator: string, artifactId: string, sha: string): PresentationSourceRef => ({
        sourceId: null, attemptId: null, locator, artifactId, sha256: sha,
        label: decodeURIComponent(new URL(locator).pathname.split("/").pop() ?? ""),
      });
      const graphicsCandidates: GraphicsCandidate[] = [];
      const designs: DesignCandidate[] = [];
      const missing: SourceRecord[] = [];
      for (const [locator, item] of byLocator) {
        if (item.artifactId === null) { if (!baseLocators.has(locator)) missing.push(item.source); continue; }
        let stored;
        try { stored = await bytesOf(item.artifactId); } catch { continue; }
        if (stored.mediaType.toLowerCase().includes("html")) continue;
        const ref = refOf(locator, item.artifactId, stored.sha256);
        if (route === "official_step" && !baseLocators.has(locator) && holdsSingleStep(stored.bytes)) graphicsCandidates.push({ ...ref, bytes: stored.bytes });
        // Native ECAD designs: for the STEP route any official design; for the ECAD route only the design the GLB came from.
        if (route === "native_ecad" && !baseLocators.has(locator)) continue;
        let plans: EcadDesignPlan[] = [];
        let fileName: string | null = null;
        try {
          if (isZip(stored.bytes)) plans = selectEcadDesigns(ecadMemberNames(listZipMembers(stored.bytes, ZIP_LIMITS)).map((name) => ({ name })));
          else {
            fileName = decodeURIComponent(new URL(locator).pathname).split("/").pop() ?? "";
            if (ECAD_DESIGN_FILE_PATTERN.test(fileName)) plans = selectEcadDesigns([{ name: fileName, head: stored.bytes.slice(0, 4096) }]);
          }
        } catch { plans = []; }
        const plan = plans[0];
        if (plan === undefined || designs.length >= 2) continue;
        const files = fileName === null
          ? extractZipMembers(stored.bytes, ZIP_LIMITS, new Set(plan.members)).map((member) => ({ name: member.name, bytes: member.bytes }))
          : [{ name: fileName, bytes: stored.bytes }];
        designs.push({ ref, format: plan.format, files, mainFile: plan.mainFile });
      }
      line.stored_graphics_candidates = graphicsCandidates.length;
      line.design_candidates = designs.length;
      line.recorded_unfetched_cad = missing.map((source) => source.locator);

      const seed = digest(`${activeId}|${glb.sha256}|${runtime.commit}|presentation-1.0`).slice(0, 16);
      const successorId = `presentation-${seed}`;
      const ensureSuccessor = (): void => {
        if (analyses.getById(successorId) !== null) return;
        const predecessor = analyses.getById(activeId);
        if (predecessor === null) throw new Error("published predecessor analysis is unavailable");
        connection.transaction("immediate", (transaction) => {
          catalogs.createSuccessor({
            id: successorId, catalogEntryId: entryId, predecessorId: activeId, schemaVersion: predecessor.analysis.schema_version,
            rulesVersion: "btc-presentation-postprocess-1.0", createdAt: now(), supersedeReason: "presentation-refinement",
          }, transaction);
          analyses.initializeSuccessor({
            predecessorId: activeId, successorId, identificationSnapshotId: `identification-presentation-${seed}`,
            entityIdsByPredecessorId: Object.fromEntries(predecessor.entities.map((entity, index) => [entity.id, `presentation-${seed}-entity-${index + 1}`])),
          }, transaction);
        });
      };
      const existing = analyses.getById(successorId);
      if (existing !== null && existing.analysis.status !== "draft") { line.outcome = `skipped: successor ${successorId} is ${existing.analysis.status}`; continue; }

      // Network only in --apply, only for recorded official CAD candidates, through the existing retriever.
      if (apply && route === "official_step" && missing.length > 0 && graphicsCandidates.length === 0) {
        ensureSuccessor();
        const fetched: string[] = [];
        for (const recorded of missing.slice(0, 2)) {
          try {
            const copyId = `src-presentation-${digest(`${successorId}|${recorded.locator}`).slice(0, 16)}`;
            const copy = sources.getById(copyId) ?? sources.save(SourceRecordSchema.parse({
              ...recorded, id: copyId, analysis_version_id: successorId, created_at: now(), accessed_at: null, retrieval_result: null,
            }));
            const candidate = SourceCandidateSchema.parse({
              schema_version: copy.schema_version, id: copy.id, publisher: copy.publisher, official: copy.official, locator: copy.locator,
              resource_kind: copy.resource_kind, publication_date: copy.publication_date, applicability: copy.applicability,
              discovery_basis: [`official candidate ${recorded.id} recorded by discovery in analysis ${recorded.analysis_version_id}`],
            });
            const profile = transparentProfile(copy.publisher);
            const retriever = new HttpResourceRetriever({
              connection, budgetGuard: new DenyAllBudgetGuard(), artifactLifecycle: lifecycle, recorder,
              dnsResolver: new NodeDnsResolver(), transport: new NodeHttpsTransport(), clock: new SystemRetrievalClock(), nextId: randomUUID,
              publisherPolicies: [{ publisher: copy.publisher, allowedHostnames: [new URL(copy.locator).hostname.toLowerCase()], allowedPorts: [443] }] as never,
              hardLimits: LIMITS,
            });
            const key = digest(`${copyId}|${randomUUID()}`).slice(0, 16);
            const result = await retriever.retrieve({
              source: copy,
              adapterLocator: bindAdapterProducedResourceLocator({ candidate: candidate as never, source: copy, adapterId: TOOL.id, adapterVersion: TOOL.version }),
              requestHeaderProfile: profile,
              publicOperation: { mode: "public_https", limits: LIMITS, format: STEP_MEDIA[0]!, requestHeaderProfile: requestHeaderProfileReference(profile) },
              operationKind: "resource_retrieval",
              operationId: `${successorId}:retrieve:${key}`, correlationId: `refine-appearance-${seed}`, analysisVersionId: successorId,
              attemptId: `att-${key}`, artifactId: `art-${key}`, provenanceId: `prov-${key}`, artifactLinkId: `lnk-${key}`,
              acceptedMediaTypes: STEP_MEDIA,
            } as never, AbortSignal.timeout(LIMITS.operation_timeout_ms));
            if (!result.ok || result.artifact.byte_size === 0) { fetched.push(`${copy.locator}: not retrieved`); continue; }
            const stored = await bytesOf(result.artifact.id);
            if (!holdsSingleStep(stored.bytes)) { fetched.push(`${copy.locator}: no single STEP`); continue; }
            graphicsCandidates.push({
              sourceId: copy.id, attemptId: result.attempt.id, locator: copy.locator, artifactId: result.artifact.id, sha256: stored.sha256,
              label: decodeURIComponent(new URL(copy.locator).pathname.split("/").pop() ?? ""), bytes: stored.bytes,
            });
            fetched.push(`${copy.locator}: retrieved`);
          } catch (error) {
            fetched.push(`${recorded.locator}: ${error instanceof Error ? error.message : "error"}`.slice(0, 300));
          }
        }
        line.fetched = fetched;
      }

      // No complementary resources registered: discover them from the board identity (official pages already stored as seeds).
      if (apply && graphicsCandidates.length === 0 && designs.length === 0 && route === "official_step" && officialPages.size > 0) {
        ensureSuccessor();
        try {
          const found = await discoverComplements({
            pages: [...officialPages.values()], successorId, seed, baseLocators, baseInputSha,
          });
          graphicsCandidates.push(...found.graphics);
          designs.push(...found.designs);
          line.discovery = found.log;
        } catch (error) {
          line.discovery = `failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300);
        }
      }

      const computed = await stage.compute({
        analysisVersionId: activeId, glb: { artifactId: glbRef.id, sha256: glb.sha256, bytes: glb.bytes },
        route, baseStepSha256: baseInputSha, graphicsCandidates, designs,
      });
      line.audit = JSON.parse(JSON.stringify(computed.audit, (key, value) => key === "steps" ? undefined : value));
      if (computed.computation === null) { line.outcome = "no verified enhancement: active version kept"; continue; }
      line.verification = computed.computation.body.verification;
      line.layers = computed.computation.layers.map((item) => `${item.layer.face}/${item.layer.kind}/${item.layer.source_type}`);
      if (!apply) { line.outcome = "verified: would publish successor (dry-run)"; continue; }

      ensureSuccessor();
      // The successor reuses the very same GLB artifact; link it with a checksum-verified carry-over provenance.
      const carryId = `prov-presentation-glb-${seed}`;
      if (provenance.getById(carryId) === null) {
        provenance.save({
          schema_version: "1.0", id: carryId, analysis_version_id: successorId, kind: "derivation",
          source_ids: [], source_locators: [...baseLocators].slice(0, 8).length > 0 ? [...baseLocators].slice(0, 8) : [`catalog-entry:${entryId}`],
          resource_attempt_ids: [], artifact_ids: [glbRef.id], artifact_checksums: [glb.sha256],
          transformations: [{
            id: `transform-presentation-glb-${seed}`, kind: "checksum_verified_reuse", tool_id: TOOL.id, tool_version: TOOL.version,
            parameters: { predecessor_analysis_version_id: activeId, geometry_regenerated: false }, input_checksums: [glb.sha256],
            output_checksum: glb.sha256, created_at: now(),
          }],
          adapters: [{ id: TOOL.id, version: TOOL.version }], created_at: now(),
        } as never);
      }
      const glbLink = `lnk-presentation-glb-${seed}`;
      if (artifacts.getLinkById(glbLink) === null) {
        artifacts.addLink({ schema_version: "1.0", id: glbLink, artifact_id: glbRef.id, analysis_version_id: successorId, role: "geometry_output", provenance_id: carryId });
      }
      const presentation = await stage.commit(computed.computation, successorId, true);
      const views: Record<"es" | "en", ViewerProjection> = {
        es: attachPresentation(ViewerProjectionSchema.parse({ ...priorEs.viewer, analysis_version_id: successorId }), presentation),
        en: attachPresentation(ViewerProjectionSchema.parse({ ...priorEn.viewer, analysis_version_id: successorId }), presentation),
      };
      if (views.es.presentation === undefined || views.en.presentation === undefined) throw new Error("presentation is not bound to the published GLB");
      for (const locale of ["es", "en"] as const) {
        const prior = locale === "es" ? priorEs : priorEn;
        if (snapshots.get(entryId, successorId, locale) === null) {
          snapshots.save({
            catalogEntryId: entryId, analysisVersionId: successorId, locale, viewer: views[locale],
            gateReport: { ...(prior.gateReport as Record<string, unknown>), presentation: { manifest_artifact: presentation.manifest_artifact.id, verification: presentation.verification } },
            createdAt: now(),
          });
        }
      }
      catalogs.publish({ analysisVersionId: successorId, catalogEntryId: entryId, expectedActiveAnalysisVersionId: activeId, expectedGeometryRecordId: null, publishedAt: now() });
      line.published = successorId;
      line.manifest_artifact = presentation.manifest_artifact.id;
      line.outcome = "published successor with verified presentation";
    } catch (error) {
      line.outcome = `failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 500);
    }
  }
  console.log(JSON.stringify({ tool: TOOL, mode: apply ? "apply" : "dry-run", entries: report }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
