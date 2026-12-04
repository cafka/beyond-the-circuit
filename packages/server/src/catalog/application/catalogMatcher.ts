import {
  CATALOG_MATCH_REASON_CODES,
  CATALOG_SCHEMA_VERSION,
  CatalogMatchDecisionSchema,
  IDENTITY_DIMENSIONS,
  ViewerProjectionSchema,
  type ApplicabilityScope,
  type CatalogMatchDecision,
  type IdentityDimension,
  type TechnicalAttribute,
  type ViewerProjection,
} from "@btc/shared";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CatalogRepository,
  EvidenceRepository,
  GeometryRepository,
  SourceRepository,
  type EvidenceClaimAggregate,
} from "../infrastructure/sqlite";
import type { ArtifactStore, SqliteConnectionPort } from "../ports";
import {
  IDENTITY_VERIFICATION_RULES_VERSION,
  identityComparisonKey,
  normalizeIdentityForComparison,
  type PlannerIdentityScope,
  type VerifiedIdentityDimension,
} from "./identityVerifier";
import { ANALYSIS_INGESTION_RULES_VERSION } from "./analysisIngestor";

export const CATALOG_MATCHER_RULES_VERSION = "catalog-matcher/1.0" as const;

const IDENTITY_PATHS: Readonly<Record<IdentityDimension, TechnicalAttribute["path"]>> = {
  manufacturer: "identity.manufacturer",
  family: "identity.family",
  commercial_model: "identity.commercial_model",
  physical_variant: "identity.physical_variant",
  sku: "identity.sku",
  pcb_revision: "identity.pcb_revision",
  software_identifier: "identity.software_identifier",
};
const DISCRIMINATORS = ["physical_variant", "sku", "pcb_revision"] as const;
const IDENTITY_PATH_SET = new Set<string>(Object.values(IDENTITY_PATHS));

type MatchReasonCode = (typeof CATALOG_MATCH_REASON_CODES)[number];

export interface CatalogMatcherOptions {
  readonly now?: () => string;
  readonly nextId?: () => string;
  readonly readableSchemaVersions?: readonly string[];
  readonly readableRulesVersions?: readonly string[];
}

export interface CatalogMatchRequest {
  /** Identity of the new isolated analysis. It remains separate until this method returns reuse. */
  readonly requestedIdentity: PlannerIdentityScope;
  readonly catalogEntryId: string;
  /** Projection built by ViewerProjectionService for the candidate immutable catalog version. */
  readonly viewerProjection: ViewerProjection;
}

export type CatalogMatchOutcome =
  | { readonly outcome: "reuse"; readonly decision: CatalogMatchDecision }
  | { readonly outcome: "miss"; readonly decision: CatalogMatchDecision }
  | { readonly outcome: "invalidated"; readonly decision: CatalogMatchDecision };

interface CatalogIdentityValue {
  readonly value: string | null;
  readonly normalized: string | null;
  readonly officiallyVerified: boolean;
}

interface Snapshot {
  readonly entry: NonNullable<ReturnType<CatalogRepository["getEntry"]>>;
  readonly version: NonNullable<ReturnType<CatalogRepository["getVersion"]>>;
  readonly claims: readonly EvidenceClaimAggregate[];
  readonly contradictions: ReturnType<EvidenceRepository["listContradictions"]>;
  readonly sources: ReturnType<SourceRepository["listByAnalysis"]>;
  readonly geometry: NonNullable<ReturnType<GeometryRepository["getActiveByAnalysis"]>> | null;
}

function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function normalized(value: string | null): string | null {
  return value === null ? null : normalizeIdentityForComparison(value);
}

function scopeValueMatches(left: string | null, right: string | null): boolean {
  return left !== null && right !== null && normalized(left) === normalized(right);
}

/** Null never means an explicit wildcard for automatic reuse. */
function scopeExplicitlyEncompasses(container: ApplicabilityScope, requested: ApplicabilityScope): boolean {
  return IDENTITY_DIMENSIONS.every((dimension) => {
    const expected = requested[dimension];
    const available = container[dimension];
    if (expected === null && available === null) return true;
    return scopeValueMatches(available, expected);
  });
}

function intervalIsReadableAndCurrent(scope: ApplicabilityScope, now: string): boolean {
  const instant = Date.parse(now);
  if (!Number.isFinite(instant)) return false;
  const start = scope.valid_from === null ? null : Date.parse(scope.valid_from);
  const end = scope.valid_to === null ? null : Date.parse(scope.valid_to);
  if (start !== null && !Number.isFinite(start)) return false;
  if (end !== null && !Number.isFinite(end)) return false;
  return (start === null || start <= instant) && (end === null || instant <= end);
}

