import { createHash, randomUUID } from "node:crypto";
import { PDFParse } from "pdf-parse";
import {
  SourceCandidateSchema,
  SourceFindingsSchema,
  SourceRecordSchema,
  ViewerProjectionSchema,
  type ApplicabilityScope,
  type EducationalCardProjection,
  type PublicHtmlRequestHeaderProfile,
  type ResourceKind,
  type SourceCandidate,
  type SourceRecord,
  type ViewerComponent,
  type ViewerProjection,
} from "@btc/shared";
import type { ArtifactStore, CadConverter, SourceAdapter, SqliteConnectionPort } from "../ports";
import { bindAdapterProducedResourceLocator } from "../ports/resourceRetriever";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CatalogPublicationSnapshotRepository,
  CatalogRepository,
  EvidenceRepository,
  JobRepository,
  ProvenanceRepository,
  SourceRepository,
} from "../infrastructure/sqlite";
import {
  HttpResourceRetriever,
  NodeDnsResolver,
  NodeHttpsTransport,
  SystemRetrievalClock,
} from "../infrastructure/retrieval/httpResourceRetriever";
import {
  calculateRequestHeaderProfileChecksum,
  requestHeaderProfileReference,
  validatePublicHtmlRequestHeaderProfile,
} from "../infrastructure/retrieval/requestHeaderProfile";
import {
  DEFAULT_DISCOVERY_POLICY,
  alnumTokens,
  crawlOfficialDiscovery,
  isAccessoryName,
  modelTokens,
  nameCoverage,
  variantCompatibility,
  type CrawlFetchRequest,
  type CrawlPage,
  type DiscoveryPolicy,
} from "../infrastructure/retrieval/adapters/officialDiscovery";
import {
  RegistryEntryPageAdapter,
  type PublisherRegistry,
} from "../infrastructure/retrieval/adapters/publisherCatalog";
import type { AnalysisIngestionResult, AnalysisIngestor } from "./analysisIngestor";
import { identityComparisonKey } from "./identityVerifier";
import type { ArtifactLifecycleCoordinator } from "./artifactLifecycleCoordinator";
import { DenyAllBudgetGuard } from "./budgetGuard";
import type { CatalogMatcher } from "./catalogMatcher";
import {
  CatalogAnalysisOrchestrator,
  OrchestrationStageError,
  RepositoryOrchestrationJobPort,
  type ApplicationStagePlan,
  type CadConversionStageOutcome,
  type CadDiscoveryStageOutcome,
  type CadRetrievalStageOutcome,
  type CatalogAnalysisOrchestratorPorts,
  type CatalogAnalysisRunResult,
  type CatalogMatchStageOutcome,
  type IdentityVerificationOutcome,
  type OrchestrationContext,
  type PublicationStageOutcome,
  type StageOutcome,
} from "./catalogAnalysisOrchestrator";
import { DOCUMENTATION_RESOURCE_KINDS, DocumentationPlanner, type PersistedSourceCandidate } from "./documentationPlanner";
import type { GlbValidationResult, GlbValidator } from "./glbValidator";
import {
  extractStepEntries,
  glbNodeNames,
  sha256,
} from "./groupedRealCycleSupport";
import {
  IdentityVerifier,
  type IdentitySourceAssertion,
  type PlannerIdentityScope,
} from "./identityVerifier";
import type { OperationalRecorder } from "./operationalRecorder";
import type { SourceFindingNormalizationService } from "./sourceFindingNormalizationService";
import { discriminatorsCompatible, identityKey, resolveEntryId } from "./catalogEntryResolver";
import type { EvidenceResolutionService, PersistedEvidenceResolution, StoredSourceFinding } from "./evidenceResolutionService";
import type { EducationalCardService } from "./educationalCardService";
import { PartialGeometryBuilder, PARTIAL_GEOMETRY_RULE_VERSION, type PartialGeometryManifest } from "../domain/partialGeometryBuilder";
import {
  PresentationPostprocessStage,
  attachPresentation,
  detectItcVisualRuntime,
  type DesignCandidate,
  type GraphicsCandidate,
} from "./postprocess";
import {
  ECAD_DESIGN_FILE_PATTERN,
  ECAD_READER_ID,
  boardFacts,
  buildEcadModel,
  componentFacts,
  componentDisplayName,
  ecadMemberNames,
  extractZipMembers,
  glbNodeNameList,
  listZipMembers,
  mappableComponents,
  selectEcadDesigns,
  selectGeometryRoute,
  selectRegistrationBindings,
  type EcadBuilder,
  type EcadDesignPlan,
  type EcadModel,
  type EcadComponent,
  type GeometryRoute,
  type ZipLimits,
} from "../infrastructure/ecad";

export const GENERIC_PIPELINE_VERSION = "generic-catalog-pipeline/1.0" as const;

const BASE_LIMITS = {
  network_attempts: 24,
  conversion_attempts: 3,
  concurrent_operations: 2,
  redirects: 3,
  response_bytes: 100 * 1024 * 1024,
  decompressed_bytes: 100 * 1024 * 1024,
  operation_timeout_ms: 180_000,
  converter_cpu_ms: 900_000,
  converter_output_bytes: 500 * 1024 * 1024,
} as const;
/** The artifact store rejects any expectation above its own limit, so retrieval/conversion byte limits must not exceed it. */
export function clampLimitsToStore(maxArtifactBytes?: number): typeof BASE_LIMITS {
  if (maxArtifactBytes === undefined) return BASE_LIMITS;
  return {
    ...BASE_LIMITS,
    response_bytes: Math.min(BASE_LIMITS.response_bytes, maxArtifactBytes),
    decompressed_bytes: Math.min(BASE_LIMITS.decompressed_bytes, maxArtifactBytes),
    converter_output_bytes: Math.min(BASE_LIMITS.converter_output_bytes, maxArtifactBytes),
  };
}
const MAX_LINKED_DOCUMENTS = 12;
const MAX_MAPPINGS = 40;
const FETCH_ATTEMPTS = 2;
const STRUCTURAL_WORDS = new Set(["PCB", "BOARD", "ASSEMBLY", "COMPONENT", "BODY", "PART", "MODEL", "SOLID", "ROOT", "SCENE"]);
/** Matcher reasons that always forbid reuse: conflicting evidence or a damaged/expired published version. */
const HARD_MATCH_REASONS: ReadonlySet<string> = new Set([
  "unresolved_contradiction", "applicability_expired", "artifact_missing", "artifact_inactive", "checksum_changed",
  "artifact_integrity_failed", "catalog_entry_missing", "active_analysis_missing", "schema_incompatible",
]);
const KIND_PRIORITY: readonly ResourceKind[] = ["cad", "mechanical", "schematic", "pinout", "bom", "revision_note"];

export interface GenericCatalogPipelineOptions {
  readonly connection: SqliteConnectionPort;
  readonly artifactStore: ArtifactStore;
  readonly artifactLifecycle: ArtifactLifecycleCoordinator;
  readonly recorder: OperationalRecorder;
  readonly analysisIngestor: AnalysisIngestor;
  readonly identityVerifier: IdentityVerifier;
  readonly catalogMatcher: CatalogMatcher;
  readonly findingNormalization: SourceFindingNormalizationService;
  readonly glbValidator: GlbValidator;
  readonly cadConverter: CadConverter;
  readonly converterIdentity: { readonly id: string; readonly version: string; readonly canConvert: boolean };
  readonly descriptorAdapters: readonly SourceAdapter[];
  readonly registry: PublisherRegistry;
  readonly publisherDomains: ReadonlyMap<string, readonly string[]>;
  /** Versioned limits for multi-hop official discovery. Defaults to the built-in policy. */
  readonly discoveryPolicy?: DiscoveryPolicy;
  readonly now?: () => string;
  /** Configured artifact store limit. Byte limits requested from the store never exceed it. */
  readonly maxArtifactBytes?: number;
  /** Native ECAD route. Absent when the pinned Python packages are missing; `ecadUnavailableReason` says why. */
  readonly ecadBuilder?: EcadBuilder | undefined;
  readonly ecadUnavailableReason?: string | undefined;
  /** Documented-fact pipeline used by the ECAD route. Without them the route still builds geometry but no component cards. */
  readonly evidenceResolution?: EvidenceResolutionService | undefined;
  readonly educationalCards?: EducationalCardService | undefined;
  readonly partialGeometryBuilder?: PartialGeometryBuilder | undefined;
  /** Visual post-processing after GLB validation. Defaults to the vendored ITC stage when the ECAD runtime exists; null disables it. */
  readonly presentationStage?: PresentationPostprocessStage | null | undefined;
}

interface RetrievedDoc {
  readonly source: SourceRecord;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly artifactId: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly mediaType: string;
  readonly attemptId: string;
  readonly reused: boolean;
}

interface FetchFailure {
  readonly locator: string;
  readonly kind: ResourceKind;
  readonly category: string;
  readonly httpStatus: number | null;
  readonly attemptId: string;
}

interface MappedComponent {
  readonly entityId: string;
  readonly term: string;
  readonly nodeName: string;
  readonly doc: RetrievedDoc;
  readonly attributeId: string;
  readonly evidenceId: string;
}

interface DocumentedSubstrate {
  readonly dims: { readonly widthMm: number; readonly lengthMm: number; readonly thicknessMm: number | null };
  readonly resolution: PersistedEvidenceResolution;
  readonly sourceIds: string[];
}

interface EcadCandidate {
  readonly doc: RetrievedDoc;
  readonly plans: readonly EcadDesignPlan[];
  readonly zip: boolean;
  /** File name of a single-file design; null for archives. */
  readonly fileName: string | null;
}

interface EcadMappedComponent {
  readonly component: EcadComponent;
  readonly entityId: string;
  readonly evidenceIds: readonly string[];
  readonly cards: Partial<Record<"es" | "en", EducationalCardProjection>>;
}

interface EcadRouteState {
  readonly model: EcadModel;
  readonly doc: RetrievedDoc;
  readonly plan: EcadDesignPlan;
  readonly glbSha256: string;
  /** Components with a marker node in the GLB and their deterministic entity ids. */
  readonly components: ReadonlyArray<{ readonly component: EcadComponent; readonly entityId: string }>;
  mapped: EcadMappedComponent[];
}

interface RunState {
  scope: PlannerIdentityScope | null;
  ecadCandidates: EcadCandidate[];
  ecad: EcadRouteState | null;
  /** Component bindings from a verified ECAD registration onto an official STEP model. The STEP geometry is unchanged. */
  ecadEnrichment: EcadRouteState | null;
  partial: PartialGeometryManifest | null;
  route: GeometryRoute | null;
  routeSkips: Array<{ route: GeometryRoute; reason: string }>;
  /** License references recorded by discovery, by asset locator. References only; no license file is fetched or redistributed. */
  licenses: Map<string, string | null>;
  candidates: PersistedSourceCandidate[];
  retrieved: Map<string, RetrievedDoc>;
  byLocator: Map<string, RetrievedDoc | null>;
  failures: FetchFailure[];
  texts: Map<string, string>;
  /** CAD locators ranked by the multi-hop discovery (best first). */
  cadOrder: string[];
  /** Asset hosts approved during this run because a verified official page linked to them. */
  approvedHosts: Set<string>;
  step: { artifactId: string; sha256: string; attemptId: string; source: SourceRecord; adapterId: string; adapterVersion: string } | null;
  glb: { artifactId: string; provenanceId: string; bytes: number; reused: boolean } | null;
  glbBytes: Uint8Array | null;
  validation: Extract<GlbValidationResult, { ok: true }> | null;
  mappings: MappedComponent[];
  reuse: { entryId: string } | null;
  views: { es: ViewerProjection; en: ViewerProjection } | null;
  publishedEntryId: string | null;
  metrics: Record<string, unknown>;
}

export interface PipelineRunSummary {
  readonly metrics: Readonly<Record<string, unknown>>;
  readonly sources: ReadonlyArray<{ readonly locator: string; readonly kind: string; readonly ok: boolean; readonly reused: boolean }>;
  readonly failures: readonly FetchFailure[];
}

function short(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function slug(value: string): string {
  return value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 60);
}

