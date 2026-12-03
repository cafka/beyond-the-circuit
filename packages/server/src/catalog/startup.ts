import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AdapterReference, ValidationRequest } from "@btc/shared";
import {
  AnalysisIngestor,
  ArtifactLifecycleCoordinator,
  BudgetGuard,
  CadGeometrySourceSelector,
  CatalogMatcher,
  CatalogPublisher,
  ComponentMeshMappingService,
  DocumentationPlanner,
  EducationalCardService,
  EvidenceResolutionService,
  GlbValidator,
  IdentityVerifier,
  OperationalRecorder,
  ReanalysisService,
  SourceFindingNormalizationService,
  ViewerProjectionService,
} from "./application";
import {
  catalogAnalysisRoutes,
  registerArtifactRoutes,
  registerCatalogReadRoutes,
  registerValidationRoutes,
  type DeterministicValidationCoordinator,
  type ViewerProjectionInput,
} from "./api";
import { PartialGeometryBuilder } from "./domain";
import { LocalArtifactStore } from "./infrastructure/artifacts";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  BudgetRepository,
  CatalogPublicationSnapshotRepository,
  CatalogRepository,
  CreditRepository,
  EducationRepository,
  EvidenceRepository,
  GeometryRepository,
  IdempotencyRepository,
  JobRepository,
  openMigratedCatalogDatabase,
  OperationRepository,
  PreflightRepository,
  ProvenanceRepository,
  SourceRepository,
  ValidationRepository,
} from "./infrastructure/sqlite";
import type { Registro } from "../registro/registro";
import type {
  ArtifactStore,
  CadConversionRequest,
  CadConversionResult,
  CadConverter,
  ResourceRetriever,
  RetrievalRequest,
  RetrievalResult,
  SourceAdapter,
  SqliteConnectionPort,
} from "./ports";
import { BudgetGuardError } from "./application/budgetGuard";

const DEFAULT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_SWEEP_BATCH = 100;
const DEFAULT_RETRIEVAL_REDIRECTS = 2;
const DEFAULT_RETRIEVAL_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_RETRIEVAL_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
const DEFAULT_RETRIEVAL_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIEVAL_CONCURRENCY = 1;
const CATALOG_RULES_VERSION = "catalog-startup/1.0";

export interface CatalogRetrievalLimits {
  readonly concurrentOperations: number;
  readonly redirects: number;
  readonly responseBytes: number;
  readonly decompressedBytes: number;
  readonly operationTimeoutMs: number;
}

export interface CatalogStartupConfig {
  readonly sqlitePath: string;
  readonly artifactRoot: string;
  readonly privateWorkingRoot: string;
  readonly webRoot: string;
  readonly maxArtifactBytes: number;
  readonly busyTimeoutMs: number;
  readonly maxSweepBatch: number;
  readonly retrievalLimits: CatalogRetrievalLimits;
}

export type CatalogAdapterConfiguration =
  | { readonly mode: "disabled"; readonly backendSecrets?: readonly string[] }
  | {
      readonly mode: "simulated";
      readonly testOnly: true;
      readonly label: "simulated";
      readonly sourceAdapters: readonly SourceAdapter[];
      readonly resourceRetriever: ResourceRetriever;
      readonly cadConverter: CadConverter;
      readonly backendSecrets?: readonly string[];
      readonly managedResources?: readonly CatalogManagedResource[];
    }
  | {
      readonly mode: "real";
      readonly label: "real";
      readonly authorizationId: string;
      readonly sourceAdapters: readonly SourceAdapter[];
      readonly resourceRetriever: ResourceRetriever;
      readonly cadConverter: CadConverter;
      readonly backendSecrets?: readonly string[];
      readonly managedResources?: readonly CatalogManagedResource[];
    };

export interface CatalogManagedResource {
  close(): void | Promise<void>;
}

