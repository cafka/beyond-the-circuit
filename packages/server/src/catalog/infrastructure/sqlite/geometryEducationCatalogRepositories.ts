import {
  AnalysisStatusSchema,
  ApplicabilityScopeSchema,
  CadStatusSchema,
  CatalogEntrySchema,
  CatalogSchemaVersionSchema,
  ComponentMeshMappingSchema,
  EducationalCardSchema,
  GeometryCoverageStateSchema,
  GeometryPartSchema,
  GeometrySourceKindSchema,
  type AnalysisStatus,
  type ApplicabilityScope,
  type CadStatus,
  type CatalogEntry,
  type CatalogSchemaVersion,
  type ComponentMeshMapping,
  type EducationalCard,
  type GeometryCoverageState,
  type GeometryPart,
  type GeometrySourceKind,
} from "@btc/shared";
import type {
  SqliteConnectionPort,
  SqliteExecutorPort,
  SqliteRow,
} from "../../ports";

export type RepositoryErrorCode =
  | "analysis_not_found"
  | "analysis_immutable"
  | "artifact_not_active"
  | "catalog_not_found"
  | "geometry_not_found"
  | "invalid_aggregate"
  | "invalid_predecessor"
  | "projection_mismatch"
  | "stale_active_pointer";

export class CatalogRepositoryError extends Error {
  constructor(
    readonly code: RepositoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CatalogRepositoryError";
  }
}

export type GeometryPersistenceStatus = "draft" | "validated" | "active" | "excluded";

export interface GeometryPersistenceAggregate {
  readonly schemaVersion: CatalogSchemaVersion;
  readonly id: string;
  readonly analysisVersionId: string;
  readonly version: number;
  readonly cadStatus: CadStatus;
  readonly sourceKind: GeometrySourceKind;
  readonly coverageState: GeometryCoverageState;
  readonly activeGlbArtifactId: string | null;
  readonly status: GeometryPersistenceStatus;
  readonly createdAt: string;
  readonly parts: readonly GeometryPart[];
  readonly mappings: readonly ComponentMeshMapping[];
}

export interface PersistedAnalysisVersion {
  readonly id: string;
  readonly catalogEntryId: string | null;
  readonly predecessorId: string | null;
  readonly schemaVersion: CatalogSchemaVersion;
  readonly rulesVersion: string;
  readonly status: AnalysisStatus;
  readonly createdAt: string;
  readonly publishedAt: string | null;
  /** The reason this version supersedes its predecessor; predecessors remain unchanged. */
  readonly supersedeReason: string | null;
}

export interface CreateSuccessorInput {
  readonly id: string;
  readonly catalogEntryId: string;
  readonly predecessorId: string;
  readonly schemaVersion: CatalogSchemaVersion;
  readonly rulesVersion: string;
  readonly createdAt: string;
  readonly supersedeReason: string;
}

export interface PublishAnalysisInput {
  readonly analysisVersionId: string;
  readonly catalogEntryId: string;
  readonly expectedActiveAnalysisVersionId: string | null;
  /** Exact active geometry projection observed by the caller, or null when none exists. */
  readonly expectedGeometryRecordId: string | null;
  readonly publishedAt: string;
  /** When true the version is published under the entry but the active pointer is left on the stronger version. */
  readonly keepActivePointer?: boolean;
}

const GEOMETRY_STATUSES = new Set<GeometryPersistenceStatus>([
  "draft",
  "validated",
  "active",
  "excluded",
]);

function requiredString(row: SqliteRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw new CatalogRepositoryError("invalid_aggregate", `Expected non-empty ${column}`);
  }
  return value;
}

function nullableString(row: SqliteRow, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw new CatalogRepositoryError("invalid_aggregate", `Expected nullable ${column}`);
  }
  return value;
}

function integer(row: SqliteRow, column: string): number {
  const value = Number(row[column]);
  if (!Number.isSafeInteger(value)) {
    throw new CatalogRepositoryError("invalid_aggregate", `Expected integer ${column}`);
  }
  return value;
}

function jsonValue(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new CatalogRepositoryError("invalid_aggregate", "Aggregate contains a non-JSON value");
  }
  return serialized;
}

function parseJson(value: unknown, column: string): unknown {
  if (typeof value !== "string") {
    throw new CatalogRepositoryError("invalid_aggregate", `Expected JSON text in ${column}`);
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new CatalogRepositoryError("invalid_aggregate", `Stored ${column} is not valid JSON`);
  }
}

