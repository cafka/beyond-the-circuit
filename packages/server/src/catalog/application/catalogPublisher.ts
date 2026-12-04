import type {
  EducationalCardProjection,
  GeometryRecord,
  ViewerProjection,
} from "@btc/shared";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CatalogRepository,
  EducationRepository,
  EvidenceRepository,
  GeometryRepository,
  type PersistedAnalysisVersion,
} from "../infrastructure/sqlite";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../ports";
import { compareStrength, persistedStrength, strengthOfVersion } from "../infrastructure/sqlite/versionStrength";
import { findEntryForIdentity } from "./catalogEntryResolver";
import type { ArtifactLifecycleCoordinator } from "./artifactLifecycleCoordinator";
import {
  ViewerProjectionService,
  type BuildViewerProjectionRequest,
} from "./viewerProjectionService";

export type CatalogPublicationErrorCode =
  | "analysis_not_found"
  | "analysis_not_publishable"
  | "artifact_set_changed"
  | "geometry_artifact_not_linked"
  | "incomplete_cards"
  | "invalid_evidence_projection";

export class CatalogPublicationError extends Error {
  constructor(
    readonly code: CatalogPublicationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CatalogPublicationError";
  }
}

export interface PublishCatalogRequest extends BuildViewerProjectionRequest {
  readonly expectedActiveAnalysisVersionId: string | null;
  readonly publishedAt: string;
}

export interface PublishedCatalogVersion {
  readonly catalogEntryId: string;
  readonly analysisVersionId: string;
  readonly predecessorAnalysisVersionId: string | null;
  readonly supersedeReason: string | null;
  readonly viewerProjection: ViewerProjection;
}

export interface CatalogPublisherOptions {
  readonly connection: SqliteConnectionPort;
  readonly artifactLifecycle: Pick<ArtifactLifecycleCoordinator, "verifyActive">;
  readonly viewerProjectionService?: ViewerProjectionService;
}

interface VerifiedArtifactSnapshot {
  readonly id: string;
  readonly sha256: string;
  readonly byteSize: number;
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  const normalizedLeft = sorted(left);
  const normalizedRight = sorted(right);
  return normalizedLeft.length === normalizedRight.length
    && normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

/**
 * Publishes the already-built catalog aggregate as one SQLite unit. Physical artifact
 * integrity is checked immediately before the transaction; the transaction rechecks the
 * exact linked set, activates geometry, validates the viewer projection, and swaps the
 * catalog pointer with compare-and-swap semantics.
 */
export class CatalogPublisher {
  private readonly analyses: AnalysisRepository;
  private readonly artifacts: ArtifactMetadataRepository;
  private readonly catalogs: CatalogRepository;
  private readonly education: EducationRepository;
  private readonly evidence: EvidenceRepository;
  private readonly geometry: GeometryRepository;
  private readonly viewer: ViewerProjectionService;

  constructor(private readonly options: CatalogPublisherOptions) {
    this.analyses = new AnalysisRepository(options.connection);
    this.artifacts = new ArtifactMetadataRepository(options.connection);
    this.catalogs = new CatalogRepository(options.connection);
    this.education = new EducationRepository(options.connection);
    this.evidence = new EvidenceRepository(options.connection);
    this.geometry = new GeometryRepository(options.connection);
    this.viewer = options.viewerProjectionService ?? new ViewerProjectionService(options.connection);
  }

  async publish(requested: PublishCatalogRequest): Promise<PublishedCatalogVersion> {
    const request = this.attachToExistingEntry(requested);
    const linkedArtifacts = this.artifacts.listByAnalysis(request.analysisVersionId);
    const verifiedArtifacts: VerifiedArtifactSnapshot[] = [];
    for (const aggregate of linkedArtifacts) {
      const verified = await this.options.artifactLifecycle.verifyActive(aggregate.artifact.id);
      verifiedArtifacts.push({
        id: verified.id,
        sha256: verified.sha256,
        byteSize: verified.byte_size,
      });
    }

    return this.options.connection.transaction("immediate", (transaction) =>
      this.publishInTransaction(request, verifiedArtifacts, transaction));
  }

  /**
   * A new analysis of a board that already has an entry (same normalized identity) is published as a new
   * version of that entry instead of creating a second one.
   */
  private attachToExistingEntry(request: PublishCatalogRequest): PublishCatalogRequest {
    const entry = this.catalogs.getEntry(request.catalogEntryId);
    if (entry === null || entry.active_analysis_version_id !== null) return request;
    const existing = findEntryForIdentity(this.options.connection, entry.applicability);
    if (existing === null || existing.entryId === request.catalogEntryId || existing.activeVersionId === null) return request;
    return {
      ...request,
      catalogEntryId: existing.entryId,
      expectedActiveAnalysisVersionId: existing.activeVersionId,
    };
  }