export interface CreateCatalogRuntimeOptions {
  readonly config: CatalogStartupConfig;
  readonly adapters?: CatalogAdapterConfiguration;
  readonly registro?: Pick<Registro, "log">;
  readonly now?: () => string;
  readonly loadViewerProjectionInput?: (
    request: { readonly catalogEntryId: string; readonly analysisVersionId: string; readonly locale: "es" | "en" },
  ) => ViewerProjectionInput | null | Promise<ViewerProjectionInput | null>;
}

class DisabledResourceRetriever implements ResourceRetriever {
  async retrieve(_request: RetrievalRequest, _signal: AbortSignal): Promise<RetrievalResult> {
    throw new BudgetGuardError(
      "authorization_required",
      "Real catalog retrieval is disabled until exact backend configuration and authorization are present",
    );
  }
}

class DisabledCadConverter implements CadConverter {
  readonly id = "disabled-cad-converter";
  readonly version = "1.0";

  async convert(_request: CadConversionRequest, _signal: AbortSignal): Promise<CadConversionResult> {
    return {
      ok: false,
      category: "authorization_required",
      code: "authorization_required",
      message: "Real CAD conversion is disabled until exact backend configuration and authorization are present",
      retryable: true,
      diagnostics: { stdout: "", stderr: "", truncated: false },
    };
  }
}

class DisabledValidationCoordinator implements DeterministicValidationCoordinator {
  async request(_request: ValidationRequest): Promise<never> {
    throw new Error("Deterministic validation coordinator is not enabled at startup");
  }
}