function assertIdentifier(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new CatalogRepositoryError("invalid_aggregate", `${field} cannot be empty`);
  }
}

function assertTimestamp(value: string, field: string): void {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      || !Number.isFinite(Date.parse(value))) {
    throw new CatalogRepositoryError("invalid_aggregate", `${field} must be an offset timestamp`);
  }
}

function inTransaction<T>(
  connection: SqliteConnectionPort,
  transaction: SqliteExecutorPort | undefined,
  action: (executor: SqliteExecutorPort) => T,
): T {
  return transaction === undefined
    ? connection.transaction("immediate", action)
    : action(transaction);
}

function readAnalysisRow(executor: SqliteExecutorPort, id: string): SqliteRow {
  const row = executor.prepare(
    `SELECT id, catalog_entry_id, predecessor_id, schema_version, rules_version,
            status, created_at, published_at, supersede_reason
       FROM analysis_versions
      WHERE id = ?`,
  ).get([id]);
  if (row === undefined) {
    throw new CatalogRepositoryError("analysis_not_found", `Analysis ${id} was not found`);
  }
  return row;
}

function parseAnalysisRow(row: SqliteRow): PersistedAnalysisVersion {
  const status = AnalysisStatusSchema.parse(requiredString(row, "status"));
  const publishedAt = nullableString(row, "published_at");
  const supersedeReason = nullableString(row, "supersede_reason");
  if ((status === "published") !== (publishedAt !== null)) {
    throw new CatalogRepositoryError("invalid_aggregate", "Stored publication fields are inconsistent");
  }
  if (status === "superseded" && supersedeReason === null) {
    throw new CatalogRepositoryError("invalid_aggregate", "Stored superseded version has no reason");
  }
  return {
    id: requiredString(row, "id"),
    catalogEntryId: nullableString(row, "catalog_entry_id"),
    predecessorId: nullableString(row, "predecessor_id"),
    schemaVersion: CatalogSchemaVersionSchema.parse(requiredString(row, "schema_version")),
    rulesVersion: requiredString(row, "rules_version"),
    status,
    createdAt: requiredString(row, "created_at"),
    publishedAt,
    supersedeReason,
  };
}

function assertAnalysisMutable(executor: SqliteExecutorPort, analysisVersionId: string): PersistedAnalysisVersion {
  const analysis = parseAnalysisRow(readAnalysisRow(executor, analysisVersionId));
  if (analysis.status === "published" || analysis.status === "superseded" || analysis.publishedAt !== null) {
    throw new CatalogRepositoryError(
      "analysis_immutable",
      `Analysis ${analysisVersionId} is immutable after publication`,
    );
  }
  return analysis;
}

function parseGeometryAggregateHeader(row: SqliteRow): Omit<GeometryPersistenceAggregate, "parts" | "mappings"> {
  const status = requiredString(row, "status") as GeometryPersistenceStatus;
  if (!GEOMETRY_STATUSES.has(status)) {
    throw new CatalogRepositoryError("invalid_aggregate", "Stored geometry status is invalid");
  }
  return {
    schemaVersion: CatalogSchemaVersionSchema.parse(requiredString(row, "schema_version")),
    id: requiredString(row, "id"),
    analysisVersionId: requiredString(row, "analysis_version_id"),
    version: integer(row, "version"),
    cadStatus: CadStatusSchema.parse(requiredString(row, "cad_status")),
    sourceKind: GeometrySourceKindSchema.parse(requiredString(row, "source_kind")),
    coverageState: GeometryCoverageStateSchema.parse(requiredString(row, "coverage_state")),
    activeGlbArtifactId: nullableString(row, "active_glb_artifact_id"),
    status,
    createdAt: requiredString(row, "created_at"),
  };
}