function requestedDimension(identity: PlannerIdentityScope, dimension: IdentityDimension): VerifiedIdentityDimension {
  const value = identity.dimensions.find((candidate) => candidate.dimension === dimension);
  if (value === undefined) throw new TypeError(`Requested identity omits ${dimension}`);
  return value;
}

function projectionEvidenceIds(projection: ViewerProjection): Set<string> {
  const ids = new Set<string>();
  for (const mapping of projection.mappings) for (const id of mapping.evidence_ids) ids.add(id);
  for (const component of projection.components) for (const id of component.evidence_ids) ids.add(id);
  for (const accessory of projection.accessory_roots) for (const id of accessory.evidence_ids) ids.add(id);
  for (const face of [projection.coverage.faces.front, projection.coverage.faces.rear]) {
    for (const id of face.evidence_ids) ids.add(id);
  }
  for (const card of projection.cards) {
    for (const section of [
      card.sections.officially_verified,
      card.sections.nonofficially_supported,
      card.sections.inferred,
      card.sections.contradictions,
    ]) {
      for (const item of section) for (const id of item.evidence_ids) ids.add(id);
    }
  }
  return ids;
}

function mappingFingerprint(projection: ViewerProjection): string[] {
  return projection.mappings
    .filter((mapping) => mapping.selectable)
    .map((mapping) => [
      mapping.id,
      mapping.component_id,
      mapping.geometry_part_id,
      mapping.glb_node_name,
      mapping.face,
      ...sortedUnique(mapping.evidence_ids),
    ].join("\u0000"))
    .sort();
}

function persistedMappingFingerprint(snapshot: Snapshot): string[] {
  return (snapshot.geometry?.mappings ?? [])
    .filter((mapping) => mapping.selectable)
    .map((mapping) => [
      mapping.id,
      mapping.component_id,
      mapping.geometry_part_id,
      mapping.glb_node_name,
      mapping.face,
      ...sortedUnique(mapping.evidence_ids),
    ].join("\u0000"))
    .sort();
}

/**
 * Conservative repository-backed catalog reuse decision. The matcher never discovers candidates:
 * orchestration supplies one catalog entry and receives a miss, reuse, or invalidation record.
 */
export class CatalogMatcher {
  private readonly analyses: AnalysisRepository;
  private readonly artifacts: ArtifactMetadataRepository;
  private readonly catalogs: CatalogRepository;
  private readonly evidence: EvidenceRepository;
  private readonly geometry: GeometryRepository;
  private readonly sources: SourceRepository;
  private readonly now: () => string;
  private readonly nextId: () => string;
  private readonly readableSchemas: ReadonlySet<string>;
  private readonly readableRules: ReadonlySet<string>;

  constructor(
    private readonly connection: SqliteConnectionPort,
    private readonly artifactStore: ArtifactStore,
    options: CatalogMatcherOptions = {},
  ) {
    this.analyses = new AnalysisRepository(connection);
    this.artifacts = new ArtifactMetadataRepository(connection);
    this.catalogs = new CatalogRepository(connection);
    this.evidence = new EvidenceRepository(connection);
    this.geometry = new GeometryRepository(connection);
    this.sources = new SourceRepository(connection);
    this.now = options.now ?? (() => new Date().toISOString());
    this.nextId = options.nextId ?? (() => crypto.randomUUID());
    this.readableSchemas = new Set(options.readableSchemaVersions ?? [CATALOG_SCHEMA_VERSION]);
    this.readableRules = new Set(options.readableRulesVersions ?? [
      ANALYSIS_INGESTION_RULES_VERSION,
      IDENTITY_VERIFICATION_RULES_VERSION,
      CATALOG_MATCHER_RULES_VERSION,
    ]);
  }

