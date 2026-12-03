import { createHash, randomUUID } from "node:crypto";
import {
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  ReanalysisRequestSchema,
  type AdapterReference,
  type ArtifactLinkRole,
  type CatalogSchemaVersion,
  type ProcessingJob,
  type ProcessingTransition,
  type ProvenanceRecord,
  type SourceRecord,
} from "@btc/shared";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CatalogRepository,
  EvidenceRepository,
  JobRepository,
  ProvenanceRepository,
  SourceRepository,
  type PersistedAnalysisVersion,
} from "../infrastructure/sqlite";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../ports";
import type { ArtifactLifecycleCoordinator } from "./artifactLifecycleCoordinator";

export type ReanalysisIdKind =
  | "analysis"
  | "snapshot"
  | "entity"
  | "source"
  | "provenance"
  | "artifact_link"
  | "job"
  | "transition";

export interface CreateReanalysisRequest {
  readonly schemaVersion: CatalogSchemaVersion;
  readonly predecessorAnalysisVersionId: string;
  readonly reason: string;
  readonly rulesVersion: string;
  readonly adapters: readonly AdapterReference[];
}

export interface ReusedArtifact {
  readonly artifactId: string;
  readonly sha256: string;
  readonly role: ArtifactLinkRole;
}

export interface ReanalysisCreationResult {
  readonly analysis: PersistedAnalysisVersion;
  readonly job: ProcessingJob;
  readonly fingerprint: string;
  readonly copiedSourceCount: number;
  readonly reusedArtifacts: readonly ReusedArtifact[];
  readonly artifactsRequiringReanalysis: readonly string[];
  readonly contradictionIds: readonly string[];
}

export interface ReanalysisServiceOptions {
  readonly connection: SqliteConnectionPort;
  readonly artifactLifecycle: Pick<ArtifactLifecycleCoordinator, "verifyActive">;
  readonly now?: () => string;
  readonly nextId?: (kind: ReanalysisIdKind) => string;
}

interface ReuseCandidate {
  readonly predecessorProvenance: ProvenanceRecord;
  readonly predecessorSourceIds: readonly string[];
  readonly artifactId: string;
  readonly sha256: string;
  readonly role: ArtifactLinkRole;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function defaultId(kind: ReanalysisIdKind): string {
  return `${kind}-${randomUUID()}`;
}

function adapterKey(adapter: AdapterReference): string {
  return `${adapter.id}@${adapter.version}`;
}

/**
 * Creates an isolated reanalysis workspace. It snapshots the current persisted source
 * candidates and identification input, links only integrity-valid unchanged bytes by
 * checksum, and leaves catalog activation exclusively to CatalogPublisher.
 */
export class ReanalysisService {
  private readonly analyses: AnalysisRepository;
  private readonly artifacts: ArtifactMetadataRepository;
  private readonly catalogs: CatalogRepository;
  private readonly evidence: EvidenceRepository;
  private readonly jobs: JobRepository;
  private readonly provenance: ProvenanceRepository;
  private readonly sources: SourceRepository;
  private readonly now: () => string;
  private readonly nextId: (kind: ReanalysisIdKind) => string;

  constructor(private readonly options: ReanalysisServiceOptions) {
    this.analyses = new AnalysisRepository(options.connection);
    this.artifacts = new ArtifactMetadataRepository(options.connection);
    this.catalogs = new CatalogRepository(options.connection);
    this.evidence = new EvidenceRepository(options.connection);
    this.jobs = new JobRepository(options.connection);
    this.provenance = new ProvenanceRepository(options.connection);
    this.sources = new SourceRepository(options.connection);
    this.now = options.now ?? (() => new Date().toISOString());
    this.nextId = options.nextId ?? defaultId;
  }