function validateGeometryAggregate(
  input: GeometryPersistenceAggregate,
  options: { readonly allowActive?: boolean } = {},
): GeometryPersistenceAggregate {
  const schemaVersion = CatalogSchemaVersionSchema.parse(input.schemaVersion);
  assertIdentifier(input.id, "geometry id");
  assertIdentifier(input.analysisVersionId, "analysis version id");
  if (!Number.isSafeInteger(input.version) || input.version <= 0) {
    throw new CatalogRepositoryError("invalid_aggregate", "Geometry version must be a positive integer");
  }
  const cadStatus = CadStatusSchema.parse(input.cadStatus);
  const sourceKind = GeometrySourceKindSchema.parse(input.sourceKind);
  const coverageState = GeometryCoverageStateSchema.parse(input.coverageState);
  if (!GEOMETRY_STATUSES.has(input.status)) {
    throw new CatalogRepositoryError("invalid_aggregate", "Geometry status is invalid");
  }
  if (input.status === "active" && options.allowActive !== true) {
    throw new CatalogRepositoryError(
      "invalid_aggregate",
      "Active geometry must pass activate() safeguards instead of being inserted active",
    );
  }
  if (cadStatus === "usable" && input.activeGlbArtifactId === null) {
    throw new CatalogRepositoryError("invalid_aggregate", "Usable CAD requires a GLB artifact");
  }
  assertTimestamp(input.createdAt, "geometry createdAt");

  const parts = input.parts.map((part) => GeometryPartSchema.parse(part));
  const mappings = input.mappings.map((mapping) => ComponentMeshMappingSchema.parse(mapping));
  const partById = new Map(parts.map((part) => [part.id, part]));
  if (partById.size !== parts.length) {
    throw new CatalogRepositoryError("invalid_aggregate", "Geometry part identifiers must be unique");
  }
  if (new Set(mappings.map((mapping) => mapping.id)).size !== mappings.length) {
    throw new CatalogRepositoryError("invalid_aggregate", "Mapping identifiers must be unique");
  }
  for (const part of parts) {
    if (part.schema_version !== schemaVersion) {
      throw new CatalogRepositoryError("invalid_aggregate", "Geometry part schema versions must match the aggregate");
    }
  }
  for (const mapping of mappings) {
    const part = partById.get(mapping.geometry_part_id);
    if (mapping.schema_version !== schemaVersion
        || part === undefined
        || part.entity_kind !== "component"
        || part.entity_id !== mapping.component_id
        || part.face !== mapping.face
        || part.node_name !== mapping.glb_node_name) {
      throw new CatalogRepositoryError(
        "invalid_aggregate",
        `Mapping ${mapping.id} must resolve its same-component part, face, and node`,
      );
    }
  }

  return {
    ...input,
    schemaVersion,
    cadStatus,
    sourceKind,
    coverageState,
    parts,
    mappings,
  };
}