  async match(request: CatalogMatchRequest): Promise<CatalogMatchOutcome> {
    const missReasons = new Set<MatchReasonCode>();
    const invalidationReasons = new Set<MatchReasonCode>();
    const comparedAttributes: CatalogMatchDecision["compared_attributes"][number][] = [];
    const decidedAt = this.now();
    const isolated = this.analyses.getById(request.requestedIdentity.analysis_version_id);
    if (isolated === null || isolated.analysis.catalog_entry_id !== null) {
      missReasons.add("active_analysis_missing");
    }

    const entry = this.catalogs.getEntry(request.catalogEntryId);
    if (entry === null || entry.active_analysis_version_id === null) {
      missReasons.add(entry === null ? "catalog_entry_missing" : "active_analysis_missing");
      return this.finish(request, null, null, comparedAttributes, missReasons, invalidationReasons, [], [], decidedAt);
    }
    const version = this.catalogs.getVersion(entry.active_analysis_version_id);
    if (version === null || version.status !== "published" || version.catalogEntryId !== entry.id) {
      missReasons.add("active_analysis_missing");
      return this.finish(request, entry.id, entry.active_analysis_version_id, comparedAttributes, missReasons, invalidationReasons, [], [], decidedAt);
    }

    const snapshot: Snapshot = {
      entry,
      version,
      claims: this.evidence.listClaims(version.id),
      contradictions: this.evidence.listContradictions(version.id),
      sources: this.sources.listByAnalysis(version.id),
      geometry: this.geometry.getActiveByAnalysis(version.id),
    };
    const sourceById = new Map(snapshot.sources.map((aggregate) => [aggregate.source.id, aggregate]));

    if (!this.readableSchemas.has(request.requestedIdentity.schema_version)
        || !this.readableSchemas.has(entry.schema_version)
        || !this.readableSchemas.has(version.schemaVersion)) {
      missReasons.add("schema_incompatible");
    }
    if (!this.readableRules.has(request.requestedIdentity.rules_version)
        || !this.readableRules.has(version.rulesVersion)) {
      missReasons.add("rules_incompatible");
    }
    if (!intervalIsReadableAndCurrent(entry.applicability, decidedAt)) {
      invalidationReasons.add("applicability_expired");
    }
    if (!scopeExplicitlyEncompasses(entry.applicability, request.requestedIdentity.applicability)) {
      missReasons.add("applicability_mismatch");
      for (const dimension of DISCRIMINATORS) {
        const requestedValue = request.requestedIdentity.applicability[dimension];
        const catalogValue = entry.applicability[dimension];
        if ((requestedValue === null) !== (catalogValue === null)) {
          missReasons.add(dimension === "pcb_revision"
            ? "unknown_revision"
            : dimension === "physical_variant" ? "unknown_variant" : "unknown_sku");
        }
      }
    }

    const boardIds = new Set(
      (this.analyses.getById(version.id)?.entities ?? [])
        .filter((entity) => entity.kind === "board" && entity.parent_id === null)
        .map((entity) => entity.id),
    );
    const catalogIdentity = new Map<IdentityDimension, CatalogIdentityValue>();
    for (const dimension of IDENTITY_DIMENSIONS) {
      const path = IDENTITY_PATHS[dimension];
      const candidates = snapshot.claims.filter((claim) => (
        boardIds.has(claim.attribute.entity_id)
        && claim.attribute.path === path
        && claim.attribute.state === "officially_verified"
        && typeof claim.attribute.value === "string"
      ));
      const valid = candidates.filter((claim) => claim.evidenceRecords.some((record) => {
        if (record.polarity !== "supports" || record.source_id === null) return false;
        const source = sourceById.get(record.source_id)?.source;
        return source !== undefined
          && source.official
          && source.accessed_at !== null
          && source.retrieval_result === "ok"
          && scopeExplicitlyEncompasses(source.applicability, request.requestedIdentity.applicability)
          && intervalIsReadableAndCurrent(source.applicability, decidedAt);
      }));
      // Same equivalence key as the verifier: a model with or without a leading manufacturer name is the same model.
      const manufacturerNames = [
        catalogIdentity.get("manufacturer")?.value ?? null,
        requestedDimension(request.requestedIdentity, "manufacturer").value,
      ].filter((name): name is string => name !== null);
      const values = sortedUnique(valid.map((claim) =>
        identityComparisonKey(dimension, claim.attribute.value as string, {}, manufacturerNames)));
      catalogIdentity.set(dimension, {
        value: values.length === 1 ? valid[0]!.attribute.value as string : null,
        normalized: values.length === 1 ? values[0]! : null,
        officiallyVerified: values.length === 1,
      });

      const requested = requestedDimension(request.requestedIdentity, dimension);
      const catalog = catalogIdentity.get(dimension)!;
      // Normalization is idempotent, so verifier keys and raw spellings compare on the same footing.
      const requestedValue = normalized(requested.comparison_value ?? requested.value);
      const compatible = requestedValue === null && catalog.normalized === null
        ? true
        : requestedValue !== null && catalog.normalized !== null && requestedValue === catalog.normalized;
      comparedAttributes.push({
        path,
        requested_value: requestedValue,
        catalog_value: catalog.normalized,
        officially_verified: requested.state === "officially_verified" && catalog.officiallyVerified,
        compatible,
      });
    }

    for (const [dimension, reason] of [
      ["manufacturer", "manufacturer_not_verified"],
      ["commercial_model", "commercial_model_not_verified"],
    ] as const) {
      const requested = requestedDimension(request.requestedIdentity, dimension);
      const catalog = catalogIdentity.get(dimension)!;
      if (requested.state !== "officially_verified" || requested.comparison_value === null) missReasons.add(reason);
      if (!catalog.officiallyVerified) missReasons.add(reason);
    }

    const manufacturer = comparedAttributes.find((attribute) => attribute.path === IDENTITY_PATHS.manufacturer)!;
    const model = comparedAttributes.find((attribute) => attribute.path === IDENTITY_PATHS.commercial_model)!;
    if (!manufacturer.compatible || !model.compatible) {
      missReasons.add("identity_mismatch");
      if (model.requested_value !== null && model.catalog_value !== null
          && (model.requested_value.includes(model.catalog_value) || model.catalog_value.includes(model.requested_value))) {
        missReasons.add("partial_name_only");
      }
      const family = comparedAttributes.find((attribute) => attribute.path === IDENTITY_PATHS.family)!;
      if (family.requested_value !== null && family.compatible) missReasons.add("family_only");
    }
    for (const dimension of DISCRIMINATORS) {
      const compared = comparedAttributes.find((attribute) => attribute.path === IDENTITY_PATHS[dimension])!;
      if (!compared.compatible) {
        missReasons.add("identity_mismatch");
        if (compared.requested_value === null || compared.catalog_value === null) {
          missReasons.add(dimension === "pcb_revision"
            ? "unknown_revision"
            : dimension === "physical_variant" ? "unknown_variant" : "unknown_sku");
        }
      }
    }

    const parsedProjection = ViewerProjectionSchema.safeParse(request.viewerProjection);
    if (!parsedProjection.success
        || request.viewerProjection.catalog_entry_id !== entry.id
        || request.viewerProjection.analysis_version_id !== version.id
        || request.viewerProjection.schema_version !== version.schemaVersion
        || snapshot.geometry === null
        || request.viewerProjection.geometry_record_id !== snapshot.geometry.id
        || JSON.stringify(mappingFingerprint(request.viewerProjection)) !== JSON.stringify(persistedMappingFingerprint(snapshot))) {
      invalidationReasons.add("projection_invalid");
    }

    const reusableSources = snapshot.sources.filter((aggregate) => (
      aggregate.source.accessed_at !== null
      && aggregate.source.retrieval_result === "ok"
      && scopeExplicitlyEncompasses(aggregate.source.applicability, request.requestedIdentity.applicability)
      && intervalIsReadableAndCurrent(aggregate.source.applicability, decidedAt)
      && aggregate.attempts.some((attempt) => attempt.result === "ok")
    ));
    for (const aggregate of snapshot.sources) {
      if (aggregate.source.retrieval_result === "ok"
          && !intervalIsReadableAndCurrent(aggregate.source.applicability, decidedAt)) {
        invalidationReasons.add("applicability_expired");
        invalidationReasons.add("source_not_reusable");
      }
    }

    const artifactIds = new Set<string>();
    for (const aggregate of reusableSources) {
      for (const attempt of aggregate.attempts) {
        if (attempt.result === "ok" && attempt.artifact_id !== null) artifactIds.add(attempt.artifact_id);
      }
    }
    if (request.viewerProjection.glb_artifact !== null) artifactIds.add(request.viewerProjection.glb_artifact.id);
    if (snapshot.geometry?.activeGlbArtifactId !== request.viewerProjection.glb_artifact?.id) {
      invalidationReasons.add("projection_invalid");
    }

    const reusableArtifacts: string[] = [];
    for (const artifactId of artifactIds) {
      const artifact = this.artifacts.getById(artifactId);
      if (artifact === null) {
        invalidationReasons.add("artifact_missing");
        invalidationReasons.add("artifact_integrity_failed");
        continue;
      }
      if (artifact.state !== "active") {
        invalidationReasons.add("artifact_inactive");
        invalidationReasons.add("artifact_integrity_failed");
        continue;
      }
      const projectionReference = request.viewerProjection.glb_artifact?.id === artifact.id
        ? request.viewerProjection.glb_artifact
        : null;
      if (projectionReference !== null
          && (projectionReference.checksum !== artifact.sha256
            || projectionReference.media_type !== artifact.media_type)) {
        invalidationReasons.add("checksum_changed");
        invalidationReasons.add("artifact_integrity_failed");
        continue;
      }
      const integrity = await this.artifactStore.verify(artifact.store_key, {
        sha256: artifact.sha256,
        byteSize: artifact.byte_size,
      });
      if (integrity.status !== "valid") {
        if (integrity.status === "missing") invalidationReasons.add("artifact_missing");
        else invalidationReasons.add("checksum_changed");
        invalidationReasons.add("artifact_integrity_failed");
        continue;
      }
      reusableArtifacts.push(artifact.id);
    }

    const relevantEvidence = projectionEvidenceIds(request.viewerProjection);
    const reusableSourceIds = new Set(reusableSources.map((aggregate) => aggregate.source.id));
    for (const claim of snapshot.claims) {
      for (const record of claim.evidenceRecords) {
        if ((record.source_id !== null && reusableSourceIds.has(record.source_id))
            || (record.artifact_id !== null && artifactIds.has(record.artifact_id))) {
          relevantEvidence.add(record.id);
        }
      }
    }
    const relevantAttributeIds = new Set(snapshot.claims
      .filter((claim) => claim.evidenceRecords.some((record) => relevantEvidence.has(record.id)))
      .map((claim) => claim.attribute.id));
    if (snapshot.contradictions.some((contradiction) => (
      contradiction.status === "unresolved"
      && (IDENTITY_PATH_SET.has(contradiction.affected_path)
        || contradiction.claim_evidence_ids.some((id) => relevantEvidence.has(id))
        || contradiction.affected_attribute_ids.some((id) => relevantAttributeIds.has(id)))
    ))) {
      invalidationReasons.add("unresolved_contradiction");
    }

    const currentEntry = this.catalogs.getEntry(entry.id);
    const currentVersion = this.catalogs.getVersion(version.id);
    if (currentEntry?.active_analysis_version_id !== version.id
        || currentVersion?.status !== "published") {
      invalidationReasons.add("projection_invalid");
    }
    for (const artifactId of reusableArtifacts) {
      const current = this.artifacts.getById(artifactId);
      if (current?.state !== "active") {
        invalidationReasons.add("artifact_inactive");
        invalidationReasons.add("artifact_integrity_failed");
      }
    }

    return this.finish(
      request,
      entry.id,
      version.id,
      comparedAttributes,
      missReasons,
      invalidationReasons,
      reusableSources.map((aggregate) => aggregate.source.id),
      reusableArtifacts,
      decidedAt,
    );
  }