  async create(request: CreateReanalysisRequest): Promise<ReanalysisCreationResult> {
    const requestedAt = this.now();
    const parsedRequest = ReanalysisRequestSchema.parse({
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      reason: request.reason,
      requested_from_analysis_version_id: request.predecessorAnalysisVersionId,
    });
    if (request.rulesVersion.trim().length === 0) throw new TypeError("rulesVersion cannot be empty");

    const predecessor = this.analyses.getById(request.predecessorAnalysisVersionId);
    const predecessorVersion = this.catalogs.getVersion(request.predecessorAnalysisVersionId);
    if (predecessor === null || predecessorVersion === null
        || predecessorVersion.status !== "published"
        || predecessorVersion.catalogEntryId === null) {
      throw new TypeError("Reanalysis requires a published catalog predecessor");
    }

    const sourceAggregates = this.sources.listByAnalysis(predecessorVersion.id);
    const contradictions = this.evidence.listContradictions(predecessorVersion.id);
    const predecessorProvenance = new Map(
      this.provenance.listByAnalysis(predecessorVersion.id).map((record) => [record.id, record]),
    );
    const currentAdapterKeys = new Set(request.adapters.map(adapterKey));
    const blocksDerivedArtifacts = contradictions.some((record) => record.status === "unresolved");
    const reuseCandidates: ReuseCandidate[] = [];
    const artifactsRequiringReanalysis = new Set<string>();

    for (const aggregate of this.artifacts.listByAnalysis(predecessorVersion.id)) {
      const predecessorLinks = aggregate.links.filter(
        (link) => link.analysis_version_id === predecessorVersion.id,
      );
      if (aggregate.artifact.state !== "active") {
        artifactsRequiringReanalysis.add(aggregate.artifact.id);
        continue;
      }
      try {
        const verified = await this.options.artifactLifecycle.verifyActive(aggregate.artifact.id);
        const reusable = this.artifacts.getActiveByChecksum(verified.sha256);
        if (reusable === null) {
          artifactsRequiringReanalysis.add(aggregate.artifact.id);
          continue;
        }
        for (const link of predecessorLinks) {
          const priorProvenance = predecessorProvenance.get(link.provenance_id);
          const adapterChanged = priorProvenance?.adapters.some(
            (adapter) => !currentAdapterKeys.has(adapterKey(adapter)),
          ) ?? false;
          const contradictionBlocksRole = blocksDerivedArtifacts
            && (link.role === "cad_input" || link.role === "geometry_output");
          if (priorProvenance === undefined || adapterChanged || contradictionBlocksRole) {
            artifactsRequiringReanalysis.add(aggregate.artifact.id);
            continue;
          }
          reuseCandidates.push({
            predecessorProvenance: priorProvenance,
            predecessorSourceIds: priorProvenance.source_ids,
            artifactId: reusable.id,
            sha256: reusable.sha256,
            role: link.role,
          });
        }
      } catch {
        artifactsRequiringReanalysis.add(aggregate.artifact.id);
      }
    }

    const evaluationFingerprint = fingerprint({
      predecessor: predecessorVersion.id,
      identification_checksum: predecessor.identificationInput.payload_sha256,
      schema_version: request.schemaVersion,
      rules_version: request.rulesVersion,
      adapters: request.adapters.map(adapterKey).sort(),
      sources: sourceAggregates.map(({ source }) => ({
        locator: source.locator,
        publication_date: source.publication_date,
        applicability: source.applicability,
      })).sort((left, right) => left.locator.localeCompare(right.locator)),
      artifacts: this.artifacts.listByAnalysis(predecessorVersion.id).map(({ artifact }) => ({
        id: artifact.id,
        sha256: artifact.sha256,
        state: artifact.state,
        reusable: reuseCandidates.some((candidate) => candidate.artifactId === artifact.id),
      })).sort((left, right) => left.id.localeCompare(right.id)),
      contradictions: contradictions.map((record) => ({ id: record.id, status: record.status })),
    });

    return this.options.connection.transaction("immediate", (transaction) =>
      this.persistSuccessor({
        request,
        parsedReason: parsedRequest.reason,
        requestedAt,
        predecessorVersion,
        predecessorEntityIds: predecessor.entities.map((entity) => entity.id),
        sourceRecords: sourceAggregates.map((aggregate) => aggregate.source),
        reuseCandidates,
        artifactsRequiringReanalysis: [...artifactsRequiringReanalysis].sort(),
        contradictionIds: contradictions.map((record) => record.id).sort(),
        fingerprint: evaluationFingerprint,
      }, transaction));
  }