/** Lowercase words; revision designators are canonical ("Rev3", "Rev. 3", "Revision 3" and "R3" become "r3"). */
function plain(value: string): string {
  return ` ${value.normalize("NFKC").toLowerCase()
    .replace(/(?<![\p{L}\p{N}])(?:rev(?:ision)?\.?|r)[\s_-]*(\d+)(?![\p{L}\p{N}])/gu, "r$1")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

export { modelTokens };

function tokenSet(value: string): Set<string> {
  return new Set(alnumTokens(value));
}

export function relevantToModel(text: string, manufacturer: string | null, model: string): boolean {
  const have = tokenSet(text);
  return modelTokens(manufacturer, model).every((token) => have.has(token));
}

function textMentionsModel(text: string, model: string): boolean {
  return plain(text).includes(plain(model));
}

function isZip(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

function acceptedMediaTypes(locator: string, kind: ResourceKind): string[] {
  const path = new URL(locator).pathname.toLowerCase();
  if (path.endsWith(".pdf")) return ["application/pdf"];
  // A page's own JSON data payload (static-site frameworks); analyzed for links only.
  if (path.endsWith(".json")) return ["application/json", "text/plain"];
  if (/\.(?:png|jpe?g|webp)$/u.test(path)) return ["image/png", "image/jpeg", "image/webp"];
  if (path.endsWith(".zip")) return ["application/zip", "application/x-zip-compressed", "application/octet-stream"];
  if (/\.(?:step|stp)$/u.test(path)) return ["model/step", "application/step", "application/octet-stream"];
  if (ECAD_DESIGN_FILE_PATTERN.test(path)) return ["application/octet-stream", "text/plain", "application/xml", "text/xml"];
  if (new URL(locator).hostname === "api.github.com") return ["application/json", "text/plain"];
  if (kind === "cad") return ["application/zip", "application/x-zip-compressed", "model/step", "application/step", "application/octet-stream", "text/html"];
  return ["text/html", "application/xhtml+xml"];
}

function stripHtml(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
    .replace(/<script[\s\S]*?<\/script>/giu, " ").replace(/<style[\s\S]*?<\/style>/giu, " ")
    .replace(/<[^>]+>/gu, " ").replace(/&nbsp;/gu, " ").replace(/&amp;/gu, "&").replace(/\s+/gu, " ").trim();
}

async function drain(input: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input) {
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function once(value: Uint8Array): Promise<AsyncIterable<Uint8Array>> {
  return (async function* () { yield value; })();
}

function transparentProfile(publisher: string): PublicHtmlRequestHeaderProfile {
  const draft = {
    schema_version: "btc-request-header-profile/1.0",
    id: `public-resources-${slug(publisher)}`,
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
  return validatePublicHtmlRequestHeaderProfile({
    ...draft,
    profile_sha256: calculateRequestHeaderProfileChecksum(draft as never),
  });
}

function hostAllowed(hostname: string, domains: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return domains.some((domain) => {
    const bare = domain.toLowerCase().replace(/^www\./u, "");
    return host === domain.toLowerCase() || host === bare || host.endsWith(`.${bare}`);
  });
}

const EMPTY_OUTCOME = (referenceId: string, warnings: StageOutcome["warnings"] = [], partial = false): StageOutcome =>
  ({ referenceId, partial, warnings });

/**
 * Board-neutral implementation of every CatalogAnalysisOrchestrator stage port. Board identity,
 * publisher locators and component names always come from data: descriptors, the publisher registry,
 * retrieved official documents and the converted CAD itself.
 */
export class GenericCatalogPipeline {
  private readonly analyses: AnalysisRepository;
  private readonly sources: SourceRepository;
  private readonly evidence: EvidenceRepository;
  private readonly provenance: ProvenanceRepository;
  private readonly artifacts: ArtifactMetadataRepository;
  private readonly catalogs: CatalogRepository;
  private readonly snapshots: CatalogPublicationSnapshotRepository;
  private readonly jobs: JobRepository;
  private readonly now: () => string;
  private readonly states = new Map<string, RunState>();
  readonly orchestrator: CatalogAnalysisOrchestrator;
  private readonly limits: typeof BASE_LIMITS;

  constructor(private readonly o: GenericCatalogPipelineOptions) {
    this.limits = clampLimitsToStore(o.maxArtifactBytes);
    this.analyses = new AnalysisRepository(o.connection);
    this.sources = new SourceRepository(o.connection);
    this.evidence = new EvidenceRepository(o.connection);
    this.provenance = new ProvenanceRepository(o.connection);
    this.artifacts = new ArtifactMetadataRepository(o.connection);
    this.catalogs = new CatalogRepository(o.connection);
    this.snapshots = new CatalogPublicationSnapshotRepository(o.connection);
    this.jobs = new JobRepository(o.connection);
    this.now = o.now ?? (() => new Date().toISOString());
    this.orchestrator = new CatalogAnalysisOrchestrator(this.ports(), { now: this.now });
  }

  /** Analyses that must not reuse an existing catalog entry (documentary retry of an already stored identification). */
  private readonly freshAnalyses = new Set<string>();

  /**
   * Ingests synchronously (ids are returned at once) and runs the remaining stages in the background. With
   * `forceFresh` the catalog match is skipped, so discovery, retrieval and geometry run again for a stored
   * identification; a successful run publishes a new version of the same entry.
   */
  start(identificationResult: unknown, correlationId: string, options: { readonly forceFresh?: boolean } = {}): { analysisId: string; jobId: string; done: Promise<CatalogAnalysisRunResult | null> } {
    const ingested = this.o.analysisIngestor.ingest(identificationResult);
    if (options.forceFresh === true) this.freshAnalyses.add(ingested.analysis.analysis.id);
    return { analysisId: ingested.analysis.analysis.id, jobId: ingested.job.id, done: this.runJob(ingested.job.id, correlationId) };
  }

  /** Runs one already ingested job to a terminal or paused state. Failures are recorded by the orchestrator. */
  runJob(jobId: string, correlationId: string): Promise<CatalogAnalysisRunResult | null> {
    try {
      this.rewindEvidencelessJob(jobId);
    } catch {
      // Keep the recorded failed stage; the orchestrator reports the real error.
    }
    return this.orchestrator.resume({ jobId, correlationId }).catch(() => null);
  }

  /**
   * A job that failed at publishing with no geometry and no retrieved document gains nothing from repeating
   * publishing. Retry resumes at source retrieval instead (scope, candidates and every stored artifact are kept;
   * only the cached per-locator failures are dropped so the sources are requested again).
   */
  private rewindEvidencelessJob(jobId: string): void {
    const job = this.jobs.getById(jobId);
    if (job === null || job.state !== "retryable_failure" || job.current_step !== "publishing") return;
    const state = this.states.get(job.analysis_version_id);
    if (state === undefined || state.scope === null || state.validation !== null || state.retrieved.size > 0) return;
    for (const [locator, doc] of [...state.byLocator]) if (doc === null) state.byLocator.delete(locator);
    state.failures = [];
    state.views = null;
    state.mappings = [];
    this.jobs.appendTransition({
      schema_version: "1.0", id: randomUUID(), job_id: job.id, from_state: "retryable_failure",
      to_state: "retrieving_sources", reason_code: "retry_without_evidence", occurred_at: this.now(),
    } as never, { currentStep: "retrieving_sources" });
  }

  summary(analysisId: string): PipelineRunSummary | null {
    const state = this.states.get(analysisId);
    if (state === undefined) return null;
    return {
      metrics: state.metrics,
      sources: state.candidates.map((candidate) => {
        const doc = state.byLocator.get(candidate.source.locator) ?? null;
        return { locator: candidate.source.locator, kind: candidate.source.resource_kind, ok: doc !== null, reused: doc?.reused ?? false };
      }),
      failures: state.failures,
    };
  }

  private state(ctx: OrchestrationContext): RunState {
    let state = this.states.get(ctx.analysisVersionId);
    if (state === undefined) {
      state = {
        ecadCandidates: [], ecad: null, ecadEnrichment: null, partial: null, route: null, routeSkips: [], licenses: new Map(),
        scope: null, candidates: [], retrieved: new Map(), byLocator: new Map(), failures: [], texts: new Map(), cadOrder: [], approvedHosts: new Set(),
        step: null, glb: null, glbBytes: null, validation: null, mappings: [], reuse: null, views: null,
        publishedEntryId: null, metrics: {},
      };
      this.states.set(ctx.analysisVersionId, state);
    }
    return state;
  }

  /** Local stages only; unexpected errors become retryable stage failures whose message is kept in operational_records. */
  private plan<T>(complete: (signal: AbortSignal) => Promise<T>): Promise<ApplicationStagePlan<T>> {
    return Promise.resolve({
      operations: [],
      complete: async (_operations, signal) => {
        try {
          return await complete(signal);
        } catch (error) {
          if (error instanceof OrchestrationStageError || (error instanceof DOMException && error.name === "AbortError")) throw error;
          throw new OrchestrationStageError("internal_error", "pipeline_stage_error",
            error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 900) : "Pipeline stage failed", true, { cause: error });
        }
      },
    });
  }

  private ingested(ctx: OrchestrationContext): AnalysisIngestionResult {
    const analysis = this.analyses.getById(ctx.analysisVersionId);
    const job = this.jobs.getById(ctx.jobId);
    if (analysis === null || job === null) {
      throw new OrchestrationStageError("not_found", "analysis_not_found", "Analysis or job disappeared", false);
    }
    // Re-hydrate persisted claims: the verifier needs them and resumed jobs have no in-memory ingestion result.
    return { analysis, job, claims: this.evidence.listClaims(ctx.analysisVersionId) } as unknown as AnalysisIngestionResult;
  }

  private ports(): CatalogAnalysisOrchestratorPorts {
    return {
      ingestion: { ingest: (input) => this.o.analysisIngestor.ingest(input) },
      jobs: new RepositoryOrchestrationJobPort(this.jobs),
      identityVerification: { plan: (ctx, phase) => this.plan((signal) => this.verifyIdentity(ctx, phase, signal)) },
      catalogMatching: { plan: (ctx, identity) => this.plan(() => this.matchCatalog(ctx, identity)) },
      documentationPlanning: { planOfficialFirst: (ctx) => this.plan((signal) => this.discover(ctx, signal)) },
      sourceRetrieval: { plan: (ctx) => this.plan((signal) => this.retrieveAll(ctx, signal)) },
      findingInspection: { plan: (ctx) => this.plan((signal) => this.inspectStoredDocuments(ctx, signal)) },
      evidenceNormalization: { plan: (ctx) => this.plan(() => this.normalizeEvidence(ctx)) },
      cadSelection: {
        planAfterDiscovery: (ctx) => this.plan(() => this.cadAfterDiscovery(ctx)),
        planAfterRetrieval: (ctx) => this.plan(() => this.cadAfterRetrieval(ctx)),
      },
      cadRetrieval: { plan: (ctx) => this.plan(async () => EMPTY_OUTCOME(`cad-retrieval:${ctx.analysisVersionId}`)) },
      cadConversion: { plan: (ctx) => this.plan((signal) => this.convertCad(ctx, signal)) },
      fallbackGeometry: { plan: (ctx) => this.plan((signal) => this.buildFallbackGeometry(ctx, signal)) },
      geometryValidation: { plan: (ctx) => this.plan(() => this.validateGeometry(ctx)) },
      learningProjection: { plan: (ctx) => this.plan(async (signal) => {
        const outcome = await this.projectLearning(ctx);
        await this.postprocessPresentation(ctx, signal);
        return outcome;
      }) },
      publication: { plan: (ctx) => this.plan(() => this.publish(ctx)) },
      budgetGuard: new DenyAllBudgetGuard(),
      operationalRecorder: this.o.recorder,
    };
  }

  // ---------------------------------------------------------------- identity & catalog
  private async verifyIdentity(
    ctx: OrchestrationContext,
    phase: "catalog_match" | "post_evidence",
    signal: AbortSignal,
  ): Promise<IdentityVerificationOutcome> {
    signal.throwIfAborted();
    const state = this.state(ctx);
    const ingested = this.ingested(ctx);
    const assertions: IdentitySourceAssertion[] = [];
    const publisherNames = [
      ...this.o.publisherDomains.keys(),
      ...this.o.registry.publishers.flatMap((entry) => [entry.name, ...entry.aliases]),
    ];
    if (phase === "post_evidence" && state.scope !== null) {
      const model = state.scope.applicability.commercial_model;
      // Official pages often omit the manufacturer prefix, so the model also matches without it.
      const bareModel = model === null ? null : identityComparisonKey(
        "commercial_model", model, {}, [...publisherNames, state.scope.applicability.manufacturer ?? ""],
      );
      for (const doc of state.retrieved.values()) {
        const text = state.texts.get(doc.artifactId);
        if (model === null || text === undefined || !doc.source.official
          || !(textMentionsModel(text, model) || (bareModel !== null && textMentionsModel(text, bareModel)))) continue;
        assertions.push({
          id: `assertion:${doc.source.id}`,
          source_id: doc.source.id,
          official: true,
          entity_kind: "board",
          dimensions: { commercial_model: model },
          applicability: doc.source.applicability,
        });
      }
    }
    const scope = this.o.identityVerifier.verify(ingested, assertions, publisherNames);
    state.scope = scope;
    if (scope.decisive_contradictions.length > 0) {
      throw new OrchestrationStageError("conflict", "decisive_identity_contradiction",
        `Identity has ${scope.decisive_contradictions.length} decisive contradiction(s); another photograph is required`, false);
    }
    if (scope.applicability.commercial_model === null) {
      throw new OrchestrationStageError("conflict", "identity_insufficient",
        "The identification has no commercial model; official documentation cannot be searched", false);
    }
    return {
      referenceId: `identity:${phase}:${ctx.analysisVersionId}`,
      partial: scope.verification !== "verified",
      warnings: scope.verification === "verified" ? [] : [{ code: "identity_provisional", message: "Identity is provisional until official documents corroborate it." }],
      verification: scope.verification,
    };
  }

  private async matchCatalog(ctx: OrchestrationContext, identity: IdentityVerificationOutcome): Promise<CatalogMatchStageOutcome> {
    const state = this.state(ctx);
    const scope = state.scope!;
    const wanted = scope.applicability;
    const rows = this.o.connection.prepare(
      "SELECT id, applicability_json FROM catalog_entries WHERE active_analysis_version_id IS NOT NULL",
    ).all();
    const warnings: { code: string; message: string }[] = [];
    if (this.freshAnalyses.has(ctx.analysisVersionId)) {
      state.metrics.catalog_reuse = "skipped: documentary retry of a stored identification";
      return { referenceId: `match:fresh:${ctx.analysisVersionId}`, partial: false, warnings, decision: "fresh", catalogEntryId: null };
    }
    for (const row of rows) {
      if (typeof row.id !== "string" || typeof row.applicability_json !== "string") continue;
      const applicability = JSON.parse(row.applicability_json) as ApplicabilityScope;
      const wantedKey = identityKey(wanted);
      if (wantedKey === null || identityKey(applicability) !== wantedKey || !discriminatorsCompatible(wanted, applicability)) continue;
      try {
        const entry = this.catalogs.getEntry(row.id);
        const version = entry?.active_analysis_version_id ?? null;
        const snapshot = version === null ? null : (this.snapshots.get(row.id, version, "es") ?? this.snapshots.get(row.id, version, "en"));
        if (snapshot === null || version === null) continue;
        const outcome = await this.o.catalogMatcher.match({ requestedIdentity: scope, catalogEntryId: row.id, viewerProjection: snapshot.viewer });
        if (outcome.outcome === "reuse") {
          state.reuse = { entryId: row.id };
          state.metrics.catalog_reuse = { entry_id: row.id, version };
          return { referenceId: `match:${row.id}`, partial: false, warnings, decision: "reuse", catalogEntryId: row.id };
        }
        // The strict matcher requires officially verified identity claims and geometry records that published
        // entries of this pipeline and their presentation successors do not carry, so it can never accept them.
        // Reuse the published projection when nothing decisive argues against it: same identity key, discriminators
        // compatible (checked above), none of the matcher's hard reasons, and the published GLB intact.
        const reasons = outcome.decision.reason_codes as readonly string[];
        const hard = reasons.filter((reason) => HARD_MATCH_REASONS.has(reason));
        if (hard.length === 0 && await this.publishedGlbIntact(snapshot.viewer)) {
          state.reuse = { entryId: row.id };
          state.metrics.catalog_reuse = { entry_id: row.id, version, basis: "published_projection_same_identity", matcher_reasons: reasons };
          return { referenceId: `match:${row.id}`, partial: false, warnings, decision: "reuse", catalogEntryId: row.id };
        }
        warnings.push({ code: `catalog_${outcome.outcome}`, message: `Existing entry ${row.id} was not reusable for this identity (${reasons.join(", ")}).`.slice(0, 500) });
      } catch (error) {
        warnings.push({ code: "catalog_match_error", message: error instanceof Error ? error.message : "Catalog match failed" });
      }
    }
    void identity;
    return { referenceId: `match:fresh:${ctx.analysisVersionId}`, partial: false, warnings, decision: "fresh", catalogEntryId: null };
  }

  /** Official PDF documents retrieved in this run (datasheets, schematics, mechanical drawings), for documented dimensions. */
  private async officialPdfs(state: RunState): Promise<Array<{ url: string; bytes: Uint8Array }>> {
    const pdfs: Array<{ url: string; bytes: Uint8Array }> = [];
    for (const doc of state.retrieved.values()) {
      if (!doc.source.official || !doc.mediaType.toLowerCase().includes("pdf") || pdfs.length >= 24) continue;
      try { pdfs.push({ url: doc.source.locator, bytes: await this.readBytes(doc.artifactId) }); } catch { /* unreadable artifact is skipped */ }
    }
    return pdfs;
  }

  /** The projection's GLB exists, is active and still has the checksum the projection names. */
  private async publishedGlbIntact(viewer: ViewerProjection): Promise<boolean> {
    const reference = viewer.glb_artifact;
    if (reference === null) return false;
    try {
      const artifact = await this.o.artifactLifecycle.verifyActive(reference.id);
      return artifact.sha256 === reference.checksum.toLowerCase() && artifact.media_type === reference.media_type;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- discovery
  private async discover(ctx: OrchestrationContext, signal: AbortSignal): Promise<StageOutcome> {
    const state = this.state(ctx);
    const scope = state.scope!;
    const adapters = [
      ...this.o.descriptorAdapters,
      new RegistryEntryPageAdapter(this.o.registry),
    ].map((adapter) => this.scopedAdapter(adapter, ctx.analysisVersionId));
    const planner = new DocumentationPlanner(adapters, this.sources);
    const plan = planner.createPlan(scope, DOCUMENTATION_RESOURCE_KINDS);
    const warnings: { code: string; message: string }[] = [];
    for (const kind of DOCUMENTATION_RESOURCE_KINDS) {
      const execution = await planner.executeNextPhase(plan, kind, signal);
      if (execution === null) continue;
      state.candidates.push(...execution.persisted_candidates);
      for (const failure of execution.failures) warnings.push({ code: "discovery_adapter_failed", message: `${failure.adapter_id}: ${failure.message}` });
    }
    if (state.candidates.length === 0) {
      warnings.push({
        code: "no_official_candidates",
        message: "No versioned descriptor or registered official publisher matched this identity; no source was invented.",
      });
    }
    state.metrics.discovery = { candidates: state.candidates.length, adapters: adapters.map((adapter) => `${adapter.id}@${adapter.version}`) };
    return EMPTY_OUTCOME(`discovery:${plan.id}`, warnings, state.candidates.length === 0);
  }

  /** Candidate ids must be unique across analyses because source ids are global primary keys. */
  private scopedAdapter(adapter: SourceAdapter, analysisVersionId: string): SourceAdapter {
    return {
      id: adapter.id,
      version: adapter.version,
      official: adapter.official,
      resource_kinds: adapter.resource_kinds,
      inspect: (input, signal) => adapter.inspect(input, signal),
      discover: async (input, signal) => (await adapter.discover(input, signal)).map((candidate) =>
        SourceCandidateSchema.parse({ ...candidate, id: `src-${short(`${analysisVersionId}|${candidate.id}`)}` })),
    };
  }

  // ---------------------------------------------------------------- retrieval
  private makeRetriever(publishers: ReadonlySet<string>, extraLocators: readonly string[], approvedHosts: ReadonlySet<string> = new Set()): HttpResourceRetriever {
    const policies = [...publishers].map((publisher) => {
      const domains = this.o.publisherDomains.get(publisher) ?? [];
      const hosts = new Set<string>();
      for (const domain of domains) hosts.add(domain.toLowerCase());
      for (const locator of extraLocators) {
        try {
          const host = new URL(locator).hostname.toLowerCase();
          if (hostAllowed(host, domains) || approvedHosts.has(host)) hosts.add(host);
        } catch { /* ignore invalid locator */ }
      }
      return { publisher, allowedHostnames: [...hosts], allowedPorts: [443] };
    });
    return new HttpResourceRetriever({
      connection: this.o.connection,
      budgetGuard: new DenyAllBudgetGuard(),
      artifactLifecycle: this.o.artifactLifecycle,
      recorder: this.o.recorder,
      dnsResolver: new NodeDnsResolver(),
      transport: new NodeHttpsTransport(),
      clock: new SystemRetrievalClock(),
      nextId: randomUUID,
      publisherPolicies: policies as never,
      hardLimits: this.limits,
    });
  }

  private async reusableArtifact(locator: string, mediaTypes: readonly string[]): Promise<{ id: string; sha256: string; byteSize: number; mediaType: string } | null> {
    const rows = this.o.connection.prepare(`
      SELECT ra.artifact_id AS artifact_id FROM resource_attempts ra JOIN sources s ON s.id = ra.source_id
      WHERE s.locator = ? AND s.official = 1 AND ra.result = 'ok' AND ra.artifact_id IS NOT NULL
      ORDER BY ra.started_at DESC LIMIT 5
    `).all([locator]);
    for (const row of rows) {
      if (typeof row.artifact_id !== "string") continue;
      try {
        const verified = await this.o.artifactLifecycle.verifyActive(row.artifact_id);
        const base = verified.media_type.split(";", 1)[0]!.trim().toLowerCase();
        if (verified.byte_size > 0 && mediaTypes.includes(base)) {
          return { id: verified.id, sha256: verified.sha256, byteSize: verified.byte_size, mediaType: verified.media_type };
        }
      } catch {
        // Unusable artifact stays as history; a new attempt follows.
      }
    }
    return null;
  }

  private async fetchOne(
    state: RunState,
    ctx: OrchestrationContext,
    persisted: PersistedSourceCandidate,
    retriever: HttpResourceRetriever,
    signal: AbortSignal,
  ): Promise<RetrievedDoc | null> {
    const source = persisted.source;
    const known = state.byLocator.get(source.locator);
    const types = acceptedMediaTypes(source.locator, source.resource_kind);
    const makeDoc = (artifact: { id: string; sha256: string; byteSize: number; mediaType: string }, attemptId: string, reused: boolean): RetrievedDoc => ({
      source, adapterId: persisted.adapter_id, adapterVersion: persisted.adapter_version,
      artifactId: artifact.id, sha256: artifact.sha256, byteSize: artifact.byteSize, mediaType: artifact.mediaType, attemptId, reused,
    });
    const reuseAs = (artifact: { id: string; sha256: string; byteSize: number; mediaType: string }, tag: string): RetrievedDoc => {
      const attemptId = `att-reuse-${short(`${source.id}|${tag}`)}`;
      this.sources.recordAttempt({
        schema_version: source.schema_version, id: attemptId, source_id: source.id,
        operation_id: `${ctx.analysisVersionId}:reuse:${short(source.id)}`, started_at: this.now(), duration_ms: 0,
        result: "ok", request_header_profile: null, failure: null, artifact_id: artifact.id,
      } as never);
      return makeDoc(artifact, attemptId, true);
    };
    if (known !== undefined) {
      if (known === null) return null;
      return reuseAs({ id: known.artifactId, sha256: known.sha256, byteSize: known.byteSize, mediaType: known.mediaType }, "same-run");
    }
    const prior = await this.reusableArtifact(source.locator, types);
    if (prior !== null) {
      const doc = reuseAs(prior, "prior-run");
      state.byLocator.set(source.locator, doc);
      return doc;
    }
    const profile = transparentProfile(source.publisher);
    for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
      const key = short(`${source.id}|${attempt}|${randomUUID()}`);
      const result = await retriever.retrieve({
        source,
        adapterLocator: persisted.retrieval_locator,
        requestHeaderProfile: profile,
        publicOperation: { mode: "public_https", limits: this.limits, format: types[0]!, requestHeaderProfile: requestHeaderProfileReference(profile) },
        operationKind: "resource_retrieval",
        operationId: `${ctx.analysisVersionId}:retrieve:${short(source.id)}:${attempt}:${key}`,
        correlationId: ctx.correlationId,
        analysisVersionId: ctx.analysisVersionId,
        attemptId: `att-${key}`,
        artifactId: `art-${key}`,
        provenanceId: `prov-${key}`,
        artifactLinkId: `lnk-${key}`,
        acceptedMediaTypes: types,
      }, signal);
      if (result.ok && result.artifact.byte_size > 0) {
        const doc = makeDoc({ id: result.artifact.id, sha256: result.artifact.sha256, byteSize: result.artifact.byte_size, mediaType: result.mediaType }, result.attempt.id, false);
        state.byLocator.set(source.locator, doc);
        return doc;
      }
      state.failures.push({
        locator: source.locator, kind: source.resource_kind,
        category: result.ok ? "empty_document" : (result.attempt.failure?.category ?? result.attempt.result),
        httpStatus: result.ok ? null : result.httpStatus, attemptId: result.attempt.id,
      });
      const category = result.ok ? "invalid_content" : result.attempt.result;
      if (category === "blocked_security" || category === "size_exceeded" || category === "authorization_rejected") break;
    }
    state.byLocator.set(source.locator, null);
    return null;
  }

  private async retrieveAll(ctx: OrchestrationContext, signal: AbortSignal): Promise<StageOutcome> {
    const state = this.state(ctx);
    const scope = state.scope!;
    const model = scope.applicability.commercial_model!;
    const manufacturer = scope.applicability.manufacturer;
    const warnings: { code: string; message: string }[] = [];
    const publishers = new Set(state.candidates.map((candidate) => candidate.source.publisher));
    let retriever = this.makeRetriever(publishers, state.candidates.map((candidate) => candidate.source.locator));

    const run = async (batch: readonly PersistedSourceCandidate[]): Promise<void> => {
      const queue = [...batch];
      const worker = async (): Promise<void> => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          const doc = await this.fetchOne(state, ctx, next, retriever, signal);
          if (doc !== null) state.retrieved.set(doc.source.id, doc);
        }
      };
      await Promise.all([worker(), worker()]);
    };

    await run(state.candidates);
    await this.loadTexts(state);

    // Bounded multi-hop official discovery from the retrieved entry pages (policy-limited, no scripts executed).
    const policy = this.o.discoveryPolicy ?? DEFAULT_DISCOVERY_POLICY;
    const domains = [...new Set([...publishers].flatMap((publisher) => this.o.publisherDomains.get(publisher) ?? []))];
    // Official design repositories declared in the publisher registry; their owners are official GitHub owners.
    const declaredRepositories = this.o.registry.publishers
      .filter((entry) => publishers.has(entry.name))
      .flatMap((entry) => entry.repositories ?? []);
    const ownerHints = [...publishers].flatMap((publisher) => [publisher.replace(/[^A-Za-z0-9]/gu, ""), ...alnumTokens(publisher)])
      .concat(domains.map((domain) => domain.replace(/^www\./u, "").split(".")[0] ?? ""))
      .concat(declaredRepositories.map((locator) => new URL(locator).pathname.split("/").filter(Boolean)[0] ?? ""));
    const seeds: CrawlPage[] = [...state.retrieved.values()].map((doc) => this.crawlPage(doc));
    const crawl = await crawlOfficialDiscovery({
      manufacturer,
      model,
      variant: scope.applicability.physical_variant,
      publisherDomains: domains,
      ownerHints,
      seeds,
      identifiers: [scope.applicability.sku].filter((value): value is string => value !== null),
      officialRepositories: declaredRepositories,
      policy,
      initialRequests: state.candidates.length,
      initialBytes: [...state.retrieved.values()].reduce((sum, doc) => sum + doc.byteSize, 0),
    }, {
      now: () => Date.now(),
      zipStepMembers: (bytes) => {
        try {
          return extractStepEntries(bytes, { maxArchiveBytes: this.limits.response_bytes, maxTotalBytes: this.limits.converter_output_bytes, maxEntries: 2_000 }).map((entry) => entry.name);
        } catch {
          return [];
        }
      },
      zipEcadMembers: (bytes) => {
        try {
          return ecadMemberNames(listZipMembers(bytes, this.zipLimits()));
        } catch {
          return [];
        }
      },
      fetchPage: (request) => this.crawlFetch(ctx, state, request, publishers, policy, signal),
    }, signal);
    for (const asset of crawl.cad) state.licenses.set(asset.locator, asset.licenseLocator);
    state.cadOrder = crawl.cad.filter((asset) => asset.fetched && asset.usable).map((asset) => asset.locator);
    for (const host of crawl.approvedHosts.keys()) state.approvedHosts.add(host.toLowerCase());
    await this.loadTexts(state);
    if (crawl.stats.stoppedBy !== null) warnings.push({ code: "discovery_limit_reached", message: `Official discovery stopped at ${crawl.stats.stoppedBy} (policy ${policy.version}); absence of further documents is not proven.` });
    state.metrics.discovery_crawl = {
      policy: policy.version,
      ...crawl.stats,
      approved_asset_hosts: Object.fromEntries(crawl.approvedHosts),
      cad_candidates: crawl.cad.map((asset) => ({
        locator: asset.locator, kind: asset.kind, coverage: Number(asset.coverage.toFixed(2)), variant_conflict: asset.variantConflict,
        variant_matches: asset.variantMatches, fetched: asset.fetched, usable: asset.usable, step_members: asset.stepMembers,
        ecad_members: asset.ecadMembers, license_reference: asset.licenseLocator,
      })),
      trace: crawl.trace.slice(0, 120),
    };
    const failedDistinct = new Set(state.failures.map((failure) => failure.locator));
    for (const locator of failedDistinct) {
      if (!state.byLocator.get(locator)) warnings.push({ code: "source_retrieval_failed", message: locator });
    }
    state.metrics.retrieval = {
      sources_total: state.candidates.length,
      sources_ok: state.retrieved.size,
      locators_failed: [...failedDistinct].filter((locator) => !state.byLocator.get(locator)).length,
      failed_attempts: state.failures.length,
      reused_documents: [...state.retrieved.values()].filter((doc) => doc.reused).length,
    };
    return EMPTY_OUTCOME(`retrieval:${ctx.analysisVersionId}`, warnings, state.retrieved.size === 0);
  }

  private crawlPage(doc: RetrievedDoc): CrawlPage {
    return { locator: doc.source.locator, mediaType: doc.mediaType, byteSize: doc.byteSize, bytes: () => this.readBytes(doc.artifactId) };
  }

  /** Persists one linked official resource as a source, retrieves it with every retriever protection, and reports it to the crawl. */
  private async crawlFetch(
    ctx: OrchestrationContext,
    state: RunState,
    request: CrawlFetchRequest,
    publishers: ReadonlySet<string>,
    policy: DiscoveryPolicy,
    signal: AbortSignal,
  ): Promise<CrawlPage | null> {
    const parent = state.byLocator.get(request.parent);
    if (parent === undefined || parent === null) return null;
    const known = state.byLocator.get(request.locator);
    if (known !== undefined) return known === null ? null : this.crawlPage(known);
    const kind: ResourceKind = request.resourceKind;
    const persisted = this.persistLinked(ctx, parent, request.locator, kind, request.linkText, request.role, request.basis);
    if (persisted === null) return null;
    if (request.approveHost !== null) state.approvedHosts.add(request.approveHost.toLowerCase());
    state.candidates.push(persisted);
    const retriever = this.makeRetriever(publishers, state.candidates.map((candidate) => candidate.source.locator), state.approvedHosts);
    const timeout = AbortSignal.timeout(request.role === "asset" ? policy.assetTimeoutMs : policy.requestTimeoutMs);
    const doc = await this.fetchOne(state, ctx, persisted, retriever, AbortSignal.any([signal, timeout]));
    signal.throwIfAborted();
    if (doc === null) return null;
    state.retrieved.set(doc.source.id, doc);
    return this.crawlPage(doc);
  }

  private persistLinked(
    ctx: OrchestrationContext,
    parent: RetrievedDoc,
    locator: string,
    kind: ResourceKind,
    linkText: string,
    pointer: string,
    extraBasis: readonly string[] = [],
  ): PersistedSourceCandidate | null {
    try {
      const candidate = SourceCandidateSchema.parse({
        schema_version: parent.source.schema_version,
        id: `src-${short(`${ctx.analysisVersionId}|${locator}`)}`,
        publisher: parent.source.publisher,
        official: true,
        locator,
        resource_kind: kind,
        publication_date: null,
        applicability: parent.source.applicability,
        discovery_basis: [
          `linked from official page ${parent.source.locator} (${pointer})`,
          `link text: ${linkText.slice(0, 200) || "(none)"}`,
          ...extraBasis.map((entry) => entry.slice(0, 400)),
        ],
      }) as SourceCandidate;
      const source = this.sources.save(SourceRecordSchema.parse({
        schema_version: candidate.schema_version, id: candidate.id, analysis_version_id: ctx.analysisVersionId,
        publisher: candidate.publisher, official: true, locator: candidate.locator, resource_kind: candidate.resource_kind,
        publication_date: null, applicability: candidate.applicability, created_at: this.now(), accessed_at: null, retrieval_result: null,
      }));
      return {
        candidate, source, adapter_id: parent.adapterId, adapter_version: parent.adapterVersion,
        retrieval_locator: bindAdapterProducedResourceLocator({ candidate, source, adapterId: parent.adapterId, adapterVersion: parent.adapterVersion }),
      };
    } catch {
      return null;
    }
  }

  private async readBytes(artifactId: string): Promise<Uint8Array> {
    const row = this.o.connection.prepare("SELECT store_key FROM artifacts WHERE id = ?").get([artifactId]);
    if (row === undefined || typeof row.store_key !== "string") throw new Error(`Stored artifact ${artifactId} is missing`);
    return drain((await this.o.artifactStore.open(row.store_key)).bytes);
  }

  private async loadTexts(state: RunState): Promise<void> {
    for (const doc of state.retrieved.values()) {
      if (state.texts.has(doc.artifactId)) continue;
      const media = doc.mediaType.toLowerCase();
      try {
        if (media.includes("pdf")) {
          const parser = new PDFParse({ data: await this.readBytes(doc.artifactId) });
          try { state.texts.set(doc.artifactId, (await parser.getText()).text); } finally { await parser.destroy(); }
        } else if (media.includes("html")) {
          state.texts.set(doc.artifactId, stripHtml(await this.readBytes(doc.artifactId)));
        }
      } catch (error) {
        state.failures.push({
          locator: doc.source.locator, kind: doc.source.resource_kind,
          category: `text_extraction_failed:${error instanceof Error ? error.name : "error"}`, httpStatus: null, attemptId: doc.attemptId,
        });
      }
    }
  }

  // ---------------------------------------------------------------- evidence
  private async inspectStoredDocuments(ctx: OrchestrationContext, signal: AbortSignal): Promise<StageOutcome> {
    signal.throwIfAborted();
    const state = this.state(ctx);
    const withText = [...state.retrieved.values()].filter((doc) => state.texts.has(doc.artifactId)).length;
    return EMPTY_OUTCOME(`inspection:${ctx.analysisVersionId}`, [], withText === 0 && state.retrieved.size > 0);
  }

  private async normalizeEvidence(ctx: OrchestrationContext): Promise<StageOutcome> {
    const state = this.state(ctx);
    const scope = state.scope!;
    const model = scope.applicability.commercial_model!;
    const warnings: { code: string; message: string }[] = [];
    let normalized = 0;
    for (const doc of state.retrieved.values()) {
      const text = state.texts.get(doc.artifactId);
      if (text === undefined || !doc.source.official || !textMentionsModel(text, model)) continue;
      try {
        const findings = SourceFindingsSchema.parse({
          schema_version: doc.source.schema_version,
          source_id: doc.source.id,
          adapter: { id: doc.adapterId, version: doc.adapterVersion },
          artifact: { id: doc.artifactId, sha256: doc.sha256, byte_size: doc.byteSize, media_type: doc.mediaType },
          inspected_at: this.now(),
          result: "ok",
          verification: "not_performed",
          unverified_findings: [{
            id: `${doc.source.id}:model-mention`,
            entity_id: scope.board_entity_id,
            path: "identity.commercial_model",
            observed_value: model,
            source_unit: null,
            polarity: "supports",
            source_pointer: `Stored document text contains "${model}"`,
            applicability: doc.source.applicability,
          }],
          warnings: [],
        });
        this.o.findingNormalization.normalize(ctx.analysisVersionId, findings);
        normalized += 1;
      } catch (error) {
        warnings.push({ code: "evidence_normalization_failed", message: `${doc.source.id}: ${error instanceof Error ? error.message : "failed"}` });
      }
    }
    state.metrics.evidence_normalized_sources = normalized;
    return EMPTY_OUTCOME(`evidence:${ctx.analysisVersionId}`, warnings, normalized === 0);
  }

  // ---------------------------------------------------------------- CAD
  private cadDocs(state: RunState): RetrievedDoc[] {
    return [...state.retrieved.values()].filter((doc) => doc.source.resource_kind === "cad" && !doc.mediaType.toLowerCase().includes("html"));
  }

  private async cadAfterDiscovery(ctx: OrchestrationContext): Promise<CadDiscoveryStageOutcome> {
    const state = this.state(ctx);
    const found = this.cadDocs(state).length > 0;
    return {
      ...EMPTY_OUTCOME(`cad-discovery:${ctx.analysisVersionId}`, found ? [] : [{ code: "no_cad_found", message: "No official CAD resource was retrieved; absence is not proven." }], !found),
      next: found ? "retrieve" : "fallback",
      cadStatus: found ? "candidate_found" : "no_official_resource_found",
    };
  }

  private async cadAfterRetrieval(ctx: OrchestrationContext): Promise<CadRetrievalStageOutcome> {
    const state = this.state(ctx);
    const failed = (code: string, message: string): CadRetrievalStageOutcome => ({
      ...EMPTY_OUTCOME(`cad-retrieval:${ctx.analysisVersionId}`, [{ code, message }], true),
      next: "fallback",
      cadStatus: this.cadDocs(state).length === 0 ? "no_official_resource_found" : "retrieval_failed",
    });
    const rank = (doc: RetrievedDoc): number => {
      const index = state.cadOrder.indexOf(doc.source.locator);
      return index < 0 ? state.cadOrder.length : index;
    };
    const docs = this.cadDocs(state).sort((a, b) => rank(a) - rank(b));
    if (docs.length === 0) return failed("no_cad_found", "No retrievable CAD document");
    const model = state.scope!.applicability.commercial_model!;
    const manufacturer = state.scope!.applicability.manufacturer;
    const variant = state.scope!.applicability.physical_variant;
    const tokens = modelTokens(manufacturer, model);
    for (const doc of docs) {
      const bytes = await this.readBytes(doc.artifactId);
      let steps: { name: string; bytes: Uint8Array; sha256: string }[] = [];
      try {
        if (isZip(bytes)) {
          steps = [...extractStepEntries(bytes, { maxArchiveBytes: this.limits.response_bytes, maxTotalBytes: this.limits.converter_output_bytes, maxEntries: 2_000 })];
        } else if (/\.(?:step|stp)$/iu.test(new URL(doc.source.locator).pathname) || new TextDecoder().decode(bytes.slice(0, 32)).startsWith("ISO-10303-21")) {
          steps = [{ name: "board.step", bytes, sha256: sha256(bytes) }];
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "error";
        // An archive that only holds native ECAD is not a failure; the ECAD route evaluates it below.
        if (!/no STEP resource/u.test(message)) {
          state.failures.push({ locator: doc.source.locator, kind: "cad", category: `step_extraction_failed:${message}`, httpStatus: null, attemptId: doc.attemptId });
        }
        continue;
      }
      if (steps.length === 0) continue;
      // Among several STEP members: no variant conflict first, then model-name coverage, then variant matches.
      const identityText = [manufacturer, model, variant].filter((value): value is string => value !== null).join(" ");
      const scored = steps.map((step, index) => {
        const compat = variantCompatibility(variant, step.name);
        return { step, index, conflict: compat.conflict, matches: compat.matches, coverage: nameCoverage(tokens, step.name), accessory: isAccessoryName(step.name, identityText) };
      }).sort((a, b) => Number(a.conflict) - Number(b.conflict) || Number(a.accessory) - Number(b.accessory)
        || b.coverage - a.coverage || b.matches - a.matches || a.index - b.index);
      // An archive that only holds accessory models (cases, enclosures) does not provide the board geometry.
      if (scored[0]!.accessory) {
        state.failures.push({ locator: doc.source.locator, kind: "cad", category: "step_members_are_accessories", httpStatus: null, attemptId: doc.attemptId });
        continue;
      }
      const preferred = scored[0]!.step;
      const artifactId = `artifact-step-${preferred.sha256.slice(0, 16)}`;
      const stored = await this.o.artifactLifecycle.storeAndActivate({
        schemaVersion: "1.0", artifactId, mediaType: "model/step", createdAt: this.now(),
        bytes: await once(preferred.bytes),
        expectation: { maxBytes: this.limits.converter_output_bytes, expectedSha256: preferred.sha256 },
      } as never);
      const suffix = `${short(ctx.analysisVersionId)}-${preferred.sha256.slice(0, 12)}`;
      const provenanceId = `prov-step-${suffix}`;
      if (this.provenance.getById(provenanceId) === null) {
        this.provenance.save({
          schema_version: "1.0", id: provenanceId, analysis_version_id: ctx.analysisVersionId, kind: "conversion",
          source_ids: [doc.source.id], source_locators: [doc.source.locator], resource_attempt_ids: [doc.attemptId],
          artifact_ids: [...new Set([doc.artifactId, stored.artifact.id])], artifact_checksums: [...new Set([doc.sha256, stored.artifact.sha256])],
          transformations: [{
            id: `transform-step-${suffix}`, kind: isZip(bytes) ? "zip_member_selection" : "direct_step", tool_id: "btc-safe-zip-extractor", tool_version: "1.0",
            parameters: { entry: preferred.name, traversal_policy: "reject", crc: "required" }, input_checksums: [doc.sha256],
            output_checksum: stored.artifact.sha256, created_at: this.now(),
          }],
          adapters: [{ id: doc.adapterId, version: doc.adapterVersion }], created_at: this.now(),
        } as never);
      }
      const linkId = `lnk-step-${suffix}`;
      if (this.artifacts.getLinkById(linkId) === null) {
        this.artifacts.addLink({ schema_version: "1.0", id: linkId, artifact_id: stored.artifact.id, analysis_version_id: ctx.analysisVersionId, role: "cad_input", provenance_id: provenanceId });
      }
      state.step = { artifactId: stored.artifact.id, sha256: stored.artifact.sha256, attemptId: doc.attemptId, source: doc.source, adapterId: doc.adapterId, adapterVersion: doc.adapterVersion };
      state.metrics.cad_step = { artifact_id: stored.artifact.id, sha256: stored.artifact.sha256, bytes: stored.artifact.byte_size, source: doc.source.locator };
      return { ...EMPTY_OUTCOME(`cad-retrieval:${ctx.analysisVersionId}`), next: "convert", cadStatus: "retrieved" };
    }
    const ecad = await this.findEcadCandidates(state);
    if (ecad.length > 0) {
      state.metrics.ecad_candidates = ecad.map((candidate) => ({
        locator: candidate.doc.source.locator, formats: candidate.plans.map((plan) => plan.format),
        license_reference: state.licenses.get(candidate.doc.source.locator) ?? null,
      }));
      return {
        ...EMPTY_OUTCOME(`cad-retrieval:${ctx.analysisVersionId}`, [{ code: "no_step_native_ecad_found", message: "No STEP entry exists; native ECAD designs were retrieved and the ECAD route is evaluated." }], true),
        next: "fallback",
        cadStatus: "retrieved",
      };
    }
    return failed("no_step_in_cad_resource", "Retrieved CAD resources contained no STEP or native ECAD entry");
  }

  private zipLimits(): ZipLimits {
    return { maxArchiveBytes: this.limits.response_bytes, maxTotalBytes: this.limits.converter_output_bytes, maxEntries: 2_000 };
  }

  /** Native ECAD designs among the retrieved CAD resources, in format priority. Altium is recognised but cannot be read. */
  private async findEcadCandidates(state: RunState): Promise<EcadCandidate[]> {
    const found: EcadCandidate[] = [];
    for (const doc of this.cadDocs(state)) {
      const bytes = await this.readBytes(doc.artifactId);
      try {
        if (isZip(bytes)) {
          const plans = selectEcadDesigns(ecadMemberNames(listZipMembers(bytes, this.zipLimits())).map((name) => ({ name })));
          if (plans.length > 0) found.push({ doc, plans, zip: true, fileName: null });
          continue;
        }
        const fileName = decodeURIComponent(new URL(doc.source.locator).pathname).split("/").pop() ?? "";
        if (ECAD_DESIGN_FILE_PATTERN.test(fileName)) {
          const plans = selectEcadDesigns([{ name: fileName, head: bytes.slice(0, 4096) }]);
          if (plans.length > 0) found.push({ doc, plans, zip: false, fileName });
        }
      } catch (error) {
        state.failures.push({ locator: doc.source.locator, kind: "cad", category: `ecad_listing_failed:${error instanceof Error ? error.message : "error"}`, httpStatus: null, attemptId: doc.attemptId });
      }
    }
    const rank = (candidate: EcadCandidate): number => Math.min(...candidate.plans.map((plan) => ["kicad", "eagle", "gerber", "altium"].indexOf(plan.format)));
    // Within a format, the discovery ranking decides (most specific file name first, accessories last).
    const order = (candidate: EcadCandidate): number => {
      const index = state.cadOrder.indexOf(candidate.doc.source.locator);
      return index < 0 ? state.cadOrder.length : index;
    };
    state.ecadCandidates = found.sort((a, b) => rank(a) - rank(b) || order(a) - order(b));
    return state.ecadCandidates;
  }

  private async convertCad(ctx: OrchestrationContext, signal: AbortSignal): Promise<CadConversionStageOutcome> {
    const state = this.state(ctx);
    const step = state.step;
    const fail = (code: string, message: string): CadConversionStageOutcome => {
      // The original converter code and message stay visible through the fallback and the final diagnosis.
      state.metrics.cad_conversion_failure = {
        code, message: message.slice(0, 500),
        input_artifact_id: state.step?.artifactId ?? null, source: state.step?.source.locator ?? null,
      };
      return {
        ...EMPTY_OUTCOME(`cad-conversion:${ctx.analysisVersionId}`, [{ code, message }], true),
        next: "fallback",
        cadStatus: "conversion_failed",
      };
    };
    if (step === null) return fail("no_step_input", "No STEP input is available");
    const { id: converterId, version: converterVersion } = this.o.converterIdentity;

    // Reuse an identical successful conversion (same STEP checksum, same converter version).
    const prior = this.o.connection.prepare(
      "SELECT metadata_json FROM operational_records WHERE kind = 'cad_conversion' AND result = 'succeeded' ORDER BY rowid DESC",
    ).all();
    for (const row of prior) {
      if (typeof row.metadata_json !== "string") continue;
      let meta: { input_artifact_id?: unknown; output_artifact_id?: unknown; converter_id?: unknown; converter_version?: unknown };
      try { meta = JSON.parse(row.metadata_json); } catch { continue; }
      if (meta.input_artifact_id !== step.artifactId || meta.converter_id !== converterId || meta.converter_version !== converterVersion || typeof meta.output_artifact_id !== "string") continue;
      try {
        const verified = await this.o.artifactLifecycle.verifyActive(meta.output_artifact_id);
        const provenanceId = `prov-glb-reuse-${short(`${ctx.analysisVersionId}|${verified.id}`)}`;
        if (this.provenance.getById(provenanceId) === null) {
          this.provenance.save({
            schema_version: "1.0", id: provenanceId, analysis_version_id: ctx.analysisVersionId, kind: "conversion",
            source_ids: [step.source.id], source_locators: [step.source.locator], resource_attempt_ids: [step.attemptId],
            artifact_ids: [step.artifactId, verified.id], artifact_checksums: [step.sha256, verified.sha256],
            transformations: [{
              id: `transform-glb-reuse-${short(provenanceId)}`, kind: "checksum_verified_reuse", tool_id: converterId, tool_version: converterVersion,
              parameters: { reused_artifact_id: verified.id }, input_checksums: [step.sha256], output_checksum: verified.sha256, created_at: this.now(),
            }],
            adapters: [{ id: step.adapterId, version: step.adapterVersion }], created_at: this.now(),
          } as never);
        }
        const linkId = `lnk-glb-${short(`${ctx.analysisVersionId}|${verified.id}`)}`;
        if (this.artifacts.getLinkById(linkId) === null) {
          this.artifacts.addLink({ schema_version: "1.0", id: linkId, artifact_id: verified.id, analysis_version_id: ctx.analysisVersionId, role: "geometry_output", provenance_id: provenanceId });
        }
        state.glb = { artifactId: verified.id, provenanceId, bytes: verified.byte_size, reused: true };
        state.route = "official_step";
        state.metrics.cad_glb = { artifact_id: verified.id, bytes: verified.byte_size, reused: true };
        return { ...EMPTY_OUTCOME(`cad-conversion:${ctx.analysisVersionId}`), next: "validate", cadStatus: "retrieved" };
      } catch {
        // Not reusable; convert again with a new attempt id below.
      }
    }
    if (!this.o.converterIdentity.canConvert) return fail("converter_unavailable", "The local Python OCP converter is not available");
    const suffix = `${short(ctx.analysisVersionId)}-${step.sha256.slice(0, 8)}-${short(randomUUID()).slice(0, 6)}`;
    const ids = { outputArtifactId: `art-glb-${suffix}`, provenanceId: `prov-glb-${suffix}`, artifactLinkId: `lnk-glb-${suffix}` };
    const started = Date.now();
    const conversion = await this.o.cadConverter.convert({
      schemaVersion: "1.0", analysisVersionId: ctx.analysisVersionId, operationId: `${ctx.analysisVersionId}-convert-${suffix}`,
      correlationId: ctx.correlationId, input: { artifactId: step.artifactId, sha256: step.sha256, format: "step" },
      parameters: { version: "2.0", values: {} }, limits: this.limits, authorization: null,
      provenance: { sourceIds: [step.source.id], resourceAttemptIds: [step.attemptId] }, ...ids,
    }, signal);
    if (!conversion.ok) return fail(conversion.code, conversion.message);
    state.glb = { artifactId: conversion.artifact.id, provenanceId: ids.provenanceId, bytes: conversion.artifact.byte_size, reused: false };
    state.route = "official_step";
    state.metrics.cad_glb = { artifact_id: conversion.artifact.id, bytes: conversion.artifact.byte_size, reused: false, conversion_ms: Date.now() - started };
    return { ...EMPTY_OUTCOME(`cad-conversion:${ctx.analysisVersionId}`), next: "validate", cadStatus: "retrieved" };
  }

  // ---------------------------------------------------------------- fallback geometry routes

  /**
   * Routes after official GLB/STEP: native ECAD, documented-outline partial substrate, photo-registered flat plane.
   * The route is chosen by `selectGeometryRoute`; when none yields geometry the run ends as `no_geometry_available`.
   */
  private async buildFallbackGeometry(ctx: OrchestrationContext, signal: AbortSignal): Promise<StageOutcome> {
    const state = this.state(ctx);
    const reference = `fallback:${ctx.analysisVersionId}`;
    if (state.glb !== null) return EMPTY_OUTCOME(reference);
    const warnings: { code: string; message: string }[] = [];
    if (state.ecadCandidates.length === 0) await this.findEcadCandidates(state);
    const plans = state.ecadCandidates.flatMap((candidate) => candidate.plans);
    const substrate = this.documentedSubstrate(ctx, state);
    const decision = selectGeometryRoute({
      officialGlb: false,
      officialStep: false,
      ecadPlans: plans,
      ecadRuntime: this.o.ecadBuilder !== undefined,
      documentedSubstrate: substrate === null ? null : substrate.dims,
      photo: null,
    });
    // A retrieved STEP that failed to convert is reported with its converter failure, not as "not retrieved".
    const conversionFailure = state.metrics.cad_conversion_failure as { code?: unknown; message?: unknown } | undefined;
    state.routeSkips = decision.skipped.map((item) => item.route === "official_step" && state.step !== null
      ? { route: item.route, reason: `official_step_conversion_failed:${String(conversionFailure?.code ?? "unknown")}: ${String(conversionFailure?.message ?? "").slice(0, 300)}` }
      : item);
    if (this.o.ecadBuilder === undefined && plans.length > 0) {
      warnings.push({ code: "ecad_runtime_unavailable", message: this.o.ecadUnavailableReason ?? "The Python ECAD runtime is not available." });
    }
    let route = decision.route;
    if (route === "native_ecad" && !(await this.buildEcadRoute(ctx, state, signal, warnings))) {
      state.routeSkips.push({ route: "native_ecad", reason: "ecad_build_failed" });
      route = substrate === null ? null : "documented_partial_substrate";
    }
    if (route === "documented_partial_substrate" && state.glb === null && substrate !== null && !(await this.buildPartialRoute(ctx, state, substrate))) {
      state.routeSkips.push({ route: "documented_partial_substrate", reason: "partial_geometry_not_buildable" });
    }
    state.metrics.geometry_route = { selected: state.route, skipped: state.routeSkips };
    if (state.glb === null) {
      warnings.push({
        code: "no_geometry_available",
        message: `No route produced geometry (${state.routeSkips.map((item) => `${item.route}: ${item.reason}`).join("; ")}). Nothing was invented or published.`,
      });
    }
    return EMPTY_OUTCOME(reference, warnings, state.glb === null);
  }

  /** Board outline dimensions that active evidence documents for the board entity (millimetres, with a source). */
  private documentedSubstrate(ctx: OrchestrationContext, state: RunState): DocumentedSubstrate | null {
    const service = this.o.evidenceResolution;
    const scope = state.scope;
    if (service === undefined || scope === null) return null;
    const board = scope.board_entity_id;
    try {
      const paths = ["dimensions.width", "dimensions.length", "dimensions.thickness"] as const;
      const resolution = service.resolve(ctx.analysisVersionId, paths.map((path) => ({ entityId: board, path, applicability: scope.applicability })));
      const attribute = (path: (typeof paths)[number]) => resolution.geometryEligibleAttributes.find((item) =>
        item.entity_id === board && item.path === path && typeof item.value === "number" && item.unit === "mm" && item.value > 0);
      const width = attribute("dimensions.width");
      const length = attribute("dimensions.length");
      if (width === undefined || length === undefined) return null;
      const thickness = attribute("dimensions.thickness");
      const evidenceIds = new Set([width, length, ...(thickness === undefined ? [] : [thickness])].flatMap((item) => item.evidence_ids));
      const sourceIds = [...new Set(resolution.claims.flatMap((claim) => claim.evidenceRecords)
        .filter((record) => evidenceIds.has(record.id) && record.source_id !== null).map((record) => record.source_id as string))];
      if (sourceIds.length === 0) return null;
      return {
        dims: { widthMm: width.value as number, lengthMm: length.value as number, thicknessMm: thickness === undefined ? null : (thickness.value as number) },
        resolution,
        sourceIds,
      };
    } catch {
      return null;
    }
  }

  /** Stores a generated GLB with a conversion provenance record and a geometry-output link. */
  private async storeGeneratedGlb(ctx: OrchestrationContext, input: {
    readonly bytes: Uint8Array;
    readonly sha256: string;
    readonly idPrefix: string;
    readonly tool: { readonly id: string; readonly version: string; readonly kind: string };
    readonly parameters: Record<string, unknown>;
    readonly sourceIds: readonly string[];
    readonly sourceLocators: readonly string[];
    readonly attemptIds: readonly string[];
    readonly inputArtifactIds: readonly string[];
    readonly inputChecksums: readonly string[];
    readonly adapters: ReadonlyArray<{ readonly id: string; readonly version: string }>;
  }): Promise<{ artifactId: string; provenanceId: string; bytes: number }> {
    const stored = await this.o.artifactLifecycle.storeAndActivate({
      schemaVersion: "1.0", artifactId: `artifact-${input.idPrefix}-${input.sha256.slice(0, 16)}`, mediaType: "model/gltf-binary", createdAt: this.now(),
      bytes: await once(input.bytes),
      expectation: { maxBytes: this.limits.converter_output_bytes, expectedSha256: input.sha256 },
    } as never);
    const suffix = `${short(ctx.analysisVersionId)}-${input.sha256.slice(0, 12)}`;
    const provenanceId = `prov-${input.idPrefix}-${suffix}`;
    if (this.provenance.getById(provenanceId) === null) {
      this.provenance.save({
        schema_version: "1.0", id: provenanceId, analysis_version_id: ctx.analysisVersionId, kind: "conversion",
        source_ids: [...input.sourceIds], source_locators: [...input.sourceLocators], resource_attempt_ids: [...input.attemptIds],
        artifact_ids: [...new Set([...input.inputArtifactIds, stored.artifact.id])],
        artifact_checksums: [...new Set([...input.inputChecksums, stored.artifact.sha256])],
        transformations: [{
          id: `transform-${input.idPrefix}-${suffix}`, kind: input.tool.kind, tool_id: input.tool.id, tool_version: input.tool.version,
          parameters: input.parameters, input_checksums: [...input.inputChecksums], output_checksum: stored.artifact.sha256, created_at: this.now(),
        }],
        adapters: [...input.adapters], created_at: this.now(),
      } as never);
    }
    const linkId = `lnk-${input.idPrefix}-${suffix}`;
    if (this.artifacts.getLinkById(linkId) === null) {
      this.artifacts.addLink({ schema_version: "1.0", id: linkId, artifact_id: stored.artifact.id, analysis_version_id: ctx.analysisVersionId, role: "geometry_output", provenance_id: provenanceId });
    }
    return { artifactId: stored.artifact.id, provenanceId, bytes: stored.artifact.byte_size };
  }

  /**
   * Members a design needs: the plan members plus, for single-file designs, the 3D models (STEP/WRL) delivered in
   * the same archive folder, so archive-local `${KIPRJMOD}` model references resolve in the native KiCad export.
   */
  private designMemberSet(archive: Uint8Array, plan: EcadDesignPlan): Set<string> {
    const wanted = new Set(plan.members);
    if (plan.format === "gerber" || plan.mainFile === null) return wanted;
    const folder = plan.mainFile.includes("/") ? plan.mainFile.slice(0, plan.mainFile.lastIndexOf("/") + 1) : "";
    try {
      const models = listZipMembers(archive, this.zipLimits()).filter((name) => name.startsWith(folder) && /\.(?:step|stp|wrl)$/iu.test(name));
      for (const name of models.slice(0, 400)) wanted.add(name);
    } catch { /* plan members only */ }
    return wanted;
  }

  private ecadEntityId(ctx: OrchestrationContext, designator: string): string {
    return `entity-${short(`${ctx.analysisVersionId}|ecad|${designator}`)}`;
  }

  /** Native ECAD route: KiCad, EAGLE XML or Gerber/Excellon from retrieved official files. Tries each candidate until one builds. */
  private async buildEcadRoute(
    ctx: OrchestrationContext,
    state: RunState,
    signal: AbortSignal,
    warnings: { code: string; message: string }[],
    options: { readonly skipNative?: boolean } = {},
  ): Promise<boolean> {
    const builder = this.o.ecadBuilder;
    if (builder === undefined) return false;
    for (const candidate of state.ecadCandidates) {
      const archive = await this.readBytes(candidate.doc.artifactId);
      for (const plan of candidate.plans) {
        let files: Array<{ name: string; bytes: Uint8Array }>;
        try {
          files = candidate.zip
            ? extractZipMembers(archive, this.zipLimits(), this.designMemberSet(archive, plan)).map((member) => ({ name: member.name, bytes: member.bytes }))
            : [{ name: candidate.fileName!, bytes: archive }];
        } catch (error) {
          warnings.push({ code: "ecad_member_extraction_failed", message: error instanceof Error ? error.message : "ECAD archive could not be read" });
          continue;
        }
        const built = await builder.build({ format: plan.format, files, mainFile: plan.mainFile, documents: await this.officialPdfs(state) }, signal, options);
        if (!built.ok) {
          warnings.push({ code: `ecad_${built.code}`, message: `${plan.format}: ${built.message}` });
          if (built.code === "missing_dependency") return false;
          continue;
        }
        const license = state.licenses.get(candidate.doc.source.locator) ?? null;
        const stored = await this.storeGeneratedGlb(ctx, {
          bytes: built.glb, sha256: built.glbSha256, idPrefix: "ecad",
          tool: { id: built.model.reader.id, version: built.model.reader.version, kind: "native_ecad_reader" },
          parameters: {
            format: built.model.format, members: built.model.inputs, python_packages: built.runtime.packages,
            vendor: built.runtime.vendor, steps: built.receipt.steps,
            thickness_source: built.model.board.thickness_source,
            display_thickness: { mm: built.model.board.display_thickness_mm, basis: built.model.board.display_thickness_basis },
            geometry: built.model.geometry, notes: built.notes,
            license_reference: license ?? "not_recorded_by_discovery", redistributed: false,
          },
          sourceIds: [candidate.doc.source.id], sourceLocators: [candidate.doc.source.locator], attemptIds: [candidate.doc.attemptId],
          inputArtifactIds: [candidate.doc.artifactId], inputChecksums: [candidate.doc.sha256],
          adapters: [{ id: candidate.doc.adapterId, version: candidate.doc.adapterVersion }],
        });
        state.glb = { ...stored, reused: false };
        state.route = "native_ecad";
        state.ecad = {
          model: built.model, doc: candidate.doc, plan, glbSha256: built.glbSha256, mapped: [],
          components: mappableComponents(built.model).map((component) => ({ component, entityId: this.ecadEntityId(ctx, component.designator) })),
        };
        state.metrics.ecad = {
          format: built.model.format, reader: built.model.reader, source: candidate.doc.source.locator, license_reference: license,
          board: built.model.board, counts: built.model.counts, components_with_markers: state.ecad.components.length,
          geometry: built.model.geometry, notes: built.notes.slice(0, 20),
          warnings: built.model.warnings.slice(0, 20), unsupported: built.model.unsupported.slice(0, 20), glb_sha256: built.glbSha256,
        };
        return true;
      }
    }
    return false;
  }

  /** Flat outline from documented board dimensions (PartialGeometryBuilder). No thickness volume and no component is added. */
  private async buildPartialRoute(
    ctx: OrchestrationContext,
    state: RunState,
    substrate: DocumentedSubstrate,
  ): Promise<boolean> {
    const builder = this.o.partialGeometryBuilder ?? new PartialGeometryBuilder();
    let built;
    try {
      built = builder.build({
        geometryRecordId: `geometry-${ctx.analysisVersionId}`, analysisVersionId: ctx.analysisVersionId, version: 1,
        cadStatus: state.step === null ? "no_official_resource_found" : "conversion_failed",
        entities: [{ entityId: state.scope!.board_entity_id, entityKind: "board", face: "front", representation: "flat" }],
        evidence: substrate.resolution,
      });
    } catch {
      return false;
    }
    if (built.glbCandidate === null) return false;
    const bytes = built.glbCandidate.bytes;
    const sources = substrate.sourceIds.map((id) => state.candidates.find((candidate) => candidate.source.id === id)?.source ?? [...state.retrieved.values()].find((doc) => doc.source.id === id)?.source)
      .filter((source): source is SourceRecord => source !== undefined);
    if (sources.length === 0) return false;
    const attempts = [...state.retrieved.values()].filter((doc) => substrate.sourceIds.includes(doc.source.id));
    const stored = await this.storeGeneratedGlb(ctx, {
      bytes, sha256: sha256(bytes), idPrefix: "partial",
      tool: { id: "btc-partial-geometry-builder", version: PARTIAL_GEOMETRY_RULE_VERSION, kind: "documented_partial_substrate" },
      parameters: { representation: "flat", dimensions_mm: substrate.dims, thickness_extruded: false },
      sourceIds: sources.map((source) => source.id), sourceLocators: sources.map((source) => source.locator),
      attemptIds: attempts.map((doc) => doc.attemptId), inputArtifactIds: attempts.map((doc) => doc.artifactId),
      inputChecksums: attempts.map((doc) => doc.sha256),
      adapters: attempts.map((doc) => ({ id: doc.adapterId, version: doc.adapterVersion })),
    });
    state.glb = { ...stored, reused: false };
    state.partial = built.manifest;
    state.route = "documented_partial_substrate";
    state.metrics.partial_geometry = { dimensions_mm: substrate.dims, coverage: built.geometryRecord.coverage_state };
    return true;
  }

  private async validateGeometry(ctx: OrchestrationContext, allowEcadAlternative = true): Promise<StageOutcome> {
    const state = this.state(ctx);
    if (state.glb === null) return EMPTY_OUTCOME(`geometry:${ctx.analysisVersionId}`, [], true);
    const bytes = await this.readBytes(state.glb.artifactId);
    let roots: { faces: Partial<Record<"front" | "rear", string>>; accessories: [] } = { faces: {}, accessories: [] };
    let mappings: Array<{ componentId: string; nodeName: string; face: "front" | "rear" }> = [];
    let manifestId = "generic-official-evidence-node-match-v1";
    if (state.ecad !== null) {
      roots = { faces: { front: "ecad:face:front", rear: "ecad:face:rear" }, accessories: [] };
      mappings = state.ecad.components.map((item) => ({ componentId: item.entityId, nodeName: item.component.node_name!, face: item.component.face }));
      manifestId = "ecad-footprint-markers-v1";
    } else if (state.partial !== null) {
      roots = { faces: state.partial.face_roots.front === null ? {} : { front: state.partial.face_roots.front }, accessories: [] };
      manifestId = `${state.partial.rule_version}:manifest`;
    }
    const validation = await this.o.glbValidator.validate({
      validationId: `validation-glb-${short(ctx.analysisVersionId)}-${sha256(bytes).slice(0, 16)}`,
      artifactId: state.glb.artifactId,
      roots,
      mappings,
      dimensions: null,
      provenance: { conversionProvenanceId: state.glb.provenanceId, mappingManifestId: manifestId, evidenceIds: [] },
    });
    if (!validation.ok) {
      const codes = validation.diagnostics.map((item) => item.code);
      // A rejected native KiCad export does not discard the board: rebuild it once with the ITC reader route.
      const nativeExport = state.ecad !== null && state.ecad.model.reader.version.includes("+kicad-");
      if (allowEcadAlternative && nativeExport) {
        state.metrics.native_export_validation = { ok: false, diagnostics: codes.slice(0, 20) };
        state.glb = null;
        state.ecad = null;
        state.route = null;
        const warnings: { code: string; message: string }[] = [];
        if (await this.buildEcadRoute(ctx, state, AbortSignal.timeout(900_000), warnings, { skipNative: true })) {
          return this.validateGeometry(ctx, false);
        }
        state.metrics.ecad_alternative = warnings.slice(0, 10);
      }
      state.glb = null;
      state.ecad = null;
      state.partial = null;
      state.route = null;
      return EMPTY_OUTCOME(`geometry:${ctx.analysisVersionId}`, [{ code: "glb_validation_failed", message: validation.diagnostics.map((item) => item.code).join(",") }], true);
    }
    state.validation = validation;
    state.glbBytes = bytes;
    state.metrics.glb_validation = { ok: true, nodes: validation.metadata.counts.nodes, triangles: validation.metadata.counts.triangles };
    return EMPTY_OUTCOME(`geometry:${ctx.analysisVersionId}`);
  }

  // ---------------------------------------------------------------- mappings, cards, viewer
  private mapComponents(ctx: OrchestrationContext, state: RunState): MappedComponent[] {
    if (state.glbBytes === null) return [];
    const scope = state.scope!;
    const names = glbNodeNames(state.glbBytes);
    const docs = [...state.retrieved.values()]
      .filter((doc) => doc.source.official && doc.source.resource_kind !== "cad" && state.texts.has(doc.artifactId))
      .sort((a, b) => Number(b.mediaType.includes("pdf")) - Number(a.mediaType.includes("pdf")));
    if (docs.length === 0) return [];
    const termsOf = (name: string): string[] =>
      name.split(/[^A-Za-z0-9]+/u).filter((part) => part.length >= 3 && /[A-Za-z]/u.test(part) && /\d/u.test(part) && !STRUCTURAL_WORDS.has(part.toUpperCase()));
    const termToNodes = new Map<string, Set<string>>();
    for (const name of names) {
      for (const term of termsOf(name)) {
        const key = term.toLowerCase();
        termToNodes.set(key, (termToNodes.get(key) ?? new Set()).add(name));
      }
    }
    const result: MappedComponent[] = [];
    const board = scope.board_entity_id;
    for (const [key, nodes] of termToNodes) {
      if (nodes.size !== 1 || result.length >= MAX_MAPPINGS) continue;
      const nodeName = [...nodes][0]!;
      const doc = docs.find((candidate) => tokenSet(state.texts.get(candidate.artifactId)!).has(key));
      if (doc === undefined) continue;
      const term = termsOf(nodeName).find((candidate) => candidate.toLowerCase() === key)!;
      const entityId = `entity-${short(`${ctx.analysisVersionId}|${key}`)}`;
      const attributeId = `attribute-${short(`${ctx.analysisVersionId}|${key}`)}-official`;
      const evidenceId = `evidence-${short(`${ctx.analysisVersionId}|${key}`)}-official`;
      this.o.connection.transaction("immediate", (transaction) => {
        transaction.prepare("INSERT OR IGNORE INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label) VALUES (?, ?, 'component', ?, ?, ?)")
          .run([entityId, ctx.analysisVersionId, board, `component:${key}`, term]);
        transaction.prepare("INSERT OR IGNORE INTO technical_attributes(id, analysis_version_id, entity_id, path, value_json, value_type, unit, state, quality, applicability_json, derivation_json) VALUES (?, ?, ?, 'component.name', ?, 'string', NULL, 'officially_verified', 'direct_scoped', ?, NULL)")
          .run([attributeId, ctx.analysisVersionId, entityId, JSON.stringify(term), JSON.stringify(scope.applicability)]);
        transaction.prepare("INSERT OR IGNORE INTO evidence_records(id, attribute_id, source_id, artifact_id, polarity, source_pointer, applicability_json, observed_value_json) VALUES (?, ?, ?, NULL, 'supports', ?, ?, ?)")
          .run([evidenceId, attributeId, doc.source.id, `Official document text names "${term}"; CAD node "${nodeName}"`, JSON.stringify(scope.applicability), JSON.stringify(term)]);
      });
      result.push({ entityId, term, nodeName, doc, attributeId, evidenceId });
    }
    return result;
  }

  private card(component: MappedComponent, locale: "es" | "en", scope: ApplicabilityScope): EducationalCardProjection {
    const claimId = `claim-${component.entityId}-${locale}`;
    const text = locale === "es"
      ? `${component.term} figura en la documentación oficial de ${component.doc.source.publisher} y existe un nodo con ese nombre exacto en el modelo CAD.`
      : `${component.term} is named in ${component.doc.source.publisher}'s official documentation and a CAD node with that exact name exists.`;
    return {
      schema_version: "1.0",
      card: {
        schema_version: "1.0", id: `card-${component.entityId}-${locale}`, component_id: component.entityId, locale, title: component.term, summary: text,
        claim_ids: [claimId], unknown_attribute_ids: [], contradiction_ids: [], source_ids: [component.doc.source.id],
      },
      sections: {
        officially_verified: [{
          id: claimId, attribute_id: component.attributeId, evidence_state: "officially_verified", text, applicability: scope,
          evidence_ids: [component.evidenceId], source_ids: [component.doc.source.id],
          evidence_links: [{ evidence_id: component.evidenceId, source_id: component.doc.source.id, artifact_id: null, source_pointer: `Official document text names "${component.term}"`, applicability: scope }],
        }],
        nonofficially_supported: [], inferred: [], contradictions: [], unknowns: [],
      },
      source_links: [{ source_id: component.doc.source.id, label: `${component.doc.source.publisher} (${component.doc.source.resource_kind})`, locator: component.doc.source.locator, applicability: scope }],
    } as EducationalCardProjection;
  }

  private entryIdFor(scope: ApplicabilityScope): string {
    const parts = [scope.manufacturer, scope.commercial_model, scope.physical_variant, scope.sku, scope.pcb_revision].filter((part): part is string => part !== null);
    return `entry-${slug(parts.join(" "))}`;
  }

  /** Documented facts from the ECAD design become claims, then cards through EducationalCardService. */
  private mapEcadComponents(ctx: OrchestrationContext, state: RunState, ecad: EcadRouteState, withBoardFacts: boolean): void {
    const resolutionService = this.o.evidenceResolution;
    const cardService = this.o.educationalCards;
    const metricKey = withBoardFacts ? "ecad_cards" : "ecad_enrichment_cards";
    ecad.mapped = [];
    if (resolutionService === undefined || cardService === undefined) {
      state.metrics[metricKey] = "unavailable: evidence resolution or card service is not configured";
      return;
    }
    const scope = state.scope!;
    const source = ecad.doc.source;
    const applicability = source.applicability;
    this.o.connection.transaction("immediate", (transaction) => {
      for (const { component, entityId } of ecad.components) {
        transaction.prepare("INSERT OR IGNORE INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label) VALUES (?, ?, 'component', ?, ?, ?)")
          .run([entityId, ctx.analysisVersionId, scope.board_entity_id, `component:ecad:${component.designator.toLowerCase()}`, component.designator]);
      }
    });
    const finding = (entityId: string, fact: { path: StoredSourceFinding["path"]; value: StoredSourceFinding["value"]; pointer: string }): StoredSourceFinding => ({
      kind: "documented_finding", analysisVersionId: ctx.analysisVersionId, sourceId: source.id, entityId, path: fact.path, value: fact.value,
      applicability, sourcePointer: fact.pointer, artifactId: ecad.doc.artifactId,
    });
    const findings = [
      ...(withBoardFacts ? boardFacts(ecad.model) : []).map((fact) => finding(scope.board_entity_id, fact)),
      ...ecad.components.flatMap(({ component, entityId }) => componentFacts(component).map((fact) => finding(entityId, fact))),
    ];
    const targets = [...new Map(findings.map((item) => [`${item.entityId}\u0000${item.path}`, { entityId: item.entityId, path: item.path, applicability }])).values()];
    let resolution: PersistedEvidenceResolution;
    try {
      resolution = resolutionService.appendFindingsAndResolve(ctx.analysisVersionId, findings, targets);
    } catch (error) {
      state.metrics[metricKey] = `evidence_resolution_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300);
      return;
    }
    for (const { component, entityId } of ecad.components) {
      const cards: Partial<Record<"es" | "en", EducationalCardProjection>> = {};
      try {
        for (const locale of ["es", "en"] as const) {
          cards[locale] = cardService.compileAndSave({
            analysisVersionId: ctx.analysisVersionId, schemaVersion: "1.0", cardId: `card-${entityId}-${locale}`, componentId: entityId,
            componentName: componentDisplayName(component), locale, resolution, coverageIsPartial: true,
          });
        }
      } catch {
        continue;
      }
      const evidenceIds = [...new Set(cards.es!.sections.officially_verified.flatMap((claim) => claim.evidence_ids))];
      if (evidenceIds.length === 0) continue;
      ecad.mapped.push({ component, entityId, evidenceIds, cards });
    }
    state.metrics[metricKey] = { components_with_markers: ecad.components.length, cards_built: ecad.mapped.length, board_facts: withBoardFacts ? boardFacts(ecad.model).length : 0 };
  }

  /**
   * The official STEP stays the base model. A native ECAD design found next to it may only add component bindings, and
   * only when the Inside the Circuit registration of the design onto that GLB reports `verified`. Any other outcome
   * (no ECAD, unreadable ECAD, ambiguous registration) leaves the STEP result exactly as it was. Bindings are limited to
   * top-side components because the STEP GLB declares a single front root.
   */
  private async enrichStepWithEcad(ctx: OrchestrationContext, state: RunState): Promise<void> {
    const builder = this.o.ecadBuilder;
    if (builder === undefined || state.route !== "official_step" || state.glbBytes === null || state.scope === null) return;
    const attempts: Array<Record<string, unknown>> = [];
    try {
      if (state.ecadCandidates.length === 0) await this.findEcadCandidates(state);
      const glbBytes = state.glbBytes;
      const nodeNames = glbNodeNameList(glbBytes);
      const usedNodes = new Set(state.mappings.map((item) => item.nodeName));
      const signal = AbortSignal.timeout(300_000);
      for (const candidate of state.ecadCandidates.slice(0, 2)) {
        const archive = await this.readBytes(candidate.doc.artifactId);
        for (const plan of candidate.plans.slice(0, 2)) {
          const attempt: Record<string, unknown> = { source: candidate.doc.source.locator, format: plan.format };
          attempts.push(attempt);
          let files: Array<{ name: string; bytes: Uint8Array }>;
          try {
            files = candidate.zip
              ? extractZipMembers(archive, this.zipLimits(), new Set(plan.members)).map((member) => ({ name: member.name, bytes: member.bytes }))
              : [{ name: candidate.fileName!, bytes: archive }];
          } catch (error) {
            attempt.outcome = `member_extraction_failed:${error instanceof Error ? error.message : "error"}`.slice(0, 200);
            continue;
          }
          const outcome = await builder.register({ format: plan.format, files, mainFile: plan.mainFile }, glbBytes, signal);
          if (!outcome.ok) { attempt.outcome = `${outcome.code}:${outcome.message}`.slice(0, 200); continue; }
          const { registration, geometry, runtime } = outcome;
          const selection = selectRegistrationBindings(registration, geometry, nodeNames);
          const usable = selection.bound.filter((item) => !usedNodes.has(item.nodeName));
          const topSide = usable.filter((item) => geometry.components.find((component) => component.index === item.componentIndex)?.side === "TOP");
          Object.assign(attempt, {
            registration: {
              status: registration.status, reason: registration.reason ?? null, policy: registration.policy ?? null,
              fit: registration.fit ?? null, heldout: registration.heldout ?? null, max_heldout_error_mm: registration.maxHeldoutErrorMm ?? null,
            },
            bound: selection.bound.length, usable_top_side: topSide.length, skipped: selection.skipped.slice(0, 10),
          });
          if (registration.status !== "verified" || topSide.length === 0) { attempt.outcome = registration.status === "verified" ? "no_top_side_binding" : "registration_not_verified"; continue; }
          const version = `${runtime.vendor.readerSuite}@${runtime.vendor.commit.slice(0, 12)}`;
          const model = buildEcadModel({
            geometry, readerReport: null, base: null, regions: null, local: null, assembly: null,
            inputs: files.map((file) => ({ name: file.name, sha256: sha256(file.bytes), bytes: file.bytes.byteLength })),
            reader: { id: ECAD_READER_ID, version },
            nodeByDesignator: new Map(topSide.map((item) => [item.designator, { nodeName: item.nodeName, face: "front" as const }])),
            surfaceArtwork: "missing",
          });
          const route: EcadRouteState = {
            model, doc: candidate.doc, plan, glbSha256: sha256(glbBytes), mapped: [],
            components: mappableComponents(model).map((component) => ({ component, entityId: this.ecadEntityId(ctx, component.designator) })),
          };
          if (route.components.length === 0) { attempt.outcome = "no_mappable_binding"; continue; }
          this.mapEcadComponents(ctx, state, route, false);
          state.ecadEnrichment = route;
          attempt.outcome = "enriched";
          state.metrics.ecad_enrichment = { source: candidate.doc.source.locator, format: plan.format, reader: model.reader, bindings: route.components.length, cards_built: route.mapped.length };
          return;
        }
      }
    } catch (error) {
      attempts.push({ outcome: `enrichment_error:${error instanceof Error ? error.message : "error"}`.slice(0, 200) });
    } finally {
      if (attempts.length > 0) state.metrics.ecad_registration = attempts.slice(0, 6);
    }
  }

  private buildEcadViewer(ctx: OrchestrationContext, state: RunState, entryId: string, locale: "es" | "en"): ViewerProjection {
    const ecad = state.ecad!;
    const validation = state.validation;
    const scope = state.scope!.applicability;
    const hasModel = validation !== null;
    const mapped = ecad.mapped;
    const face = (item: EcadMappedComponent, side: "front" | "rear") => item.component.face === side
      ? { available: true, mapping_id: `mapping-${item.entityId}`, geometry_part_id: `part-${item.entityId}` }
      : { available: false, mapping_id: null, geometry_part_id: null };
    const partial = (side: "front" | "rear") => hasModel
      ? { face: side, state: "partial" as const, supported_region_ids: ["ecad-board-surface"], unknown_region_ids: ["component-bodies-undocumented"], evidence_ids: [] }
      : { face: side, state: "unavailable" as const, supported_region_ids: [], unknown_region_ids: [`${side}-geometry-unavailable`], evidence_ids: [] };
    void scope;
    return ViewerProjectionSchema.parse({
      schema_version: "1.0", catalog_entry_id: entryId, analysis_version_id: ctx.analysisVersionId,
      geometry_record_id: `geometry-${ctx.analysisVersionId}`, locale,
      glb_artifact: hasModel ? validation.activeArtifact : null,
      available_faces: hasModel ? ["front", "rear"] : [],
      face_roots: hasModel ? { front: "ecad:face:front", rear: "ecad:face:rear" } : {},
      accessory_roots: [],
      mappings: mapped.map((item) => ({
        schema_version: "1.0", id: `mapping-${item.entityId}`, component_id: item.entityId, entity_kind: "component",
        geometry_part_id: `part-${item.entityId}`, glb_node_name: item.component.node_name, face: item.component.face,
        evidence_ids: [...item.evidenceIds], selectable: true,
      })),
      components: mapped.map((item) => ({
        component_id: item.entityId, entity_kind: "component" as const, label: item.component.designator,
        accessible_label: locale === "es"
          ? `${componentDisplayName(item.component)}. Geometría disponible en: ${item.component.face === "front" ? "frontal" : "posterior"}.`
          : `${componentDisplayName(item.component)}. Geometry available on: ${item.component.face === "front" ? "front" : "rear"}.`,
        educational_card_id: item.cards[locale]!.card.id,
        faces: { front: face(item, "front"), rear: face(item, "rear") },
        evidence_ids: [...item.evidenceIds],
      })),
      cards: mapped.map((item) => item.cards[locale]!),
      coverage: {
        schema_version: "1.0",
        faces: { front: partial("front"), rear: partial("rear") },
        components: {
          manifest_id: "ecad-design-components-v1", manifest_component_count: mapped.length,
          supported_component_ids: mapped.map((item) => item.entityId), omitted_component_ids: [], unknown_component_ids: [],
        },
      },
    });
  }

  private buildViewer(ctx: OrchestrationContext, state: RunState, entryId: string, locale: "es" | "en"): ViewerProjection {
    if (state.ecad !== null) return this.buildEcadViewer(ctx, state, entryId, locale);
    const scope = state.scope!.applicability;
    const validation = state.validation;
    const rootNode = state.glbBytes === null ? null : (glbNodeNames(state.glbBytes)[0] ?? null);
    const hasModel = validation !== null && rootNode !== null;
    const label = (component: MappedComponent): string => component.term;
    // Components bound to STEP nodes by a verified ECAD registration; the STEP geometry itself is not modified.
    const bound = (state.ecadEnrichment?.mapped ?? []).filter((item) => item.cards[locale] !== undefined && item.component.node_name !== null);
    const components: ViewerComponent[] = state.mappings.map((component) => ({
      component_id: component.entityId, entity_kind: "component" as const, label: label(component),
      accessible_label: locale === "es" ? `${label(component)}. Geometría disponible en: frontal.` : `${label(component)}. Geometry available on: front.`,
      educational_card_id: `card-${component.entityId}-${locale}`,
      faces: { front: { available: true, mapping_id: `mapping-${component.entityId}`, geometry_part_id: `part-${component.entityId}` }, rear: { available: false, mapping_id: null, geometry_part_id: null } },
      evidence_ids: [component.evidenceId],
    }));
    return ViewerProjectionSchema.parse({
      schema_version: "1.0", catalog_entry_id: entryId, analysis_version_id: ctx.analysisVersionId,
      geometry_record_id: `geometry-${ctx.analysisVersionId}`, locale,
      glb_artifact: hasModel ? validation.activeArtifact : null,
      available_faces: hasModel ? ["front"] : [],
      face_roots: hasModel ? { front: rootNode } : {},
      accessory_roots: [],
      mappings: state.mappings.map((component) => ({
        schema_version: "1.0", id: `mapping-${component.entityId}`, component_id: component.entityId, entity_kind: "component",
        geometry_part_id: `part-${component.entityId}`, glb_node_name: component.nodeName, face: "front", evidence_ids: [component.evidenceId], selectable: true,
      })).concat(bound.map((item) => ({
        schema_version: "1.0" as const, id: `mapping-${item.entityId}`, component_id: item.entityId, entity_kind: "component" as const,
        geometry_part_id: `part-${item.entityId}`, glb_node_name: item.component.node_name!, face: "front" as const,
        evidence_ids: [...item.evidenceIds], selectable: true,
      }))),
      components: [...components, ...bound.map((item) => ({
        component_id: item.entityId, entity_kind: "component" as const, label: item.component.designator,
        accessible_label: locale === "es"
          ? `${componentDisplayName(item.component)}. Geometría disponible en: frontal.`
          : `${componentDisplayName(item.component)}. Geometry available on: front.`,
        educational_card_id: item.cards[locale]!.card.id,
        faces: { front: { available: true, mapping_id: `mapping-${item.entityId}`, geometry_part_id: `part-${item.entityId}` }, rear: { available: false, mapping_id: null, geometry_part_id: null } },
        evidence_ids: [...item.evidenceIds],
      }))],
      cards: [...state.mappings.map((component) => this.card(component, locale, scope)), ...bound.map((item) => item.cards[locale]!)],
      coverage: {
        schema_version: "1.0",
        faces: {
          front: hasModel
            ? { face: "front", state: "partial", supported_region_ids: ["official-cad-model"], unknown_region_ids: ["front-component-coverage-incomplete"], evidence_ids: [] }
            : { face: "front", state: "unavailable", supported_region_ids: [], unknown_region_ids: ["front-geometry-unavailable"], evidence_ids: [] },
          rear: { face: "rear", state: "unavailable", supported_region_ids: [], unknown_region_ids: ["rear-root-unverified"], evidence_ids: [] },
        },
        components: {
          manifest_id: bound.length > 0 ? "official-text-cad-node-match-and-ecad-registration-v1" : "official-text-and-cad-node-match-v1",
          manifest_component_count: state.mappings.length + bound.length,
          supported_component_ids: [...state.mappings.map((component) => component.entityId), ...bound.map((item) => item.entityId)],
          omitted_component_ids: [], unknown_component_ids: [],
        },
      },
    });
  }

  private async projectLearning(ctx: OrchestrationContext): Promise<StageOutcome> {
    const state = this.state(ctx);
    const nativeRoute = state.route === "native_ecad" || state.route === "documented_partial_substrate";
    state.mappings = nativeRoute ? [] : this.mapComponents(ctx, state);
    if (state.ecad !== null) this.mapEcadComponents(ctx, state, state.ecad, true);
    else if (state.route === "official_step") await this.enrichStepWithEcad(ctx, state);
    const scope = state.scope!.applicability;
    const entryId = state.reuse?.entryId ?? resolveEntryId(this.o.connection, scope, this.entryIdFor(scope));
    state.views = { es: this.buildViewer(ctx, state, entryId, "es"), en: this.buildViewer(ctx, state, entryId, "en") };
    const mappedCount = state.ecad !== null ? state.ecad.mapped.length : state.mappings.length + (state.ecadEnrichment?.mapped.length ?? 0);
    state.metrics.mappings = mappedCount;
    state.metrics.cards_per_locale = state.views.es.cards.length;
    state.metrics.components = state.views.es.components.length;
    return EMPTY_OUTCOME(`learning:${ctx.analysisVersionId}`, mappedCount === 0
      ? [{
        code: state.ecad !== null ? "no_documented_ecad_components" : "no_exact_official_component_evidence",
        message: state.ecad !== null
          ? "The ECAD design yielded no component with a footprint marker and a documented card."
          : "No component had both an exact official-document mention and a unique CAD node of the same name.",
      }]
      : [], mappedCount === 0);
  }

  // ---------------------------------------------------------------- visual post-processing (presentation only)
  private presentationStagePromise: Promise<PresentationPostprocessStage | null> | null = null;

  private resolvePresentationStage(): Promise<PresentationPostprocessStage | null> {
    if (this.o.presentationStage !== undefined) return Promise.resolve(this.o.presentationStage);
    const builder = this.o.ecadBuilder;
    if (builder === undefined) return Promise.resolve(null);
    this.presentationStagePromise ??= detectItcVisualRuntime({
      vendorRoot: builder.runtime.vendorRoot, executablePath: builder.runtime.executablePath, launcherArguments: builder.runtime.launcherArguments,
    }).then((runtime) => new PresentationPostprocessStage({ runtime, connection: this.o.connection, artifactLifecycle: this.o.artifactLifecycle, now: this.now }));
    return this.presentationStagePromise;
  }

  private async designFiles(candidate: EcadCandidate, plan: EcadDesignPlan): Promise<Array<{ name: string; bytes: Uint8Array }>> {
    const archive = await this.readBytes(candidate.doc.artifactId);
    return candidate.zip
      ? extractZipMembers(archive, this.zipLimits(), new Set(plan.members)).map((member) => ({ name: member.name, bytes: member.bytes }))
      : [{ name: candidate.fileName!, bytes: archive }];
  }

  /**
   * Runs after GLB validation and the learning projection, before publication. Adds separate presentation layers and
   * a material manifest to the projection only when the vendored ITC verification passes; the GLB, its geometry and
   * every component mapping are left as they are. Any failure keeps the previous appearance.
   */
  private async postprocessPresentation(ctx: OrchestrationContext, signal: AbortSignal): Promise<void> {
    const state = this.state(ctx);
    if (state.reuse !== null || state.views === null || state.validation === null || state.glb === null || state.glbBytes === null) return;
    try {
      const stage = await this.resolvePresentationStage();
      if (stage === null) {
        state.metrics.presentation = "unavailable: the Python runtime of the vendored ITC scripts is not configured";
        return;
      }
      const ref = (doc: RetrievedDoc) => ({
        sourceId: doc.source.id, attemptId: doc.attemptId, locator: doc.source.locator, artifactId: doc.artifactId, sha256: doc.sha256,
        label: decodeURIComponent(new URL(doc.source.locator).pathname.split("/").pop() ?? ""),
      });
      const graphicsCandidates: GraphicsCandidate[] = [];
      const designs: DesignCandidate[] = [];
      if (state.route === "official_step") {
        for (const doc of this.cadDocs(state)) {
          // ITC: the base model's own source is never its own graphics source.
          if (doc.source.id === state.step?.source.id) continue;
          const bytes = await this.readBytes(doc.artifactId);
          // Only sources that actually hold STEP: raw ISO-10303-21, or an archive with exactly one real STEP member.
          const hasStep = isZip(bytes)
            ? (() => {
              try {
                return listZipMembers(bytes, this.zipLimits())
                  .filter((name) => /\.(?:step|stp)$/iu.test(name) && !/(?:^|\/)__MACOSX\//u.test(name) && !/(?:^|\/)\._/u.test(name)).length === 1;
              } catch { return false; }
            })()
            : new TextDecoder().decode(bytes.subarray(0, 200)).includes("ISO-10303-21");
          if (hasStep) graphicsCandidates.push({ ...ref(doc), bytes });
        }
        if (state.ecadCandidates.length === 0) await this.findEcadCandidates(state);
        for (const candidate of state.ecadCandidates.slice(0, 2)) {
          const plan = candidate.plans[0];
          if (plan === undefined) continue;
          try {
            designs.push({ ref: ref(candidate.doc), format: plan.format, files: await this.designFiles(candidate, plan), mainFile: plan.mainFile });
          } catch { /* unreadable archive: no design candidate */ }
        }
      } else if (state.route === "native_ecad" && state.ecad !== null) {
        const candidate = state.ecadCandidates.find((item) => item.doc.artifactId === state.ecad!.doc.artifactId);
        if (candidate !== undefined) {
          designs.push({ ref: ref(state.ecad.doc), format: state.ecad.plan.format, files: await this.designFiles(candidate, state.ecad.plan), mainFile: state.ecad.plan.mainFile });
        }
      }
      const result = await stage.run({
        analysisVersionId: ctx.analysisVersionId,
        glb: { artifactId: state.glb.artifactId, sha256: state.validation.activeArtifact.checksum.toLowerCase(), bytes: state.glbBytes },
        route: state.route, baseStepSha256: state.step?.sha256 ?? null, graphicsCandidates, designs, signal,
      });
      state.metrics.presentation = {
        outcome: result.audit.outcome ?? null,
        verification: result.presentation?.verification ?? null,
        layers: result.presentation?.layers.length ?? 0,
        manifest_artifact: result.presentation?.manifest_artifact.id ?? null,
        audit: JSON.parse(JSON.stringify(result.audit, (key, value) => key === "steps" ? undefined : value)),
      };
      if (result.presentation !== null) {
        state.views = { es: attachPresentation(state.views.es, result.presentation), en: attachPresentation(state.views.en, result.presentation) };
      }
    } catch (error) {
      state.metrics.presentation = `failed_previous_appearance_kept: ${error instanceof Error ? error.message : "error"}`.slice(0, 400);
    }
  }

  // ---------------------------------------------------------------- publication
  private async publish(ctx: OrchestrationContext): Promise<PublicationStageOutcome> {
    const state = this.state(ctx);
    if (state.reuse !== null) {
      state.publishedEntryId = state.reuse.entryId;
      return { ...EMPTY_OUTCOME(`publication:reuse:${state.reuse.entryId}`), state: "ready", catalogEntryId: state.reuse.entryId };
    }
    if (state.views === null) throw new OrchestrationStageError("internal_error", "projection_missing", "Learning projection was not built", true);
    if (state.validation === null) {
      // No route yielded validated geometry: no entry is created or published. Sources, attempts, evidence and
      // provenance stay in history. With nothing retrieved at all a retry can still discover sources; otherwise it is terminal.
      const skipped = (state.routeSkips ?? []).map((item) => `${item.route}: ${item.reason}`).join("; ");
      throw new OrchestrationStageError("not_found", "no_geometry_available",
        `No official CAD, native ECAD or documented-outline geometry could be produced${skipped.length > 0 ? ` (${skipped})` : ""}; nothing was published and evidence was kept.`,
        state.retrieved.size === 0);
    }
    const scope = state.scope!.applicability;
    const entryId = resolveEntryId(this.o.connection, scope, state.views.es.catalog_entry_id);
    if (entryId !== state.views.es.catalog_entry_id) {
      // Rebuilding the projections must not drop the presentation computed after GLB validation.
      const presentation = state.views.es.presentation;
      const rebuilt = { es: this.buildViewer(ctx, state, entryId, "es"), en: this.buildViewer(ctx, state, entryId, "en") };
      state.views = presentation === undefined ? rebuilt : { es: attachPresentation(rebuilt.es, presentation), en: attachPresentation(rebuilt.en, presentation) };
    }
    const existing = this.catalogs.getEntry(entryId);
    const publishedAt = this.now();
    this.o.connection.transaction("immediate", (transaction) => {
      if (existing === null) {
        this.catalogs.createEntry({ schema_version: "1.0", id: entryId, applicability: scope, active_analysis_version_id: null, created_at: publishedAt } as never, transaction);
      }
      this.catalogs.publish({
        analysisVersionId: ctx.analysisVersionId, catalogEntryId: entryId,
        expectedActiveAnalysisVersionId: existing?.active_analysis_version_id ?? null, expectedGeometryRecordId: null, publishedAt,
      } as never, transaction);
    });
    const gateReport = {
      classification: "real",
      pipeline: GENERIC_PIPELINE_VERSION,
      sources_retrieved: state.retrieved.size,
      failed_locators: state.failures.length,
      glb_validated: state.validation !== null,
      mappings: state.ecad !== null ? state.ecad.mapped.length : state.mappings.length + (state.ecadEnrichment?.mapped.length ?? 0),
      geometry_route: state.route,
      // Volumetric component bodies of the ECAD reconstruction (library packages, documented volumes, design models).
      component_bodies: state.ecad === null ? 0
        : state.ecad.model.geometry.library_bodies + state.ecad.model.geometry.documented_volumes + (state.ecad.model.geometry.source_models ?? 0),
    };
    for (const locale of ["es", "en"] as const) {
      this.snapshots.save({ catalogEntryId: entryId, analysisVersionId: ctx.analysisVersionId, locale, viewer: state.views[locale], gateReport, createdAt: publishedAt });
    }
    state.publishedEntryId = entryId;
    state.metrics.published = { catalog_entry_id: entryId, analysis_version_id: ctx.analysisVersionId };
    const complete = state.validation !== null && (state.ecad !== null ? state.ecad.mapped.length : state.mappings.length + (state.ecadEnrichment?.mapped.length ?? 0)) > 0;
    return {
      ...EMPTY_OUTCOME(`publication:${entryId}`, complete ? [] : [{ code: "partial_publication", message: "Published with the evidence available; missing parts stay marked unavailable." }], !complete),
      state: complete ? "ready" : "partial",
      catalogEntryId: entryId,
    };
  }
}