  private finish(
    request: CatalogMatchRequest,
    catalogEntryId: string | null,
    catalogAnalysisVersionId: string | null,
    comparedAttributes: CatalogMatchDecision["compared_attributes"],
    missReasons: ReadonlySet<MatchReasonCode>,
    invalidationReasons: ReadonlySet<MatchReasonCode>,
    sourceIds: readonly string[],
    artifactIds: readonly string[],
    decidedAt: string,
  ): CatalogMatchOutcome {
    const outcome = missReasons.size > 0 ? "miss" : invalidationReasons.size > 0 ? "invalidated" : "reuse";
    const reasonCodes = outcome === "reuse"
      ? ["verified_identity_match" as const]
      : sortedUnique([...missReasons, ...invalidationReasons]);
    const decision = CatalogMatchDecisionSchema.parse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: this.nextId(),
      isolated_analysis_version_id: request.requestedIdentity.analysis_version_id,
      catalog_entry_id: catalogEntryId,
      catalog_analysis_version_id: catalogAnalysisVersionId,
      result: outcome === "reuse" ? "accepted" : outcome === "invalidated" ? "invalidated" : "rejected",
      reason_codes: reasonCodes,
      compared_attributes: comparedAttributes,
      reused_source_ids: outcome === "reuse" ? sortedUnique(sourceIds) : [],
      reused_artifact_ids: outcome === "reuse" ? sortedUnique(artifactIds) : [],
      decided_at: decidedAt,
    });
    return { outcome, decision } as CatalogMatchOutcome;
  }
}