  private publishInTransaction(
    request: PublishCatalogRequest,
    verifiedArtifacts: readonly VerifiedArtifactSnapshot[],
    transaction: SqliteExecutorPort,
  ): PublishedCatalogVersion {
    const analysis = this.analyses.getById(request.analysisVersionId, transaction);
    if (analysis === null) {
      throw new CatalogPublicationError(
        "analysis_not_found",
        `Analysis ${request.analysisVersionId} was not found`,
      );
    }
    if (!["draft", "processing", "partial"].includes(analysis.analysis.status)) {
      throw new CatalogPublicationError(
        "analysis_not_publishable",
        `Analysis ${request.analysisVersionId} is not publishable from ${analysis.analysis.status}`,
      );
    }

    const evidenceIds = new Set(
      this.evidence.listClaims(request.analysisVersionId, transaction)
        .flatMap((claim) => claim.evidenceRecords.map((record) => record.id)),
    );
    // Reading contradictions in the same snapshot is intentional: publication binds the
    // viewer to the complete evidence projection, including visible unresolved uncertainty.
    this.evidence.listContradictions(request.analysisVersionId, transaction);
    this.assertGeometryEvidence(request.geometryRecord, evidenceIds);
    this.assertArtifactSnapshot(request, verifiedArtifacts, transaction);
    this.assertCompleteCards(request, transaction);

    const activeGeometry = this.geometry.activate(
      request.analysisVersionId,
      request.geometryRecord.id,
      transaction,
    );
    let keepActivePointer = false;
    const activeId = request.expectedActiveAnalysisVersionId;
    if (activeId !== null) {
      // The new version never displaces a stronger one: geometry, then components/cards, then newest.
      const active = this.catalogs.getVersion(activeId, transaction);
      const incoming = persistedStrength(transaction, request.analysisVersionId, request.publishedAt);
      if (active?.publishedAt != null) {
        keepActivePointer = compareStrength(incoming, strengthOfVersion(transaction, request.catalogEntryId, activeId, active.publishedAt)) < 0;
      }
    }
    const version = this.catalogs.publish({
      analysisVersionId: request.analysisVersionId,
      catalogEntryId: request.catalogEntryId,
      expectedActiveAnalysisVersionId: request.expectedActiveAnalysisVersionId,
      expectedGeometryRecordId: activeGeometry.id,
      publishedAt: request.publishedAt,
      keepActivePointer,
    }, transaction);

    // Build after the provisional publication so initial analyses acquire their catalog
    // entry inside this transaction. Any projection failure rolls back both changes.
    const viewerProjection = this.viewer.build(request, transaction);
    return this.result(version, viewerProjection);
  }

  private assertArtifactSnapshot(
    request: PublishCatalogRequest,
    verified: readonly VerifiedArtifactSnapshot[],
    transaction: SqliteExecutorPort,
  ): void {
    const current = this.artifacts.listByAnalysis(request.analysisVersionId, transaction);
    const verifiedById = new Map(verified.map((artifact) => [artifact.id, artifact]));
    if (!sameStrings(current.map((aggregate) => aggregate.artifact.id), verified.map((artifact) => artifact.id))) {
      throw new CatalogPublicationError(
        "artifact_set_changed",
        "The analysis artifact set changed after integrity verification",
      );
    }
    for (const aggregate of current) {
      const artifact = aggregate.artifact;
      const snapshot = verifiedById.get(artifact.id);
      if (artifact.state !== "active"
          || snapshot === undefined
          || snapshot.sha256 !== artifact.sha256
          || snapshot.byteSize !== artifact.byte_size) {
        throw new CatalogPublicationError(
          "artifact_set_changed",
          `Artifact ${artifact.id} is no longer the verified active artifact`,
        );
      }
    }

    const glbId = request.geometryRecord.active_glb_artifact?.id ?? null;
    if (glbId === null) return;
    const glb = current.find((aggregate) => aggregate.artifact.id === glbId);
    if (glb === undefined || !glb.links.some((link) =>
      link.analysis_version_id === request.analysisVersionId && link.role === "geometry_output")) {
      throw new CatalogPublicationError(
        "geometry_artifact_not_linked",
        "Rendered geometry requires a verified geometry_output artifact link for this analysis",
      );
    }
  }

  private assertGeometryEvidence(record: GeometryRecord, evidenceIds: ReadonlySet<string>): void {
    const projectedIds = [
      ...record.parts.flatMap((part) => part.evidence_ids),
      ...record.coverage.faces.front.evidence_ids,
      ...record.coverage.faces.rear.evidence_ids,
      ...record.accessories.flatMap((accessory) => accessory.evidence_ids),
    ];
    const missing = sorted([...new Set(projectedIds.filter((id) => !evidenceIds.has(id)))]);
    if (missing.length > 0) {
      throw new CatalogPublicationError(
        "invalid_evidence_projection",
        `Geometry references evidence outside the analysis: ${missing.join(", ")}`,
      );
    }
  }

  private assertCompleteCards(
    request: PublishCatalogRequest,
    transaction: SqliteExecutorPort,
  ): void {
    const persistedIds = this.education
      .listByAnalysis(request.analysisVersionId, request.locale, transaction)
      .map((card) => card.id);
    const projectedIds = request.educationalCards.map((projection: EducationalCardProjection) => projection.card.id);
    if (!sameStrings(persistedIds, projectedIds)) {
      throw new CatalogPublicationError(
        "incomplete_cards",
        "Viewer publication must include every persisted card for its locale exactly once",
      );
    }
  }

  private result(
    version: PersistedAnalysisVersion,
    viewerProjection: ViewerProjection,
  ): PublishedCatalogVersion {
    return {
      catalogEntryId: version.catalogEntryId!,
      analysisVersionId: version.id,
      predecessorAnalysisVersionId: version.predecessorId,
      supersedeReason: version.supersedeReason,
      viewerProjection,
    };
  }
}