export class GeometryRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  save(input: GeometryPersistenceAggregate, transaction?: SqliteExecutorPort): GeometryPersistenceAggregate {
    const aggregate = validateGeometryAggregate(input);
    return inTransaction(this.connection, transaction, (executor) => {
      assertAnalysisMutable(executor, aggregate.analysisVersionId);
      executor.prepare(
        `INSERT INTO geometry_records(
           id, analysis_version_id, version, cad_status, source_kind, coverage_state,
           active_glb_artifact_id, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        aggregate.id,
        aggregate.analysisVersionId,
        aggregate.version,
        aggregate.cadStatus,
        aggregate.sourceKind,
        aggregate.coverageState,
        aggregate.activeGlbArtifactId,
        aggregate.status,
        aggregate.createdAt,
      ]);

      const insertPart = executor.prepare(
        `INSERT INTO geometry_parts(
           id, geometry_record_id, entity_id, entity_kind, face, representation,
           node_name, dimensions_json, transform_json, unknown_fields_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertPartEvidence = executor.prepare(
        "INSERT INTO geometry_part_evidence(geometry_part_id, evidence_id) VALUES (?, ?)",
      );
      for (const part of aggregate.parts) {
        insertPart.run([
          part.id,
          aggregate.id,
          part.entity_id,
          part.entity_kind,
          part.face,
          part.representation,
          part.node_name,
          jsonValue(part.dimensions_mm),
          part.transform === null ? null : jsonValue(part.transform),
          jsonValue(part.unknown_fields),
        ]);
        for (const evidenceId of part.evidence_ids) insertPartEvidence.run([part.id, evidenceId]);
      }

      const insertMapping = executor.prepare(
        `INSERT INTO component_mesh_mappings(
           id, geometry_record_id, component_id, geometry_part_id, node_name, face, selectable
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertMappingEvidence = executor.prepare(
        "INSERT INTO component_mesh_mapping_evidence(mapping_id, evidence_id) VALUES (?, ?)",
      );
      for (const mapping of aggregate.mappings) {
        insertMapping.run([
          mapping.id,
          aggregate.id,
          mapping.component_id,
          mapping.geometry_part_id,
          mapping.glb_node_name,
          mapping.face,
          mapping.selectable ? 1 : 0,
        ]);
        for (const evidenceId of mapping.evidence_ids) insertMappingEvidence.run([mapping.id, evidenceId]);
      }
      return aggregate;
    });
  }

  getById(id: string, transaction?: SqliteExecutorPort): GeometryPersistenceAggregate | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT geometry.id, geometry.analysis_version_id, geometry.version, geometry.cad_status,
              geometry.source_kind, geometry.coverage_state, geometry.active_glb_artifact_id,
              geometry.status, geometry.created_at, analysis.schema_version
         FROM geometry_records AS geometry
         JOIN analysis_versions AS analysis ON analysis.id = geometry.analysis_version_id
        WHERE geometry.id = ?`,
    ).get([id]);
    if (row === undefined) return null;
    const header = parseGeometryAggregateHeader(row);

    const partRows = executor.prepare(
      `SELECT id, entity_id, entity_kind, face, representation, node_name,
              dimensions_json, transform_json, unknown_fields_json
         FROM geometry_parts WHERE geometry_record_id = ? ORDER BY id`,
    ).all([id]);
    const partEvidence = executor.prepare(
      `SELECT evidence_id FROM geometry_part_evidence
        WHERE geometry_part_id = ? ORDER BY evidence_id`,
    );
    const parts = partRows.map((partRow) => GeometryPartSchema.parse({
      schema_version: header.schemaVersion,
      id: requiredString(partRow, "id"),
      entity_id: requiredString(partRow, "entity_id"),
      entity_kind: requiredString(partRow, "entity_kind"),
      face: nullableString(partRow, "face"),
      representation: requiredString(partRow, "representation"),
      node_name: nullableString(partRow, "node_name"),
      dimensions_mm: parseJson(partRow.dimensions_json, "dimensions_json"),
      transform: partRow.transform_json === null ? null : parseJson(partRow.transform_json, "transform_json"),
      evidence_ids: partEvidence.all([requiredString(partRow, "id")]).map((item) => requiredString(item, "evidence_id")),
      unknown_fields: parseJson(partRow.unknown_fields_json, "unknown_fields_json"),
    }));

    const mappingRows = executor.prepare(
      `SELECT id, component_id, geometry_part_id, node_name, face, selectable
         FROM component_mesh_mappings WHERE geometry_record_id = ? ORDER BY id`,
    ).all([id]);
    const mappingEvidence = executor.prepare(
      `SELECT evidence_id FROM component_mesh_mapping_evidence
        WHERE mapping_id = ? ORDER BY evidence_id`,
    );
    const mappings = mappingRows.map((mappingRow) => ComponentMeshMappingSchema.parse({
      schema_version: header.schemaVersion,
      id: requiredString(mappingRow, "id"),
      component_id: requiredString(mappingRow, "component_id"),
      entity_kind: "component",
      geometry_part_id: requiredString(mappingRow, "geometry_part_id"),
      glb_node_name: requiredString(mappingRow, "node_name"),
      face: requiredString(mappingRow, "face"),
      evidence_ids: mappingEvidence.all([requiredString(mappingRow, "id")]).map((item) => requiredString(item, "evidence_id")),
      selectable: integer(mappingRow, "selectable") === 1,
    }));

    return validateGeometryAggregate(
      { ...header, parts, mappings },
      { allowActive: true },
    );
  }

  getActiveByAnalysis(
    analysisVersionId: string,
    transaction?: SqliteExecutorPort,
  ): GeometryPersistenceAggregate | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      "SELECT id FROM geometry_records WHERE analysis_version_id = ? AND status = 'active'",
    ).get([analysisVersionId]);
    return row === undefined ? null : this.getById(requiredString(row, "id"), executor);
  }

  activate(
    analysisVersionId: string,
    geometryRecordId: string,
    transaction?: SqliteExecutorPort,
  ): GeometryPersistenceAggregate {
    return inTransaction(this.connection, transaction, (executor) => {
      assertAnalysisMutable(executor, analysisVersionId);
      const row = executor.prepare(
        `SELECT geometry.status, geometry.active_glb_artifact_id, artifact.state AS artifact_state,
                artifact.media_type AS artifact_media_type
           FROM geometry_records AS geometry
           LEFT JOIN artifacts AS artifact ON artifact.id = geometry.active_glb_artifact_id
          WHERE geometry.id = ? AND geometry.analysis_version_id = ?`,
      ).get([geometryRecordId, analysisVersionId]);
      if (row === undefined) {
        throw new CatalogRepositoryError("geometry_not_found", `Geometry ${geometryRecordId} was not found`);
      }
      if (requiredString(row, "status") === "active") {
        return this.requireById(geometryRecordId, executor);
      }
      if (requiredString(row, "status") !== "validated") {
        throw new CatalogRepositoryError("projection_mismatch", "Only validated geometry can become active");
      }
      if (nullableString(row, "active_glb_artifact_id") === null
          || row.artifact_state !== "active"
          || row.artifact_media_type !== "model/gltf-binary") {
        throw new CatalogRepositoryError(
          "artifact_not_active",
          "Active geometry requires an integrity-active GLB artifact",
        );
      }
      const existing = executor.prepare(
        "SELECT id FROM geometry_records WHERE analysis_version_id = ? AND status = 'active'",
      ).get([analysisVersionId]);
      if (existing !== undefined) {
        throw new CatalogRepositoryError(
          "projection_mismatch",
          `Analysis ${analysisVersionId} already has active geometry ${requiredString(existing, "id")}`,
        );
      }
      const inadmissible = executor.prepare(
        `SELECT COUNT(*) AS count FROM (
           SELECT evidence.id
             FROM geometry_parts AS part
             JOIN geometry_part_evidence AS link ON link.geometry_part_id = part.id
             JOIN evidence_records AS evidence ON evidence.id = link.evidence_id
             JOIN technical_attributes AS attribute ON attribute.id = evidence.attribute_id
            WHERE part.geometry_record_id = ? AND attribute.state IN ('unknown', 'contradicted')
           UNION
           SELECT evidence.id
             FROM component_mesh_mappings AS mapping
             JOIN component_mesh_mapping_evidence AS link ON link.mapping_id = mapping.id
             JOIN evidence_records AS evidence ON evidence.id = link.evidence_id
             JOIN technical_attributes AS attribute ON attribute.id = evidence.attribute_id
            WHERE mapping.geometry_record_id = ? AND attribute.state IN ('unknown', 'contradicted')
         )`,
      ).get([geometryRecordId, geometryRecordId]);
      if (Number(inadmissible?.count ?? 0) !== 0) {
        throw new CatalogRepositoryError(
          "projection_mismatch",
          "Unknown or contradicted evidence cannot activate geometry",
        );
      }
      executor.prepare("UPDATE geometry_records SET status = 'active' WHERE id = ?").run([geometryRecordId]);
      return this.requireById(geometryRecordId, executor);
    });
  }

  private requireById(id: string, executor: SqliteExecutorPort): GeometryPersistenceAggregate {
    const aggregate = this.getById(id, executor);
    if (aggregate === null) throw new CatalogRepositoryError("geometry_not_found", `Geometry ${id} was not found`);
    return aggregate;
  }
}

export class EducationRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  saveCard(input: EducationalCard, transaction?: SqliteExecutorPort): EducationalCard {
    const card = EducationalCardSchema.parse(input);
    return inTransaction(this.connection, transaction, (executor) => {
      assertAnalysisMutable(executor, this.analysisIdForComponent(executor, card.component_id));
      const component = executor.prepare(
        "SELECT analysis_version_id FROM entities WHERE id = ? AND kind = 'component'",
      ).get([card.component_id]);
      if (component === undefined) {
        throw new CatalogRepositoryError("invalid_aggregate", "Educational card component does not exist");
      }
      const analysisVersionId = requiredString(component, "analysis_version_id");
      const schemaVersion = CatalogSchemaVersionSchema.parse(
        requiredString(readAnalysisRow(executor, analysisVersionId), "schema_version"),
      );
      if (card.schema_version !== schemaVersion) {
        throw new CatalogRepositoryError("invalid_aggregate", "Card schema version must match its analysis");
      }
      this.assertCardReferences(executor, analysisVersionId, card);

      executor.prepare(
        `INSERT INTO educational_cards(id, analysis_version_id, component_id, locale, title, summary)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run([card.id, analysisVersionId, card.component_id, card.locale, card.title, card.summary]);

      const insertClaim = executor.prepare(
        "INSERT INTO educational_card_claims(card_id, attribute_id, ordinal) VALUES (?, ?, ?)",
      );
      card.claim_ids.forEach((attributeId, ordinal) => insertClaim.run([card.id, attributeId, ordinal]));
      const insertUnknown = executor.prepare(
        "INSERT INTO educational_card_unknowns(card_id, attribute_id) VALUES (?, ?)",
      );
      card.unknown_attribute_ids.forEach((attributeId) => insertUnknown.run([card.id, attributeId]));
      const insertContradiction = executor.prepare(
        "INSERT INTO educational_card_contradictions(card_id, contradiction_id) VALUES (?, ?)",
      );
      card.contradiction_ids.forEach((contradictionId) => insertContradiction.run([card.id, contradictionId]));
      const insertSource = executor.prepare(
        "INSERT INTO educational_card_sources(card_id, source_id) VALUES (?, ?)",
      );
      card.source_ids.forEach((sourceId) => insertSource.run([card.id, sourceId]));
      return card;
    });
  }

  getCard(id: string, transaction?: SqliteExecutorPort): EducationalCard | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT card.id, card.component_id, card.locale, card.title, card.summary, analysis.schema_version
         FROM educational_cards AS card
         JOIN analysis_versions AS analysis ON analysis.id = card.analysis_version_id
        WHERE card.id = ?`,
    ).get([id]);
    if (row === undefined) return null;
    const ids = (sql: string): string[] => executor.prepare(sql).all([id]).map((item) => requiredString(item, "id"));
    return EducationalCardSchema.parse({
      schema_version: requiredString(row, "schema_version"),
      id: requiredString(row, "id"),
      component_id: requiredString(row, "component_id"),
      locale: requiredString(row, "locale"),
      title: requiredString(row, "title"),
      summary: requiredString(row, "summary"),
      claim_ids: ids("SELECT attribute_id AS id FROM educational_card_claims WHERE card_id = ? ORDER BY ordinal"),
      unknown_attribute_ids: ids("SELECT attribute_id AS id FROM educational_card_unknowns WHERE card_id = ? ORDER BY attribute_id"),
      contradiction_ids: ids("SELECT contradiction_id AS id FROM educational_card_contradictions WHERE card_id = ? ORDER BY contradiction_id"),
      source_ids: ids("SELECT source_id AS id FROM educational_card_sources WHERE card_id = ? ORDER BY source_id"),
    });
  }

  listByAnalysis(
    analysisVersionId: string,
    locale: EducationalCard["locale"] | null = null,
    transaction?: SqliteExecutorPort,
  ): EducationalCard[] {
    const executor = transaction ?? this.connection;
    const rows = locale === null
      ? executor.prepare("SELECT id FROM educational_cards WHERE analysis_version_id = ? ORDER BY id").all([analysisVersionId])
      : executor.prepare("SELECT id FROM educational_cards WHERE analysis_version_id = ? AND locale = ? ORDER BY id").all([analysisVersionId, locale]);
    return rows.map((row) => {
      const card = this.getCard(requiredString(row, "id"), executor);
      if (card === null) throw new CatalogRepositoryError("invalid_aggregate", "Card disappeared during transaction");
      return card;
    });
  }

  private analysisIdForComponent(executor: SqliteExecutorPort, componentId: string): string {
    const component = executor.prepare(
      "SELECT analysis_version_id FROM entities WHERE id = ? AND kind = 'component'",
    ).get([componentId]);
    if (component === undefined) {
      throw new CatalogRepositoryError("invalid_aggregate", "Educational card component does not exist");
    }
    return requiredString(component, "analysis_version_id");
  }

  private assertCardReferences(
    executor: SqliteExecutorPort,
    analysisVersionId: string,
    card: EducationalCard,
  ): void {
    const requireReference = (sql: string, id: string, label: string): void => {
      if (executor.prepare(sql).get([id, analysisVersionId, card.component_id]) === undefined) {
        throw new CatalogRepositoryError("invalid_aggregate", `${label} ${id} is outside the card component scope`);
      }
    };
    for (const id of card.claim_ids) requireReference(
      `SELECT id FROM technical_attributes
        WHERE id = ? AND analysis_version_id = ? AND entity_id = ?
          AND state IN ('officially_verified', 'nonofficially_supported', 'inferred')`,
      id,
      "Claim attribute",
    );
    for (const id of card.unknown_attribute_ids) requireReference(
      `SELECT id FROM technical_attributes
        WHERE id = ? AND analysis_version_id = ? AND entity_id = ? AND state = 'unknown'`,
      id,
      "Unknown attribute",
    );
    for (const id of card.contradiction_ids) {
      if (executor.prepare(
        "SELECT id FROM contradictions WHERE id = ? AND analysis_version_id = ?",
      ).get([id, analysisVersionId]) === undefined) {
        throw new CatalogRepositoryError("invalid_aggregate", `Contradiction ${id} is outside the card analysis`);
      }
    }
    for (const id of card.source_ids) {
      if (executor.prepare(
        "SELECT id FROM sources WHERE id = ? AND analysis_version_id = ?",
      ).get([id, analysisVersionId]) === undefined) {
        throw new CatalogRepositoryError("invalid_aggregate", `Source ${id} is outside the card analysis`);
      }
    }
  }
}

export class CatalogRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  createEntry(input: CatalogEntry, transaction?: SqliteExecutorPort): CatalogEntry {
    const entry = CatalogEntrySchema.parse(input);
    if (entry.active_analysis_version_id !== null) {
      throw new CatalogRepositoryError("invalid_aggregate", "New catalog entries cannot start with an active version");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      executor.prepare(
        `INSERT INTO catalog_entries(id, schema_version, applicability_json, active_analysis_version_id, created_at)
         VALUES (?, ?, ?, NULL, ?)`,
      ).run([entry.id, entry.schema_version, jsonValue(entry.applicability), entry.created_at]);
      return entry;
    });
  }