  private persistSuccessor(
    input: {
      readonly request: CreateReanalysisRequest;
      readonly parsedReason: string;
      readonly requestedAt: string;
      readonly predecessorVersion: PersistedAnalysisVersion;
      readonly predecessorEntityIds: readonly string[];
      readonly sourceRecords: readonly SourceRecord[];
      readonly reuseCandidates: readonly ReuseCandidate[];
      readonly artifactsRequiringReanalysis: readonly string[];
      readonly contradictionIds: readonly string[];
      readonly fingerprint: string;
    },
    transaction: SqliteExecutorPort,
  ): ReanalysisCreationResult {
    const analysisId = this.nextId("analysis");
    const snapshotId = this.nextId("snapshot");
    const entityIdsByPredecessorId = Object.fromEntries(
      input.predecessorEntityIds.map((id) => [id, this.nextId("entity")]),
    );
    const analysis = this.catalogs.createSuccessor({
      id: analysisId,
      catalogEntryId: input.predecessorVersion.catalogEntryId!,
      predecessorId: input.predecessorVersion.id,
      schemaVersion: input.request.schemaVersion,
      rulesVersion: input.request.rulesVersion,
      createdAt: input.requestedAt,
      supersedeReason: input.parsedReason,
    }, transaction);
    this.analyses.initializeSuccessor({
      predecessorId: input.predecessorVersion.id,
      successorId: analysisId,
      identificationSnapshotId: snapshotId,
      entityIdsByPredecessorId,
    }, transaction);

    const sourceIdMap = new Map<string, string>();
    for (const source of input.sourceRecords) {
      const sourceId = this.nextId("source");
      sourceIdMap.set(source.id, sourceId);
      this.sources.save({
        ...source,
        id: sourceId,
        analysis_version_id: analysisId,
        schema_version: input.request.schemaVersion,
        created_at: input.requestedAt,
        accessed_at: null,
        retrieval_result: null,
      }, transaction);
    }

    const reusedArtifacts: ReusedArtifact[] = [];
    for (const candidate of input.reuseCandidates) {
      const provenanceId = this.nextId("provenance");
      this.provenance.save({
        ...candidate.predecessorProvenance,
        schema_version: input.request.schemaVersion,
        id: provenanceId,
        analysis_version_id: analysisId,
        source_ids: candidate.predecessorSourceIds.flatMap((id) => {
          const mapped = sourceIdMap.get(id);
          return mapped === undefined ? [] : [mapped];
        }),
        resource_attempt_ids: [],
        artifact_ids: [candidate.artifactId],
        artifact_checksums: [candidate.sha256],
        created_at: input.requestedAt,
      }, transaction);
      this.artifacts.addLink({
        schema_version: input.request.schemaVersion,
        id: this.nextId("artifact_link"),
        artifact_id: candidate.artifactId,
        analysis_version_id: analysisId,
        role: candidate.role,
        provenance_id: provenanceId,
      }, transaction);
      reusedArtifacts.push({
        artifactId: candidate.artifactId,
        sha256: candidate.sha256,
        role: candidate.role,
      });
    }

    const job: ProcessingJob = {
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: this.nextId("job"),
      analysis_version_id: analysisId,
      predecessor_analysis_version_id: input.predecessorVersion.id,
      kind: "reanalysis",
      fingerprint: input.fingerprint,
      state: "queued",
      current_step: "reanalysis_requested",
      lease_owner: null,
      lease_until: null,
      catalog_entry_id: null,
      created_at: input.requestedAt,
      updated_at: input.requestedAt,
    };
    this.jobs.create(job, transaction);
    const transition: ProcessingTransition = {
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: this.nextId("transition"),
      job_id: job.id,
      from_state: null,
      to_state: "queued",
      reason_code: "reanalysis_requested",
      occurred_at: input.requestedAt,
    };
    this.jobs.appendTransition(transition, {}, transaction);

    return {
      analysis,
      job,
      fingerprint: input.fingerprint,
      copiedSourceCount: input.sourceRecords.length,
      reusedArtifacts,
      artifactsRequiringReanalysis: input.artifactsRequiringReanalysis,
      contradictionIds: input.contradictionIds,
    };
  }
}
