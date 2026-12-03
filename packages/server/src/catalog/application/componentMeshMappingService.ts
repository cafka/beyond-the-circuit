import {
  GeometryRecordSchema,
  KeyComponentManifestSchema,
  type ApplicabilityScope,
  type BoardFace,
  type ComponentMeshMapping,
  type EntityRecord,
  type GeometryEntityKind,
  type GeometryRecord,
  type GeometryRepresentation,
  type KeyComponentManifest,
  type SourceRecord,
  type TechnicalAttribute,
} from "@btc/shared";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../ports";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  EvidenceRepository,
  GeometryRepository,
  SourceRepository,
  type EvidenceClaimAggregate,
  type GeometryPersistenceAggregate,
} from "../infrastructure/sqlite";
import type { GlbValidationResult } from "./glbValidator";
import type {
  PartialGeometryManifest,
  PartialGeometryManifestEntry,
} from "../domain/partialGeometryBuilder";

export const COMPONENT_MAPPING_RULE_VERSION = "component-mapping/1.0" as const;

export interface GeometryNodeManifestEntry {
  readonly geometry_part_id: string;
  readonly entity_id: string;
  readonly entity_kind: GeometryEntityKind;
  readonly face: BoardFace | null;
  readonly representation: GeometryRepresentation;
  readonly node_name: string;
  readonly evidence_ids: readonly string[];
  readonly selectable: boolean;
}

/** Versioned converter/CAD hand-off. Board and component names remain data. */
export interface GeometryNodeManifest {
  readonly schema_version: KeyComponentManifest["schema_version"];
  readonly id: string;
  readonly version: number;
  readonly geometry_record_id: string;
  readonly entries: readonly GeometryNodeManifestEntry[];
}

export type ComponentMappingGeometryManifest = GeometryNodeManifest | PartialGeometryManifest;

type SuccessfulGlbValidation = Extract<GlbValidationResult, { readonly ok: true }>;

export interface PersistComponentMappingsRequest {
  readonly keyComponentManifest: KeyComponentManifest;
  readonly boardEntityId: string;
  readonly geometryRecord: GeometryRecord;
  readonly geometryManifest: ComponentMappingGeometryManifest;
  readonly glbValidation: GlbValidationResult;
  readonly createdAt: string;
}

export type ComponentMappingErrorCode =
  | "invalid_manifest"
  | "analysis_not_found"
  | "board_identity_mismatch"
  | "component_identity_mismatch"
  | "component_ownership_mismatch"
  | "geometry_manifest_mismatch"
  | "inactive_geometry"
  | "duplicate_node"
  | "unmapped_selectable_component"
  | "mapping_not_unique"
  | "cross_face_mapping"
  | "accessory_substitution"
  | "evidence_missing"
  | "position_evidence_invalid"
  | "official_evidence_missing";

export class ComponentMappingError extends Error {
  constructor(
    readonly code: ComponentMappingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ComponentMappingError";
  }
}

interface NormalizedGeometryManifest {
  readonly id: string;
  readonly version: number;
  readonly schemaVersion: KeyComponentManifest["schema_version"];
  readonly geometryRecordId: string;
  readonly entries: readonly GeometryNodeManifestEntry[];
}

interface IndexedEvidence {
  readonly claim: EvidenceClaimAggregate;
  readonly evidenceId: string;
}

function clean(value: string, label: string): string {
  const result = value.trim();
  if (result.length === 0) throw new ComponentMappingError("invalid_manifest", `${label} must not be empty`);
  return result;
}

/** Stable identifier supplied to GlbValidator as provenance.mappingManifestId. */
export function geometryMappingManifestId(manifest: ComponentMappingGeometryManifest): string {
  if ("id" in manifest) return clean(manifest.id, "geometry manifest id");
  return `partial:${clean(manifest.geometry_record_id, "geometry record id")}:${clean(manifest.rule_version, "partial geometry rule version")}`;
}