  getEntry(id: string, transaction?: SqliteExecutorPort): CatalogEntry | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT id, schema_version, applicability_json, active_analysis_version_id, created_at
         FROM catalog_entries WHERE id = ?`,
    ).get([id]);
    if (row === undefined) return null;
    return CatalogEntrySchema.parse({
      schema_version: requiredString(row, "schema_version"),
      id: requiredString(row, "id"),
      applicability: ApplicabilityScopeSchema.parse(parseJson(row.applicability_json, "applicability_json")),
      active_analysis_version_id: nullableString(row, "active_analysis_version_id"),
      created_at: requiredString(row, "created_at"),
    });
  }

  createSuccessor(input: CreateSuccessorInput, transaction?: SqliteExecutorPort): PersistedAnalysisVersion {
    CatalogSchemaVersionSchema.parse(input.schemaVersion);
    assertIdentifier(input.id, "successor id");
    assertIdentifier(input.catalogEntryId, "catalog entry id");
    assertIdentifier(input.predecessorId, "predecessor id");
    assertIdentifier(input.rulesVersion, "rules version");
    assertIdentifier(input.supersedeReason, "supersede reason");
    assertTimestamp(input.createdAt, "successor createdAt");

    return inTransaction(this.connection, transaction, (executor) => {
      const entry = this.requireEntry(input.catalogEntryId, executor);
      if (entry.active_analysis_version_id !== input.predecessorId) {
        throw new CatalogRepositoryError(
          "stale_active_pointer",
          "The predecessor is no longer the active catalog version",
        );
      }
      const predecessor = parseAnalysisRow(readAnalysisRow(executor, input.predecessorId));
      if (predecessor.status !== "published" || predecessor.catalogEntryId !== input.catalogEntryId) {
        throw new CatalogRepositoryError(
          "invalid_predecessor",
          "A successor requires the catalog's published active predecessor",
        );
      }
      executor.prepare(
        `INSERT INTO analysis_versions(
           id, catalog_entry_id, predecessor_id, schema_version, rules_version,
           status, created_at, published_at, supersede_reason
         ) VALUES (?, ?, ?, ?, ?, 'draft', ?, NULL, ?)`,
      ).run([
        input.id,
        input.catalogEntryId,
        input.predecessorId,
        input.schemaVersion,
        input.rulesVersion,
        input.createdAt,
        input.supersedeReason,
      ]);
      return parseAnalysisRow(readAnalysisRow(executor, input.id));
    });
  }

  publish(input: PublishAnalysisInput, transaction?: SqliteExecutorPort): PersistedAnalysisVersion {
    assertTimestamp(input.publishedAt, "publishedAt");
    return inTransaction(this.connection, transaction, (executor) => {
      const entry = this.requireEntry(input.catalogEntryId, executor);
      if (entry.active_analysis_version_id !== input.expectedActiveAnalysisVersionId) {
        throw new CatalogRepositoryError(
          "stale_active_pointer",
          "Catalog active version changed before publication",
        );
      }
      const analysis = assertAnalysisMutable(executor, input.analysisVersionId);
      if (analysis.catalogEntryId !== null && analysis.catalogEntryId !== input.catalogEntryId) {
        throw new CatalogRepositoryError("invalid_predecessor", "Analysis belongs to a different catalog entry");
      }
      if (analysis.predecessorId === null && input.expectedActiveAnalysisVersionId !== null) {
        // Same board analysed again: the draft joins the entry as a successor of the active version.
        executor.prepare(
          "UPDATE analysis_versions SET predecessor_id = ? WHERE id = ? AND predecessor_id IS NULL AND status <> 'published'",
        ).run([input.expectedActiveAnalysisVersionId, input.analysisVersionId]);
      } else if (analysis.predecessorId !== input.expectedActiveAnalysisVersionId) {
        throw new CatalogRepositoryError(
          "invalid_predecessor",
          "Analysis predecessor must equal the expected active catalog version",
        );
      }
      if (analysis.schemaVersion !== entry.schema_version) {
        throw new CatalogRepositoryError("invalid_aggregate", "Analysis and catalog schema versions differ");
      }

      const activeGeometry = executor.prepare(
        `SELECT geometry.id
           FROM geometry_records AS geometry
           JOIN artifacts AS artifact ON artifact.id = geometry.active_glb_artifact_id
          WHERE geometry.analysis_version_id = ? AND geometry.status = 'active'
            AND artifact.state = 'active' AND artifact.media_type = 'model/gltf-binary'`,
      ).get([input.analysisVersionId]);
      const activeGeometryId = activeGeometry === undefined ? null : requiredString(activeGeometry, "id");
      if (activeGeometryId !== input.expectedGeometryRecordId) {
        throw new CatalogRepositoryError(
          "projection_mismatch",
          "The active integrity-valid geometry projection changed before publication",
        );
      }

      if (analysis.catalogEntryId === null) {
        executor.prepare(
          "UPDATE analysis_versions SET catalog_entry_id = ? WHERE id = ?",
        ).run([input.catalogEntryId, input.analysisVersionId]);
      }
      executor.prepare(
        "UPDATE analysis_versions SET status = 'published', published_at = ? WHERE id = ?",
      ).run([input.publishedAt, input.analysisVersionId]);
      if (input.keepActivePointer === true && input.expectedActiveAnalysisVersionId !== null) {
        return parseAnalysisRow(readAnalysisRow(executor, input.analysisVersionId));
      }
      const pointerUpdate = executor.prepare(
        `UPDATE catalog_entries
            SET active_analysis_version_id = ?
          WHERE id = ?
            AND ((active_analysis_version_id IS NULL AND ? IS NULL) OR active_analysis_version_id = ?)`,
      ).run([
        input.analysisVersionId,
        input.catalogEntryId,
        input.expectedActiveAnalysisVersionId,
        input.expectedActiveAnalysisVersionId,
      ]);
      if (Number(pointerUpdate.changes) !== 1) {
        throw new CatalogRepositoryError(
          "stale_active_pointer",
          "Catalog active version changed during publication",
        );
      }
      return parseAnalysisRow(readAnalysisRow(executor, input.analysisVersionId));
    });
  }

  getVersion(id: string, transaction?: SqliteExecutorPort): PersistedAnalysisVersion | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT id, catalog_entry_id, predecessor_id, schema_version, rules_version,
              status, created_at, published_at, supersede_reason
         FROM analysis_versions WHERE id = ?`,
    ).get([id]);
    return row === undefined ? null : parseAnalysisRow(row);
  }

  listVersions(catalogEntryId: string, transaction?: SqliteExecutorPort): PersistedAnalysisVersion[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      `SELECT id, catalog_entry_id, predecessor_id, schema_version, rules_version,
              status, created_at, published_at, supersede_reason
         FROM analysis_versions WHERE catalog_entry_id = ? ORDER BY created_at, id`,
    ).all([catalogEntryId]).map(parseAnalysisRow);
  }

  private requireEntry(id: string, executor: SqliteExecutorPort): CatalogEntry {
    const entry = this.getEntry(id, executor);
    if (entry === null) throw new CatalogRepositoryError("catalog_not_found", `Catalog entry ${id} was not found`);
    return entry;
  }
}

/** Type-only helper for callers that build strict catalog applicability values. */
export type CatalogApplicability = ApplicabilityScope;