export interface CatalogRuntime {
  readonly connection: SqliteConnectionPort;
  readonly artifactStore: ArtifactStore;
  readonly adapterMode: "disabled" | "simulated" | "real";
  readonly adapterLabel: "disabled" | "simulated" | "real";
  readonly sourceAdapters: readonly SourceAdapter[];
  readonly resourceRetriever: ResourceRetriever;
  readonly cadConverter: CadConverter;
  readonly repositories: {
    readonly analyses: AnalysisRepository;
    readonly sources: SourceRepository;
    readonly provenance: ProvenanceRepository;
    readonly artifacts: ArtifactMetadataRepository;
    readonly evidence: EvidenceRepository;
    readonly geometry: GeometryRepository;
    readonly education: EducationRepository;
    readonly catalogs: CatalogRepository;
    readonly jobs: JobRepository;
    readonly idempotency: IdempotencyRepository;
    readonly operations: OperationRepository;
    readonly preflights: PreflightRepository;
    readonly budgets: BudgetRepository;
    readonly credits: CreditRepository;
    readonly validations: ValidationRepository;
  };
  readonly services: {
    readonly analysisIngestor: AnalysisIngestor;
    readonly artifactLifecycle: ArtifactLifecycleCoordinator;
    readonly operationalRecorder: OperationalRecorder;
    readonly budgetGuard: BudgetGuard;
    readonly identityVerifier: IdentityVerifier;
    readonly documentationPlanner: DocumentationPlanner;
    readonly evidenceResolution: EvidenceResolutionService;
    readonly sourceFindingNormalization: SourceFindingNormalizationService;
    readonly cadGeometrySourceSelector: CadGeometrySourceSelector;
    readonly partialGeometryBuilder: PartialGeometryBuilder;
    readonly glbValidator: GlbValidator;
    readonly componentMeshMapping: ComponentMeshMappingService;
    readonly educationalCards: EducationalCardService;
    readonly viewerProjection: ViewerProjectionService;
    readonly catalogMatcher: CatalogMatcher;
    readonly catalogPublisher: CatalogPublisher;
    readonly reanalysis: ReanalysisService;
  };
  registerRoutes(app: FastifyInstance): Promise<void>;
  close(): Promise<void>;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

/** Loads only local catalog paths and limits. Adapter credentials are accepted only by createCatalogRuntime. */
export function catalogStartupConfigFromEnvironment(
  projectRoot: string,
  webRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): CatalogStartupConfig {
  const sqlitePath = resolve(projectRoot, env.BTC_CATALOG_DB_PATH ?? "data/catalog/catalog.sqlite");
  const artifactRoot = resolve(projectRoot, env.BTC_CATALOG_ARTIFACT_ROOT ?? "data/catalog-artifacts");
  const privateWorkingRoot = resolve(projectRoot, env.BTC_CATALOG_PRIVATE_WORK_ROOT ?? "data/catalog-workspaces");
  return {
    sqlitePath,
    artifactRoot,
    privateWorkingRoot,
    webRoot: resolve(webRoot),
    maxArtifactBytes: positiveInteger(
      env.BTC_CATALOG_MAX_ARTIFACT_BYTES,
      DEFAULT_MAX_ARTIFACT_BYTES,
      "BTC_CATALOG_MAX_ARTIFACT_BYTES",
    ),
    busyTimeoutMs: positiveInteger(
      env.BTC_CATALOG_BUSY_TIMEOUT_MS,
      DEFAULT_BUSY_TIMEOUT_MS,
      "BTC_CATALOG_BUSY_TIMEOUT_MS",
    ),
    maxSweepBatch: positiveInteger(
      env.BTC_CATALOG_MAX_SWEEP_BATCH,
      DEFAULT_SWEEP_BATCH,
      "BTC_CATALOG_MAX_SWEEP_BATCH",
    ),
    retrievalLimits: {
      concurrentOperations: positiveInteger(env.BTC_CATALOG_RETRIEVAL_CONCURRENCY, DEFAULT_RETRIEVAL_CONCURRENCY, "BTC_CATALOG_RETRIEVAL_CONCURRENCY"),
      redirects: positiveInteger(env.BTC_CATALOG_RETRIEVAL_REDIRECTS, DEFAULT_RETRIEVAL_REDIRECTS, "BTC_CATALOG_RETRIEVAL_REDIRECTS"),
      responseBytes: positiveInteger(env.BTC_CATALOG_RETRIEVAL_RESPONSE_BYTES, DEFAULT_RETRIEVAL_RESPONSE_BYTES, "BTC_CATALOG_RETRIEVAL_RESPONSE_BYTES"),
      decompressedBytes: positiveInteger(env.BTC_CATALOG_RETRIEVAL_DECOMPRESSED_BYTES, DEFAULT_RETRIEVAL_DECOMPRESSED_BYTES, "BTC_CATALOG_RETRIEVAL_DECOMPRESSED_BYTES"),
      operationTimeoutMs: positiveInteger(env.BTC_CATALOG_RETRIEVAL_TIMEOUT_MS, DEFAULT_RETRIEVAL_TIMEOUT_MS, "BTC_CATALOG_RETRIEVAL_TIMEOUT_MS"),
    },
  };
}

function validatePaths(config: CatalogStartupConfig): void {
  for (const [name, value] of [
    ["sqlitePath", config.sqlitePath],
    ["artifactRoot", config.artifactRoot],
    ["privateWorkingRoot", config.privateWorkingRoot],
    ["webRoot", config.webRoot],
  ] as const) {
    if (!isAbsolute(value)) throw new Error(`Catalog ${name} must be absolute`);
  }
  if (resolve(config.sqlitePath) === resolve(config.artifactRoot)) {
    throw new Error("Catalog database and artifact root must be separate");
  }
  if ([config.sqlitePath, config.artifactRoot, config.webRoot].some((path) => resolve(path) === resolve(config.privateWorkingRoot))) {
    throw new Error("Catalog private working root must be separate from database, artifacts, and web root");
  }
  if (config.retrievalLimits.decompressedBytes < config.retrievalLimits.responseBytes) {
    throw new Error("Catalog decompressed retrieval limit cannot be smaller than response limit");
  }
}

function adapterReferences(adapters: readonly SourceAdapter[], converter: CadConverter): AdapterReference[] {
  return [
    ...adapters.map((adapter) => ({ id: adapter.id, version: adapter.version })),
    ...(converter.id.startsWith("disabled-") ? [] : [{ id: converter.id, version: converter.version }]),
  ];
}

function assertRealAdapterAuthorization(
  configuration: Extract<CatalogAdapterConfiguration, { mode: "real" }>,
  budgets: BudgetRepository,
  now: string,
): void {
  if (configuration.sourceAdapters.length === 0) {
    throw new Error("Real catalog adapters require at least one configured source adapter");
  }
  const authorization = budgets.getAuthorization(configuration.authorizationId);
  const timestamp = Date.parse(now);
  if (authorization === null || authorization.state !== "active"
      || timestamp < Date.parse(authorization.valid_from)
      || timestamp >= Date.parse(authorization.valid_until)) {
    throw new Error("Real catalog adapters require an active exact Budget_Authorization");
  }
  for (const adapter of configuration.sourceAdapters) {
    if (!authorization.adapter_ids_and_versions.includes(`${adapter.id}@${adapter.version}`)) {
      throw new Error(`Budget_Authorization does not cover source adapter ${adapter.id}@${adapter.version}`);
    }
  }
  const converter = `${configuration.cadConverter.id}@${configuration.cadConverter.version}`;
  if (authorization.converter_id_and_version !== converter) {
    throw new Error(`Budget_Authorization does not cover CAD converter ${converter}`);
  }
}

export async function createCatalogRuntime(options: CreateCatalogRuntimeOptions): Promise<CatalogRuntime> {
  validatePaths(options.config);
  await Promise.all([
    mkdir(dirname(options.config.sqlitePath), { recursive: true }),
    mkdir(options.config.artifactRoot, { recursive: true }),
    mkdir(options.config.privateWorkingRoot, { recursive: true }),
  ]);
  const connection = openMigratedCatalogDatabase({
    filename: options.config.sqlitePath,
    busyTimeoutMs: options.config.busyTimeoutMs,
  });

  try {
    const artifactStore = await LocalArtifactStore.create({
      root: options.config.artifactRoot,
      webRoot: options.config.webRoot,
      sqlitePath: options.config.sqlitePath,
      maxArtifactBytes: options.config.maxArtifactBytes,
    });
    const adapterConfiguration = options.adapters ?? { mode: "disabled" as const };
    if (adapterConfiguration.mode === "simulated"
        && (adapterConfiguration.testOnly !== true || adapterConfiguration.label !== "simulated")) {
      throw new Error("Deterministic adapters require explicit simulated test configuration");
    }

    const repositories = {
      analyses: new AnalysisRepository(connection),
      sources: new SourceRepository(connection),
      provenance: new ProvenanceRepository(connection),
      artifacts: new ArtifactMetadataRepository(connection),
      evidence: new EvidenceRepository(connection),
      geometry: new GeometryRepository(connection),
      education: new EducationRepository(connection),
      catalogs: new CatalogRepository(connection),
      publicationSnapshots: new CatalogPublicationSnapshotRepository(connection),
      jobs: new JobRepository(connection),
      idempotency: new IdempotencyRepository(connection),
      operations: new OperationRepository(connection),
      preflights: new PreflightRepository(connection),
      budgets: new BudgetRepository(connection),
      credits: new CreditRepository(connection),
      validations: new ValidationRepository(connection),
    };
    const now = options.now ?? (() => new Date().toISOString());
    if (adapterConfiguration.mode === "real") {
      assertRealAdapterAuthorization(adapterConfiguration, repositories.budgets, now());
    }

    const sourceAdapters = adapterConfiguration.mode === "disabled" ? [] : adapterConfiguration.sourceAdapters;
    const resourceRetriever = adapterConfiguration.mode === "disabled"
      ? new DisabledResourceRetriever()
      : adapterConfiguration.resourceRetriever;
    const cadConverter = adapterConfiguration.mode === "disabled"
      ? new DisabledCadConverter()
      : adapterConfiguration.cadConverter;
    const operationalRecorder = new OperationalRecorder({
      repository: repositories.operations,
      ...(options.registro === undefined ? {} : { registro: options.registro }),
      secrets: [...(adapterConfiguration.backendSecrets ?? [])],
    });
    const artifactLifecycle = new ArtifactLifecycleCoordinator({
      store: artifactStore,
      connection,
      maxSweepBatch: options.config.maxSweepBatch,
    });
    const budgetGuard = new BudgetGuard({
      connection,
      recorder: operationalRecorder,
      now,
      nextId: randomUUID,
    });
    const viewerProjection = new ViewerProjectionService(connection);
    const services = {
      analysisIngestor: new AnalysisIngestor(connection),
      artifactLifecycle,
      operationalRecorder,
      budgetGuard,
      identityVerifier: new IdentityVerifier(),
      documentationPlanner: new DocumentationPlanner(sourceAdapters, repositories.sources),
      evidenceResolution: new EvidenceResolutionService(connection),
      sourceFindingNormalization: new SourceFindingNormalizationService(connection),
      cadGeometrySourceSelector: new CadGeometrySourceSelector(artifactLifecycle),
      partialGeometryBuilder: new PartialGeometryBuilder(),
      glbValidator: new GlbValidator({
        id: "btc-glb-validator",
        version: "1.0",
        store: artifactStore,
        lifecycle: artifactLifecycle,
        limits: {
          maxBytes: options.config.maxArtifactBytes,
          maxNodes: 50_000,
          maxMeshes: 20_000,
          maxMaterials: 20_000,
          maxBuffers: 64,
          maxBufferViews: 100_000,
          maxAccessors: 100_000,
          maxPrimitives: 100_000,
          maxTriangles: 5_000_000,
          maxTextures: 4_096,
          maxImages: 4_096,
          maxDimensionMm: 10_000,
        },
        allowedExtensions: [],
        maxDiagnostics: 100,
        maxDiagnosticBytes: 1_000,
      }),
      componentMeshMapping: new ComponentMeshMappingService(connection),
      educationalCards: new EducationalCardService(connection),
      viewerProjection,
      catalogMatcher: new CatalogMatcher(connection, artifactStore),
      catalogPublisher: new CatalogPublisher({ connection, artifactLifecycle, viewerProjectionService: viewerProjection }),
      reanalysis: new ReanalysisService({ connection, artifactLifecycle }),
    };
    const managedResources = adapterConfiguration.mode === "disabled"
      ? []
      : [...(adapterConfiguration.managedResources ?? [])];
    let closed = false;

    const runtime: CatalogRuntime = {
      connection,
      artifactStore,
      adapterMode: adapterConfiguration.mode,
      adapterLabel: adapterConfiguration.mode === "disabled" ? "disabled" : adapterConfiguration.label,
      sourceAdapters,
      resourceRetriever,
      cadConverter,
      repositories,
      services,
      async registerRoutes(app): Promise<void> {
        await app.register(async (catalogScope) => {
          await catalogScope.register(catalogAnalysisRoutes, {
            connection,
            analysisIngestor: services.analysisIngestor,
            reanalysisService: services.reanalysis,
            reanalysisRulesVersion: CATALOG_RULES_VERSION,
            reanalysisAdapters: adapterReferences(sourceAdapters, cadConverter),
          });
          await registerArtifactRoutes(catalogScope, {
            connection,
            artifactStore,
            artifactLifecycle,
          });
          await registerCatalogReadRoutes(catalogScope, {
            connection,
            viewerProjectionService: services.viewerProjection,
            loadViewerProjectionInput: options.loadViewerProjectionInput ?? (() => null),
            loadPublishedViewerProjection: ({ catalogEntryId, analysisVersionId, locale }) =>
              repositories.publicationSnapshots.get(catalogEntryId, analysisVersionId, locale)?.viewer ?? null,
          });
          await registerValidationRoutes(catalogScope, {
            coordinator: new DisabledValidationCoordinator(),
            repository: repositories.validations,
            deterministicCheckIds: new Set(),
          });
        });
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        const failures: unknown[] = [];
        for (const resource of [...managedResources].reverse()) {
          try {
            await resource.close();
          } catch (error) {
            failures.push(error);
          }
        }
        try {
          connection.close();
        } catch (error) {
          failures.push(error);
        }
        if (failures.length > 0) throw new AggregateError(failures, "Catalog resources did not close cleanly");
      },
    };
    return runtime;
  } catch (error) {
    connection.close();
    throw error;
  }
}