function normalizeGeometryManifest(manifest: ComponentMappingGeometryManifest): NormalizedGeometryManifest {
  const id = geometryMappingManifestId(manifest);
  const version = "version" in manifest ? manifest.version : 1;
  if (!Number.isSafeInteger(version) || version <= 0) {
    throw new ComponentMappingError("invalid_manifest", "Geometry manifest version must be a positive integer");
  }
  const entries = manifest.entries.map((entry): GeometryNodeManifestEntry => ({
    geometry_part_id: clean(entry.geometry_part_id, "geometry part id"),
    entity_id: clean(entry.entity_id, "geometry entity id"),
    entity_kind: entry.entity_kind,
    face: entry.face,
    representation: entry.representation,
    node_name: clean(entry.node_name, "geometry node name"),
    evidence_ids: [...entry.evidence_ids],
    selectable: entry.selectable,
  }));
  return {
    id,
    version,
    schemaVersion: manifest.schema_version,
    geometryRecordId: clean(manifest.geometry_record_id, "geometry record id"),
    entries,
  };
}

function scopeSupports(actual: ApplicabilityScope, required: ApplicabilityScope): boolean {
  for (const field of [
    "manufacturer",
    "family",
    "commercial_model",
    "physical_variant",
    "sku",
    "pcb_revision",
    "software_identifier",
  ] as const) {
    if (required[field] !== null && actual[field] !== required[field]) return false;
  }
  if (required.valid_from !== null
      && (actual.valid_from === null || actual.valid_from > required.valid_from)) return false;
  if (required.valid_to !== null
      && (actual.valid_to === null || actual.valid_to < required.valid_to)) return false;
  return true;
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

function requireEntity(entities: ReadonlyMap<string, EntityRecord>, id: string): EntityRecord {
  const entity = entities.get(id);
  if (entity === undefined) {
    throw new ComponentMappingError("component_identity_mismatch", `Entity ${id} is absent from the analysis`);
  }
  return entity;
}

function evidenceIndex(claims: readonly EvidenceClaimAggregate[]): ReadonlyMap<string, IndexedEvidence> {
  const index = new Map<string, IndexedEvidence>();
  for (const claim of claims) {
    for (const evidence of claim.evidenceRecords) {
      if (index.has(evidence.id)) {
        throw new ComponentMappingError("evidence_missing", `Evidence ${evidence.id} is not unique`);
      }
      index.set(evidence.id, { claim, evidenceId: evidence.id });
    }
  }
  return index;
}

function isAdmissiblePosition(attribute: TechnicalAttribute): boolean {
  return attribute.value !== null
    && (attribute.state === "officially_verified"
      || attribute.state === "nonofficially_supported"
      || attribute.state === "inferred");
}

export class ComponentMeshMappingService {
  private readonly analyses: AnalysisRepository;
  private readonly artifacts: ArtifactMetadataRepository;
  private readonly evidence: EvidenceRepository;
  private readonly geometry: GeometryRepository;
  private readonly sources: SourceRepository;

  constructor(private readonly connection: SqliteConnectionPort) {
    this.analyses = new AnalysisRepository(connection);
    this.artifacts = new ArtifactMetadataRepository(connection);
    this.evidence = new EvidenceRepository(connection);
    this.geometry = new GeometryRepository(connection);
    this.sources = new SourceRepository(connection);
  }

  persist(request: PersistComponentMappingsRequest): GeometryPersistenceAggregate {
    return this.connection.transaction("immediate", (transaction) => this.persistInTransaction(request, transaction));
  }

  private persistInTransaction(
    request: PersistComponentMappingsRequest,
    transaction: SqliteExecutorPort,
  ): GeometryPersistenceAggregate {
    let keyManifest: KeyComponentManifest;
    let geometryRecord: GeometryRecord;
    try {
      keyManifest = KeyComponentManifestSchema.parse(request.keyComponentManifest);
      geometryRecord = GeometryRecordSchema.parse(request.geometryRecord);
    } catch (error) {
      throw new ComponentMappingError(
        "invalid_manifest",
        error instanceof Error ? error.message : "Manifest validation failed",
      );
    }
    const nodeManifest = normalizeGeometryManifest(request.geometryManifest);
    if (nodeManifest.schemaVersion !== keyManifest.schema_version
        || nodeManifest.schemaVersion !== geometryRecord.schema_version
        || nodeManifest.geometryRecordId !== geometryRecord.id) {
      throw new ComponentMappingError(
        "geometry_manifest_mismatch",
        "Geometry manifest schema and record identity must match the geometry record",
      );
    }

    const analysis = this.analyses.getById(geometryRecord.analysis_version_id, transaction);
    if (analysis === null) {
      throw new ComponentMappingError("analysis_not_found", `Analysis ${geometryRecord.analysis_version_id} was not found`);
    }
    const entities = new Map(analysis.entities.map((entity) => [entity.id, entity]));
    const board = entities.get(request.boardEntityId);
    if (board === undefined || board.kind !== "board" || board.parent_id !== null) {
      throw new ComponentMappingError("board_identity_mismatch", "Mapping owner must be the analysis board entity");
    }

    for (const entry of keyManifest.entries) {
      const component = requireEntity(entities, entry.component_id);
      if (component.kind === "accessory") {
        throw new ComponentMappingError("accessory_substitution", `Accessory ${component.id} cannot satisfy a component manifest`);
      }
      if (component.kind !== "component"
          || component.stable_key !== entry.stable_key
          || component.label !== entry.official_name) {
        throw new ComponentMappingError(
          "component_identity_mismatch",
          `Manifest entry ${entry.component_id} does not match its persisted component identity`,
        );
      }
      if (component.parent_id !== board.id) {
        throw new ComponentMappingError(
          "component_ownership_mismatch",
          `Component ${component.id} is not owned by board ${board.id}`,
        );
      }
    }

    const selectableEntries = nodeManifest.entries.filter((entry) => entry.selectable);
    const nodeNames = selectableEntries.map((entry) => entry.node_name);
    if (!unique(nodeNames)) {
      throw new ComponentMappingError("duplicate_node", "Selectable mappings must use distinct geometry nodes");
    }
    const manifestComponentIds = new Set(keyManifest.entries.map((entry) => entry.component_id));
    const extraSelectable = selectableEntries.find((entry) => !manifestComponentIds.has(entry.entity_id));
    if (extraSelectable !== undefined) {
      if (extraSelectable.entity_kind === "accessory") {
        throw new ComponentMappingError("accessory_substitution", "Accessory geometry cannot satisfy onboard component coverage");
      }
      throw new ComponentMappingError(
        "unmapped_selectable_component",
        `Selectable component ${extraSelectable.entity_id} is absent from the key-component manifest`,
      );
    }

    const validation = this.requireActiveValidation(request.glbValidation, nodeManifest, transaction);
    const claims = this.evidence.listClaims(geometryRecord.analysis_version_id, transaction);
    const claimsByComponent = new Map<string, EvidenceClaimAggregate[]>();
    for (const claim of claims) {
      const group = claimsByComponent.get(claim.attribute.entity_id) ?? [];
      group.push(claim);
      claimsByComponent.set(claim.attribute.entity_id, group);
    }
    const indexedEvidence = evidenceIndex(claims);
    const partsById = new Map(geometryRecord.parts.map((part) => [part.id, part]));
    const mappings: ComponentMeshMapping[] = [];

    for (const manifestEntry of keyManifest.entries) {
      const candidates = selectableEntries.filter((entry) => entry.entity_id === manifestEntry.component_id);
      if (candidates.length !== 1) {
        throw new ComponentMappingError(
          candidates.length === 0 ? "unmapped_selectable_component" : "mapping_not_unique",
          `Component ${manifestEntry.component_id} must resolve to exactly one selectable manifest entry`,
        );
      }
      const candidate = candidates[0]!;
      if (candidate.entity_kind === "accessory") {
        throw new ComponentMappingError("accessory_substitution", "Accessory geometry cannot replace an onboard component");
      }
      if (candidate.entity_kind !== "component") {
        throw new ComponentMappingError("component_identity_mismatch", "Selectable mapping must target a component entity");
      }
      if (candidate.face === null
          || (manifestEntry.required_face !== "either" && candidate.face !== manifestEntry.required_face)) {
        throw new ComponentMappingError("cross_face_mapping", `Component ${candidate.entity_id} is mapped to the wrong board face`);
      }
      if (candidate.representation === "unavailable") {
        throw new ComponentMappingError("inactive_geometry", `Component ${candidate.entity_id} has unavailable geometry`);
      }

      const part = partsById.get(candidate.geometry_part_id);
      if (part === undefined
          || part.entity_kind !== "component"
          || part.entity_id !== candidate.entity_id
          || part.node_name !== candidate.node_name) {
        throw new ComponentMappingError(
          "geometry_manifest_mismatch",
          `Mapping for ${candidate.entity_id} does not resolve its component geometry part and node`,
        );
      }
      if (part.face !== candidate.face) {
        throw new ComponentMappingError("cross_face_mapping", `Geometry part ${part.id} belongs to another face`);
      }
      if (part.representation === "unavailable") {
        throw new ComponentMappingError("inactive_geometry", `Geometry part ${part.id} is unavailable`);
      }
      if (candidate.evidence_ids.length === 0 || !unique(candidate.evidence_ids)
          || !sameSet(candidate.evidence_ids, part.evidence_ids)) {
        throw new ComponentMappingError(
          "evidence_missing",
          `Mapping ${candidate.entity_id} must retain the geometry part evidence links`,
        );
      }

      const componentClaims = claimsByComponent.get(candidate.entity_id) ?? [];
      const positionEvidenceIds = this.validatePositionEvidence(
        candidate.entity_id,
        candidate.evidence_ids,
        componentClaims,
        indexedEvidence,
      );
      const officialEvidenceIds = this.validateOfficialIdentityEvidence(
        manifestEntry,
        componentClaims,
        transaction,
      );
      const mappingEvidenceIds = [...new Set([
        ...candidate.evidence_ids,
        ...positionEvidenceIds,
        ...officialEvidenceIds,
      ])].sort();
      mappings.push({
        schema_version: geometryRecord.schema_version,
        id: `mapping:${keyManifest.id}:v${keyManifest.version}:${candidate.entity_id}`,
        component_id: candidate.entity_id,
        entity_kind: "component",
        geometry_part_id: candidate.geometry_part_id,
        glb_node_name: candidate.node_name,
        face: candidate.face,
        evidence_ids: mappingEvidenceIds,
        selectable: true,
      });
    }

    if (mappings.length !== selectableEntries.length || validation.metadata.mappingCount !== mappings.length) {
      throw new ComponentMappingError(
        "unmapped_selectable_component",
        "Every GLB-validated selectable component must produce one persisted mapping",
      );
    }

    return this.geometry.save({
      schemaVersion: geometryRecord.schema_version,
      id: geometryRecord.id,
      analysisVersionId: geometryRecord.analysis_version_id,
      version: geometryRecord.version,
      cadStatus: geometryRecord.cad_status,
      sourceKind: geometryRecord.source_kind,
      coverageState: geometryRecord.coverage_state,
      activeGlbArtifactId: validation.activeArtifact.id,
      status: "validated",
      createdAt: request.createdAt,
      parts: geometryRecord.parts,
      mappings,
    }, transaction);
  }

  private requireActiveValidation(
    result: GlbValidationResult,
    manifest: NormalizedGeometryManifest,
    transaction: SqliteExecutorPort,
  ): SuccessfulGlbValidation {
    if (!result.ok
        || result.provenance.result !== "validated"
        || result.provenance.mappingManifestId !== manifest.id) {
      throw new ComponentMappingError("inactive_geometry", "Geometry requires a successful matching GLB validation");
    }
    const artifact = this.artifacts.getById(result.activeArtifact.id, transaction);
    if (artifact === null
        || artifact.state !== "active"
        || artifact.media_type !== "model/gltf-binary"
        || artifact.sha256 !== result.activeArtifact.checksum
        || result.metadata.artifactId !== artifact.id) {
      throw new ComponentMappingError("inactive_geometry", "Mapped GLB artifact is not integrity-active");
    }
    return result;
  }

  private validatePositionEvidence(
    componentId: string,
    linkedEvidenceIds: readonly string[],
    claims: readonly EvidenceClaimAggregate[],
    indexedEvidence: ReadonlyMap<string, IndexedEvidence>,
  ): string[] {
    for (const evidenceId of linkedEvidenceIds) {
      const indexed = indexedEvidence.get(evidenceId);
      if (indexed === undefined || indexed.claim.attribute.entity_id !== componentId) {
        throw new ComponentMappingError("evidence_missing", `Evidence ${evidenceId} is missing or belongs to another entity`);
      }
      if (!isAdmissiblePosition(indexed.claim.attribute)) {
        const code = indexed.claim.attribute.path === "position.x" || indexed.claim.attribute.path === "position.y"
          ? "position_evidence_invalid"
          : "evidence_missing";
        throw new ComponentMappingError(code, `Evidence ${evidenceId} is unknown, contradicted, or otherwise inadmissible`);
      }
      const record = indexed.claim.evidenceRecords.find((evidence) => evidence.id === indexed.evidenceId);
      if (record?.polarity !== "supports") {
        throw new ComponentMappingError("evidence_missing", `Evidence ${evidenceId} does not support the mapped geometry`);
      }
    }

    const result: string[] = [];
    for (const path of ["position.x", "position.y"] as const) {
      const claim = claims.find((candidate) => candidate.attribute.path === path);
      if (claim === undefined || !isAdmissiblePosition(claim.attribute)) {
        throw new ComponentMappingError(
          "position_evidence_invalid",
          `Component ${componentId} requires non-unknown, non-contradicted ${path} evidence`,
        );
      }
      const supporting = claim.evidenceRecords
        .filter((record) => record.polarity === "supports" && linkedEvidenceIds.includes(record.id))
        .map((record) => record.id);
      if (supporting.length === 0) {
        throw new ComponentMappingError(
          "position_evidence_invalid",
          `Component ${componentId} mapping does not link its ${path} evidence`,
        );
      }
      result.push(...supporting);
    }
    return result;
  }

  private validateOfficialIdentityEvidence(
    manifestEntry: KeyComponentManifest["entries"][number],
    claims: readonly EvidenceClaimAggregate[],
    transaction: SqliteExecutorPort,
  ): string[] {
    const identityClaims = claims.filter((claim) => (
      claim.attribute.path === "component.name"
      && claim.attribute.state === manifestEntry.required_evidence_state
      && claim.attribute.value === manifestEntry.official_name
      && scopeSupports(claim.attribute.applicability, manifestEntry.required_source_scope)
    ));
    const applicableEvidence: string[] = [];
    for (const claim of identityClaims) {
      for (const evidence of claim.evidenceRecords) {
        if (evidence.polarity !== "supports" || evidence.source_id === null
            || !scopeSupports(evidence.applicability, manifestEntry.required_source_scope)) continue;
        const source: SourceRecord | null = this.sources.getById(evidence.source_id, transaction);
        if (source?.official === true
            && scopeSupports(source.applicability, manifestEntry.required_source_scope)) {
          applicableEvidence.push(evidence.id);
        }
      }
    }
    if (applicableEvidence.length === 0) {
      throw new ComponentMappingError(
        "official_evidence_missing",
        `Component ${manifestEntry.component_id} lacks applicable official identity evidence`,
      );
    }
    return applicableEvidence;
  }
}
