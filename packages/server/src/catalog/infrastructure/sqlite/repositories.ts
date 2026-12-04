import {
  AnalysisVersionSchema,
  ArtifactLinkSchema,
  ArtifactRecordSchema,
  CatalogSchemaVersionSchema,
  ContradictionRecordSchema,
  ContradictionResolutionSchema,
  EntityRecordSchema,
  EvidenceRecordSchema,
  IdentificationInputSnapshotSchema,
  ProvenanceRecordSchema,
  ResourceAttemptSchema,
  SourceRecordSchema,
  TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1,
  TechnicalAttributeSchema,
  type AnalysisVersion,
  type ArtifactLink,
  type ArtifactRecord,
  type ContradictionRecord,
  type ContradictionResolution,
  type EntityRecord,
  type EvidenceRecord,
  type IdentificationInputSnapshot,
  type ProvenanceRecord,
  type ResourceAttempt,
  type SourceRecord,
  type TechnicalAttribute,
} from "@btc/shared";
import type {
  SqliteConnectionPort,
  SqliteExecutorPort,
  SqliteRow,
} from "../../ports";

export type CoreRepositoryErrorCode =
  | "analysis_immutable"
  | "analysis_not_found"
  | "artifact_not_found"
  | "contradiction_not_found"
  | "evidence_not_found"
  | "invalid_aggregate"
  | "invalid_artifact_transition"
  | "provenance_not_found"
  | "source_not_found";

export class CoreRepositoryError extends Error {
  constructor(
    readonly code: CoreRepositoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CoreRepositoryError";
  }
}

export interface AnalysisAggregate {
  readonly analysis: AnalysisVersion;
  readonly identificationInput: IdentificationInputSnapshot;
  readonly entities: readonly EntityRecord[];
}

export interface InitializeSuccessorAnalysisInput {
  readonly predecessorId: string;
  readonly successorId: string;
  readonly identificationSnapshotId: string;
  readonly entityIdsByPredecessorId: Readonly<Record<string, string>>;
}

export interface SourceAggregate {
  readonly source: SourceRecord;
  readonly attempts: readonly ResourceAttempt[];
}

export interface EvidenceClaimAggregate {
  readonly analysisVersionId: string;
  readonly attribute: TechnicalAttribute;
  readonly evidenceRecords: readonly EvidenceRecord[];
}

export interface PersistedContradictionResolution {
  readonly id: string;
  readonly contradictionId: string;
  readonly resolution: ContradictionResolution;
}

export interface ArtifactMetadataAggregate {
  readonly artifact: ArtifactRecord;
  readonly links: readonly ArtifactLink[];
}

export interface ArtifactInvalidationResult {
  readonly artifact: ArtifactRecord;
  readonly invalidatedGeometryRecordIds: readonly string[];
}

export interface ArtifactSweepClaim {
  readonly disposition: "delete" | "preserve";
  readonly artifactIds: readonly string[];
  readonly reason: "untracked" | "stale_unlinked" | "linked" | "active" | "not_stale";
}

function requiredString(row: SqliteRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw new CoreRepositoryError("invalid_aggregate", `Expected non-empty ${column}`);
  }
  return value;
}

function nullableString(row: SqliteRow, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw new CoreRepositoryError("invalid_aggregate", `Expected nullable ${column}`);
  }
  return value;
}

function integer(row: SqliteRow, column: string): number {
  const value = Number(row[column]);
  if (!Number.isSafeInteger(value)) {
    throw new CoreRepositoryError("invalid_aggregate", `Expected integer ${column}`);
  }
  return value;
}

function booleanInteger(row: SqliteRow, column: string): boolean {
  const value = integer(row, column);
  if (value !== 0 && value !== 1) {
    throw new CoreRepositoryError("invalid_aggregate", `Expected boolean integer ${column}`);
  }
  return value === 1;
}

function jsonText(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new CoreRepositoryError("invalid_aggregate", "Aggregate contains a non-JSON value");
  }
  return serialized;
}

function parseJson(value: unknown, column: string): unknown {
  if (typeof value !== "string") {
    throw new CoreRepositoryError("invalid_aggregate", `Expected JSON text in ${column}`);
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new CoreRepositoryError("invalid_aggregate", `Stored ${column} is not valid JSON`);
  }
}

function unique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new CoreRepositoryError("invalid_aggregate", `${label} identifiers must be unique`);
  }
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length
    && left.every((value) => right.includes(value));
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

function analysisSchemaVersion(executor: SqliteExecutorPort, analysisVersionId: string): string {
  const row = executor.prepare(
    "SELECT schema_version FROM analysis_versions WHERE id = ?",
  ).get([analysisVersionId]);
  if (row === undefined) {
    throw new CoreRepositoryError("analysis_not_found", `Analysis ${analysisVersionId} was not found`);
  }
  return CatalogSchemaVersionSchema.parse(requiredString(row, "schema_version"));
}

function assertAnalysisMutable(executor: SqliteExecutorPort, analysisVersionId: string): void {
  const row = executor.prepare(
    "SELECT status, published_at FROM analysis_versions WHERE id = ?",
  ).get([analysisVersionId]);
  if (row === undefined) {
    throw new CoreRepositoryError("analysis_not_found", `Analysis ${analysisVersionId} was not found`);
  }
  const status = requiredString(row, "status");
  if (status === "published" || status === "superseded" || row.published_at !== null) {
    throw new CoreRepositoryError(
      "analysis_immutable",
      `Analysis ${analysisVersionId} is immutable after publication`,
    );
  }
}

function analysisIdForSource(executor: SqliteExecutorPort, sourceId: string): string {
  const row = executor.prepare("SELECT analysis_version_id FROM sources WHERE id = ?").get([sourceId]);
  if (row === undefined) {
    throw new CoreRepositoryError("source_not_found", `Source ${sourceId} was not found`);
  }
  return requiredString(row, "analysis_version_id");
}

function analysisIdForAttribute(executor: SqliteExecutorPort, attributeId: string): string {
  const row = executor.prepare(
    "SELECT analysis_version_id FROM technical_attributes WHERE id = ?",
  ).get([attributeId]);
  if (row === undefined) {
    throw new CoreRepositoryError("evidence_not_found", `Attribute ${attributeId} was not found`);
  }
  return requiredString(row, "analysis_version_id");
}

function parseAnalysis(
  row: SqliteRow,
  identificationSnapshotId: string,
): AnalysisVersion {
  return AnalysisVersionSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    catalog_entry_id: nullableString(row, "catalog_entry_id"),
    predecessor_id: nullableString(row, "predecessor_id"),
    rules_version: requiredString(row, "rules_version"),
    status: requiredString(row, "status"),
    identification_snapshot_id: identificationSnapshotId,
    created_at: requiredString(row, "created_at"),
    published_at: nullableString(row, "published_at"),
    supersede_reason: nullableString(row, "supersede_reason"),
  });
}

function parseIdentificationInput(row: SqliteRow): IdentificationInputSnapshot {
  return IdentificationInputSnapshotSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    analysis_version_id: requiredString(row, "analysis_version_id"),
    identification_schema_version: requiredString(row, "identification_schema_version"),
    payload: parseJson(row.payload_json, "payload_json"),
    payload_sha256: requiredString(row, "payload_sha256"),
    captured_at: requiredString(row, "captured_at"),
  });
}

function parseEntity(row: SqliteRow, schemaVersion: string): EntityRecord {
  return EntityRecordSchema.parse({
    schema_version: schemaVersion,
    id: requiredString(row, "id"),
    analysis_version_id: requiredString(row, "analysis_version_id"),
    kind: requiredString(row, "kind"),
    parent_id: nullableString(row, "parent_id"),
    stable_key: requiredString(row, "stable_key"),
    label: nullableString(row, "label"),
  });
}

function compareEntityId(left: EntityRecord, right: EntityRecord): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function orderEntitiesParentFirst(
  entities: readonly EntityRecord[],
  analysisId: string,
): readonly EntityRecord[] {
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  const childrenByParent = new Map<string, EntityRecord[]>();
  const remainingParents = new Map<string, number>();

  for (const entity of entities) {
    remainingParents.set(entity.id, entity.parent_id === null ? 0 : 1);
    if (entity.parent_id === null) continue;
    if (!byId.has(entity.parent_id)) {
      throw new CoreRepositoryError(
        "invalid_aggregate",
        `Entity ${entity.id} references missing parent ${entity.parent_id} outside analysis ${analysisId}; successor copies require every parent in the same aggregate`,
      );
    }
    const siblings = childrenByParent.get(entity.parent_id) ?? [];
    siblings.push(entity);
    childrenByParent.set(entity.parent_id, siblings);
  }

  const ready = entities.filter((entity) => entity.parent_id === null).sort(compareEntityId);
  const ordered: EntityRecord[] = [];
  while (ready.length > 0) {
    const entity = ready.shift()!;
    ordered.push(entity);
    for (const child of (childrenByParent.get(entity.id) ?? []).sort(compareEntityId)) {
      const next = (remainingParents.get(child.id) ?? 0) - 1;
      remainingParents.set(child.id, next);
      if (next === 0) ready.push(child);
    }
    ready.sort(compareEntityId);
  }

  if (ordered.length !== entities.length) {
    const cycleEntityIds = entities
      .filter((entity) => (remainingParents.get(entity.id) ?? 0) > 0)
      .map((entity) => entity.id)
      .sort();
    throw new CoreRepositoryError(
      "invalid_aggregate",
      `Entity hierarchy for analysis ${analysisId} contains a parent cycle involving: ${cycleEntityIds.join(", ")}`,
    );
  }
  return ordered;
}

export class AnalysisRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  save(input: AnalysisAggregate, transaction?: SqliteExecutorPort): AnalysisAggregate {
    const analysis = AnalysisVersionSchema.parse(input.analysis);
    const identificationInput = IdentificationInputSnapshotSchema.parse(input.identificationInput);
    const entities = input.entities.map((entity) => EntityRecordSchema.parse(entity));

    if (identificationInput.id !== analysis.identification_snapshot_id
        || identificationInput.analysis_version_id !== analysis.id
        || identificationInput.schema_version !== analysis.schema_version) {
      throw new CoreRepositoryError(
        "invalid_aggregate",
        "Identification snapshot must belong to and match its analysis",
      );
    }
    unique(entities.map((entity) => entity.id), "Entity");
    unique(entities.map((entity) => entity.stable_key), "Entity stable key");
    if (entities.some((entity) => entity.analysis_version_id !== analysis.id
        || entity.schema_version !== analysis.schema_version)) {
      throw new CoreRepositoryError("invalid_aggregate", "Every entity must belong to its analysis");
    }
    const entityIds = new Set(entities.map((entity) => entity.id));
    if (entities.some((entity) => entity.parent_id !== null && !entityIds.has(entity.parent_id))) {
      throw new CoreRepositoryError("invalid_aggregate", "Entity parents must be in the same aggregate");
    }

    return inTransaction(this.connection, transaction, (executor) => {
      executor.prepare(
        `INSERT INTO analysis_versions(
           id, catalog_entry_id, predecessor_id, schema_version, rules_version, status,
           created_at, published_at, supersede_reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        analysis.id,
        analysis.catalog_entry_id,
        analysis.predecessor_id,
        analysis.schema_version,
        analysis.rules_version,
        analysis.status,
        analysis.created_at,
        analysis.published_at,
        analysis.supersede_reason,
      ]);
      executor.prepare(
        `INSERT INTO identification_inputs(
           id, analysis_version_id, schema_version, identification_schema_version,
           payload_json, payload_sha256, captured_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        identificationInput.id,
        analysis.id,
        identificationInput.schema_version,
        identificationInput.identification_schema_version,
        jsonText(identificationInput.payload),
        identificationInput.payload_sha256,
        identificationInput.captured_at,
      ]);
      const insertEntity = executor.prepare(
        `INSERT INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const entity of entities) {
        insertEntity.run([
          entity.id,
          entity.analysis_version_id,
          entity.kind,
          entity.parent_id,
          entity.stable_key,
          entity.label,
        ]);
      }
      return this.requireById(analysis.id, executor);
    });
  }

  initializeSuccessor(
    input: InitializeSuccessorAnalysisInput,
    transaction?: SqliteExecutorPort,
  ): AnalysisAggregate {
    return inTransaction(this.connection, transaction, (executor) => {
      const predecessor = this.requireById(input.predecessorId, executor);
      const successorRow = executor.prepare(
        `SELECT id, catalog_entry_id, predecessor_id, schema_version, rules_version,
                status, created_at, published_at, supersede_reason
           FROM analysis_versions WHERE id = ?`,
      ).get([input.successorId]);
      if (successorRow === undefined) {
        throw new CoreRepositoryError("analysis_not_found", `Analysis ${input.successorId} was not found`);
      }
      const successor = parseAnalysis(successorRow, input.identificationSnapshotId);
      if (successor.predecessor_id !== predecessor.analysis.id || successor.status !== "draft") {
        throw new CoreRepositoryError(
          "invalid_aggregate",
          "Successor initialization requires its draft predecessor link",
        );
      }
      if (this.getById(input.successorId, executor) !== null) {
        throw new CoreRepositoryError("invalid_aggregate", "Successor analysis is already initialized");
      }

      const predecessorEntityIds = predecessor.entities.map((entity) => entity.id).sort();
      const mappedEntityIds = Object.keys(input.entityIdsByPredecessorId).sort();
      if (!sameSet(predecessorEntityIds, mappedEntityIds)
          || Object.values(input.entityIdsByPredecessorId).some((id) => id.trim().length === 0)) {
        throw new CoreRepositoryError(
          "invalid_aggregate",
          "Successor entity identifiers must map every predecessor entity exactly once",
        );
      }
      unique(Object.values(input.entityIdsByPredecessorId), "Successor entity");
      const entitiesInInsertionOrder = orderEntitiesParentFirst(
        predecessor.entities,
        predecessor.analysis.id,
      );

      executor.prepare(
        `INSERT INTO identification_inputs(
           id, analysis_version_id, schema_version, identification_schema_version,
           payload_json, payload_sha256, captured_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        input.identificationSnapshotId,
        successor.id,
        successor.schema_version,
        predecessor.identificationInput.identification_schema_version,
        jsonText(predecessor.identificationInput.payload),
        predecessor.identificationInput.payload_sha256,
        predecessor.identificationInput.captured_at,
      ]);

      const insertEntity = executor.prepare(
        `INSERT INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const entity of entitiesInInsertionOrder) {
        insertEntity.run([
          input.entityIdsByPredecessorId[entity.id],
          successor.id,
          entity.kind,
          entity.parent_id === null ? null : input.entityIdsByPredecessorId[entity.parent_id],
          entity.stable_key,
          entity.label,
        ]);
      }
      return this.requireById(successor.id, executor);
    });
  }

  getById(id: string, transaction?: SqliteExecutorPort): AnalysisAggregate | null {
    const executor = transaction ?? this.connection;
    const inputRow = executor.prepare(
      `SELECT id, analysis_version_id, schema_version, identification_schema_version,
              payload_json, payload_sha256, captured_at
         FROM identification_inputs WHERE analysis_version_id = ?`,
    ).get([id]);
    if (inputRow === undefined) return null;
    const analysisRow = executor.prepare(
      `SELECT id, catalog_entry_id, predecessor_id, schema_version, rules_version,
              status, created_at, published_at, supersede_reason
         FROM analysis_versions WHERE id = ?`,
    ).get([id]);
    if (analysisRow === undefined) {
      throw new CoreRepositoryError("invalid_aggregate", "Identification input has no analysis");
    }
    const identificationInput = parseIdentificationInput(inputRow);
    const analysis = parseAnalysis(analysisRow, identificationInput.id);
    const entities = executor.prepare(
      `SELECT id, analysis_version_id, kind, parent_id, stable_key, label
         FROM entities WHERE analysis_version_id = ? ORDER BY id`,
    ).all([id]).map((row) => parseEntity(row, analysis.schema_version));
    return { analysis, identificationInput, entities };
  }

  private requireById(id: string, executor: SqliteExecutorPort): AnalysisAggregate {
    const aggregate = this.getById(id, executor);
    if (aggregate === null) {
      throw new CoreRepositoryError("analysis_not_found", `Analysis ${id} was not found`);
    }
    return aggregate;
  }
}

function parseSource(row: SqliteRow): SourceRecord {
  return SourceRecordSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    analysis_version_id: requiredString(row, "analysis_version_id"),
    publisher: requiredString(row, "publisher"),
    official: booleanInteger(row, "official"),
    locator: requiredString(row, "locator"),
    resource_kind: requiredString(row, "resource_kind"),
    publication_date: nullableString(row, "publication_date"),
    applicability: parseJson(row.applicability_json, "applicability_json"),
    created_at: requiredString(row, "created_at"),
    accessed_at: nullableString(row, "accessed_at"),
    retrieval_result: nullableString(row, "retrieval_result"),
  });
}

function parseAttempt(row: SqliteRow): ResourceAttempt {
  return ResourceAttemptSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    source_id: requiredString(row, "source_id"),
    operation_id: requiredString(row, "operation_id"),
    started_at: requiredString(row, "started_at"),
    duration_ms: integer(row, "duration_ms"),
    result: requiredString(row, "result"),
    ...(row.request_header_profile_json === null ? {} : {
      request_header_profile: parseJson(row.request_header_profile_json, "request_header_profile_json"),
    }),
    failure: row.failure_json === null ? null : parseJson(row.failure_json, "failure_json"),
    artifact_id: nullableString(row, "artifact_id"),
  });
}

export class SourceRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  save(sourceInput: SourceRecord, transaction?: SqliteExecutorPort): SourceRecord {
    const source = SourceRecordSchema.parse(sourceInput);
    return inTransaction(this.connection, transaction, (executor) => {
      assertAnalysisMutable(executor, source.analysis_version_id);
      if (analysisSchemaVersion(executor, source.analysis_version_id) !== source.schema_version) {
        throw new CoreRepositoryError("invalid_aggregate", "Source schema must match its analysis");
      }
      executor.prepare(
        `INSERT INTO sources(
           id, analysis_version_id, publisher, official, locator, resource_kind,
           publication_date, applicability_json, created_at, accessed_at, retrieval_result
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        source.id,
        source.analysis_version_id,
        source.publisher,
        source.official ? 1 : 0,
        source.locator,
        source.resource_kind,
        source.publication_date,
        jsonText(source.applicability),
        source.created_at,
        source.accessed_at,
        source.retrieval_result,
      ]);
      return this.requireById(source.id, executor);
    });
  }

  appendAttempt(attemptInput: ResourceAttempt, transaction?: SqliteExecutorPort): ResourceAttempt {
    const attempt = ResourceAttemptSchema.parse(attemptInput);
    return inTransaction(this.connection, transaction, (executor) => {
      const analysisVersionId = analysisIdForSource(executor, attempt.source_id);
      assertAnalysisMutable(executor, analysisVersionId);
      if (analysisSchemaVersion(executor, analysisVersionId) !== attempt.schema_version) {
        throw new CoreRepositoryError("invalid_aggregate", "Attempt schema must match its source analysis");
      }
      executor.prepare(
        `INSERT INTO resource_attempts(
           id, source_id, operation_id, started_at, duration_ms, result,
           request_header_profile_json, failure_json, artifact_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        attempt.id,
        attempt.source_id,
        attempt.operation_id,
        attempt.started_at,
        attempt.duration_ms,
        attempt.result,
        attempt.request_header_profile == null ? null : jsonText(attempt.request_header_profile),
        attempt.failure === null ? null : jsonText(attempt.failure),
        attempt.artifact_id,
      ]);
      return this.requireAttempt(attempt.id, executor);
    });
  }

  /** Appends the immutable attempt and updates the source's latest access summary atomically. */
  recordAttempt(attemptInput: ResourceAttempt, transaction?: SqliteExecutorPort): ResourceAttempt {
    const attempt = ResourceAttemptSchema.parse(attemptInput);
    return inTransaction(this.connection, transaction, (executor) => {
      const saved = this.appendAttempt(attempt, executor);
      executor.prepare(
        "UPDATE sources SET accessed_at = ?, retrieval_result = ? WHERE id = ?",
      ).run([attempt.started_at, attempt.result, attempt.source_id]);
      return saved;
    });
  }

  getById(id: string, transaction?: SqliteExecutorPort): SourceRecord | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT source.id, source.analysis_version_id, analysis.schema_version,
              source.publisher, source.official, source.locator, source.resource_kind,
              source.publication_date, source.applicability_json, source.created_at,
              source.accessed_at, source.retrieval_result
         FROM sources AS source
         JOIN analysis_versions AS analysis ON analysis.id = source.analysis_version_id
        WHERE source.id = ?`,
    ).get([id]);
    return row === undefined ? null : parseSource(row);
  }

  getAggregate(id: string, transaction?: SqliteExecutorPort): SourceAggregate | null {
    const executor = transaction ?? this.connection;
    const source = this.getById(id, executor);
    if (source === null) return null;
    return { source, attempts: this.listAttempts(id, executor) };
  }

  listByAnalysis(analysisVersionId: string, transaction?: SqliteExecutorPort): SourceAggregate[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      "SELECT id FROM sources WHERE analysis_version_id = ? ORDER BY id",
    ).all([analysisVersionId]).map((row) => {
      const aggregate = this.getAggregate(requiredString(row, "id"), executor);
      if (aggregate === null) {
        throw new CoreRepositoryError("invalid_aggregate", "Source disappeared during aggregate read");
      }
      return aggregate;
    });
  }

  listAttempts(sourceId: string, transaction?: SqliteExecutorPort): ResourceAttempt[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      `SELECT attempt.id, attempt.source_id, attempt.operation_id, attempt.started_at,
              attempt.duration_ms, attempt.result, attempt.request_header_profile_json,
              attempt.failure_json, attempt.artifact_id,
              analysis.schema_version
         FROM resource_attempts AS attempt
         JOIN sources AS source ON source.id = attempt.source_id
         JOIN analysis_versions AS analysis ON analysis.id = source.analysis_version_id
        WHERE attempt.source_id = ? ORDER BY attempt.started_at, attempt.id`,
    ).all([sourceId]).map(parseAttempt);
  }

  private requireById(id: string, executor: SqliteExecutorPort): SourceRecord {
    const source = this.getById(id, executor);
    if (source === null) throw new CoreRepositoryError("source_not_found", `Source ${id} was not found`);
    return source;
  }

  private requireAttempt(id: string, executor: SqliteExecutorPort): ResourceAttempt {
    const row = executor.prepare(
      `SELECT attempt.id, attempt.source_id, attempt.operation_id, attempt.started_at,
              attempt.duration_ms, attempt.result, attempt.request_header_profile_json,
              attempt.failure_json, attempt.artifact_id,
              analysis.schema_version
         FROM resource_attempts AS attempt
         JOIN sources AS source ON source.id = attempt.source_id
         JOIN analysis_versions AS analysis ON analysis.id = source.analysis_version_id
        WHERE attempt.id = ?`,
    ).get([id]);
    if (row === undefined) {
      throw new CoreRepositoryError("invalid_aggregate", `Attempt ${id} was not found after insertion`);
    }
    return parseAttempt(row);
  }
}

function parseProvenance(row: SqliteRow): ProvenanceRecord {
  const data = parseJson(row.data_json, "data_json");
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new CoreRepositoryError("invalid_aggregate", "Stored provenance data must be an object");
  }
  return ProvenanceRecordSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    analysis_version_id: requiredString(row, "analysis_version_id"),
    kind: requiredString(row, "kind"),
    ...(data as Record<string, unknown>),
    created_at: requiredString(row, "created_at"),
  });
}

export class ProvenanceRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  save(recordInput: ProvenanceRecord, transaction?: SqliteExecutorPort): ProvenanceRecord {
    const record = ProvenanceRecordSchema.parse(recordInput);
    unique(record.source_ids, "Provenance source");
    unique(record.resource_attempt_ids, "Provenance attempt");
    unique(record.artifact_ids, "Provenance artifact");
    return inTransaction(this.connection, transaction, (executor) => {
      assertAnalysisMutable(executor, record.analysis_version_id);
      if (analysisSchemaVersion(executor, record.analysis_version_id) !== record.schema_version) {
        throw new CoreRepositoryError("invalid_aggregate", "Provenance schema must match its analysis");
      }
      for (const sourceId of record.source_ids) {
        if (analysisIdForSource(executor, sourceId) !== record.analysis_version_id) {
          throw new CoreRepositoryError("invalid_aggregate", "Provenance source is outside its analysis");
        }
      }
      for (const attemptId of record.resource_attempt_ids) {
        const attempt = executor.prepare(
          `SELECT source.analysis_version_id
             FROM resource_attempts AS attempt
             JOIN sources AS source ON source.id = attempt.source_id
            WHERE attempt.id = ?`,
        ).get([attemptId]);
        if (attempt === undefined
            || requiredString(attempt, "analysis_version_id") !== record.analysis_version_id) {
          throw new CoreRepositoryError("invalid_aggregate", "Provenance attempt is outside its analysis");
        }
      }
      const artifactChecksums = new Set<string>();
      for (const artifactId of record.artifact_ids) {
        const artifact = executor.prepare("SELECT sha256 FROM artifacts WHERE id = ?").get([artifactId]);
        if (artifact === undefined) {
          throw new CoreRepositoryError("artifact_not_found", `Artifact ${artifactId} was not found`);
        }
        artifactChecksums.add(requiredString(artifact, "sha256"));
      }
      if (record.artifact_checksums.some((checksum) => !artifactChecksums.has(checksum))) {
        throw new CoreRepositoryError("invalid_aggregate", "Provenance checksum does not identify a linked artifact");
      }
      const {
        schema_version: _schemaVersion,
        id: _id,
        analysis_version_id: _analysisVersionId,
        kind: _kind,
        created_at: _createdAt,
        ...data
      } = record;
      executor.prepare(
        "INSERT INTO provenance(id, analysis_version_id, kind, data_json, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run([record.id, record.analysis_version_id, record.kind, jsonText(data), record.created_at]);
      return this.requireById(record.id, executor);
    });
  }

  getById(id: string, transaction?: SqliteExecutorPort): ProvenanceRecord | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT provenance.id, provenance.analysis_version_id, provenance.kind,
              provenance.data_json, provenance.created_at, analysis.schema_version
         FROM provenance
         JOIN analysis_versions AS analysis ON analysis.id = provenance.analysis_version_id
        WHERE provenance.id = ?`,
    ).get([id]);
    return row === undefined ? null : parseProvenance(row);
  }

  listByAnalysis(analysisVersionId: string, transaction?: SqliteExecutorPort): ProvenanceRecord[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      `SELECT provenance.id, provenance.analysis_version_id, provenance.kind,
              provenance.data_json, provenance.created_at, analysis.schema_version
         FROM provenance
         JOIN analysis_versions AS analysis ON analysis.id = provenance.analysis_version_id
        WHERE provenance.analysis_version_id = ? ORDER BY provenance.created_at, provenance.id`,
    ).all([analysisVersionId]).map(parseProvenance);
  }

  private requireById(id: string, executor: SqliteExecutorPort): ProvenanceRecord {
    const record = this.getById(id, executor);
    if (record === null) {
      throw new CoreRepositoryError("provenance_not_found", `Provenance ${id} was not found`);
    }
    return record;
  }
}

function parseArtifact(row: SqliteRow): ArtifactRecord {
  return ArtifactRecordSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    sha256: requiredString(row, "sha256"),
    byte_size: integer(row, "byte_size"),
    media_type: requiredString(row, "media_type"),
    store_key: requiredString(row, "store_key"),
    state: requiredString(row, "state"),
    created_at: requiredString(row, "created_at"),
    quarantine_reason: nullableString(row, "quarantine_reason"),
  });
}

function parseArtifactLink(row: SqliteRow): ArtifactLink {
  return ArtifactLinkSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    artifact_id: requiredString(row, "artifact_id"),
    analysis_version_id: requiredString(row, "analysis_version_id"),
    role: requiredString(row, "role"),
    provenance_id: requiredString(row, "provenance_id"),
  });
}

export class ArtifactMetadataRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  save(artifactInput: ArtifactRecord, transaction?: SqliteExecutorPort): ArtifactRecord {
    const artifact = ArtifactRecordSchema.parse(artifactInput);
    return inTransaction(this.connection, transaction, (executor) => {
      const existing = this.getById(artifact.id, executor);
      if (existing !== null) {
        if (JSON.stringify(existing) === JSON.stringify(artifact)) return existing;
        throw new CoreRepositoryError("invalid_aggregate", `Artifact ${artifact.id} already has different metadata`);
      }
      executor.prepare(
        `INSERT INTO artifacts(
           id, sha256, byte_size, media_type, store_key, state, created_at, quarantine_reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        artifact.id,
        artifact.sha256,
        artifact.byte_size,
        artifact.media_type,
        artifact.store_key,
        artifact.state,
        artifact.created_at,
        artifact.quarantine_reason,
      ]);
      return this.requireById(artifact.id, executor);
    });
  }

  addLink(linkInput: ArtifactLink, transaction?: SqliteExecutorPort): ArtifactLink {
    const link = ArtifactLinkSchema.parse(linkInput);
    return inTransaction(this.connection, transaction, (executor) => {
      const existing = this.getLinkById(link.id, executor);
      if (existing !== null) {
        if (JSON.stringify(existing) === JSON.stringify(link)) return existing;
        throw new CoreRepositoryError("invalid_aggregate", `Artifact link ${link.id} already has different metadata`);
      }
      assertAnalysisMutable(executor, link.analysis_version_id);
      if (analysisSchemaVersion(executor, link.analysis_version_id) !== link.schema_version) {
        throw new CoreRepositoryError("invalid_aggregate", "Artifact link schema must match its analysis");
      }
      if (executor.prepare("SELECT id FROM artifacts WHERE id = ?").get([link.artifact_id]) === undefined) {
        throw new CoreRepositoryError("artifact_not_found", `Artifact ${link.artifact_id} was not found`);
      }
      const provenance = executor.prepare(
        "SELECT analysis_version_id FROM provenance WHERE id = ?",
      ).get([link.provenance_id]);
      if (provenance === undefined
          || requiredString(provenance, "analysis_version_id") !== link.analysis_version_id) {
        throw new CoreRepositoryError("invalid_aggregate", "Artifact provenance must belong to the same analysis");
      }
      executor.prepare(
        `INSERT INTO artifact_links(id, artifact_id, analysis_version_id, role, provenance_id)
         VALUES (?, ?, ?, ?, ?)`,
      ).run([
        link.id,
        link.artifact_id,
        link.analysis_version_id,
        link.role,
        link.provenance_id,
      ]);
      return this.requireLink(link.id, executor);
    });
  }

  getById(id: string, transaction?: SqliteExecutorPort): ArtifactRecord | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT artifact.id, artifact.sha256, artifact.byte_size, artifact.media_type,
              artifact.store_key, artifact.state, artifact.created_at, artifact.quarantine_reason,
              COALESCE(analysis.schema_version, '1.0') AS schema_version
         FROM artifacts AS artifact
         LEFT JOIN artifact_links AS link ON link.artifact_id = artifact.id
         LEFT JOIN analysis_versions AS analysis ON analysis.id = link.analysis_version_id
        WHERE artifact.id = ?
        ORDER BY link.id LIMIT 1`,
    ).get([id]);
    return row === undefined ? null : parseArtifact(row);
  }

  getAggregate(id: string, transaction?: SqliteExecutorPort): ArtifactMetadataAggregate | null {
    const executor = transaction ?? this.connection;
    const artifact = this.getById(id, executor);
    return artifact === null ? null : { artifact, links: this.listLinks(id, executor) };
  }

  listByAnalysis(
    analysisVersionId: string,
    transaction?: SqliteExecutorPort,
  ): ArtifactMetadataAggregate[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      "SELECT DISTINCT artifact_id FROM artifact_links WHERE analysis_version_id = ? ORDER BY artifact_id",
    ).all([analysisVersionId]).map((row) => {
      const aggregate = this.getAggregate(requiredString(row, "artifact_id"), executor);
      if (aggregate === null) {
        throw new CoreRepositoryError("artifact_not_found", "Artifact link references missing metadata");
      }
      return aggregate;
    });
  }

  getActiveByChecksum(sha256: string, transaction?: SqliteExecutorPort): ArtifactRecord | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      "SELECT id FROM artifacts WHERE sha256 = ? AND state = 'active'",
    ).get([sha256]);
    return row === undefined ? null : this.getById(requiredString(row, "id"), executor);
  }

  listByStoreKey(storeKey: string, transaction?: SqliteExecutorPort): ArtifactRecord[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      "SELECT id FROM artifacts WHERE store_key = ? ORDER BY id",
    ).all([storeKey]).map((row) => this.requireById(requiredString(row, "id"), executor));
  }

  getLinkById(id: string, transaction?: SqliteExecutorPort): ArtifactLink | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT link.id, link.artifact_id, link.analysis_version_id, link.role,
              link.provenance_id, analysis.schema_version
         FROM artifact_links AS link
         JOIN analysis_versions AS analysis ON analysis.id = link.analysis_version_id
        WHERE link.id = ?`,
    ).get([id]);
    return row === undefined ? null : parseArtifactLink(row);
  }

  listLinks(artifactId: string, transaction?: SqliteExecutorPort): ArtifactLink[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      `SELECT link.id, link.artifact_id, link.analysis_version_id, link.role,
              link.provenance_id, analysis.schema_version
         FROM artifact_links AS link
         JOIN analysis_versions AS analysis ON analysis.id = link.analysis_version_id
        WHERE link.artifact_id = ? ORDER BY link.id`,
    ).all([artifactId]).map(parseArtifactLink);
  }

  activate(id: string, transaction?: SqliteExecutorPort): ArtifactRecord {
    return this.transition(id, "active", null, transaction);
  }

  quarantine(id: string, reason: string, transaction?: SqliteExecutorPort): ArtifactRecord {
    if (reason.trim().length === 0) {
      throw new CoreRepositoryError("invalid_aggregate", "Quarantine reason cannot be empty");
    }
    return this.transition(id, "quarantined", reason, transaction);
  }

  markFailed(id: string, transaction?: SqliteExecutorPort): ArtifactRecord {
    return this.transition(id, "failed", null, transaction);
  }

  quarantineAndInvalidate(
    id: string,
    reason: string,
    transaction?: SqliteExecutorPort,
  ): ArtifactInvalidationResult {
    return inTransaction(this.connection, transaction, (executor) => {
      const artifact = this.quarantine(id, reason, executor);
      const rows = executor.prepare(
        `SELECT id FROM geometry_records
          WHERE active_glb_artifact_id = ? AND status IN ('validated', 'active')
          ORDER BY id`,
      ).all([id]);
      const invalidatedGeometryRecordIds = rows.map((row) => requiredString(row, "id"));
      executor.prepare(
        `UPDATE geometry_records SET status = 'excluded'
          WHERE active_glb_artifact_id = ? AND status IN ('validated', 'active')`,
      ).run([id]);
      return { artifact, invalidatedGeometryRecordIds };
    });
  }

  markFailedAndInvalidate(
    id: string,
    transaction?: SqliteExecutorPort,
  ): ArtifactInvalidationResult {
    return inTransaction(this.connection, transaction, (executor) => {
      const artifact = this.markFailed(id, executor);
      const rows = executor.prepare(
        `SELECT id FROM geometry_records
          WHERE active_glb_artifact_id = ? AND status IN ('validated', 'active')
          ORDER BY id`,
      ).all([id]);
      const invalidatedGeometryRecordIds = rows.map((row) => requiredString(row, "id"));
      executor.prepare(
        `UPDATE geometry_records SET status = 'excluded'
          WHERE active_glb_artifact_id = ? AND status IN ('validated', 'active')`,
      ).run([id]);
      return { artifact, invalidatedGeometryRecordIds };
    });
  }

  claimStaleUnlinkedPending(
    storeKey: string,
    before: string,
    transaction?: SqliteExecutorPort,
  ): ArtifactSweepClaim {
    if (!Number.isFinite(Date.parse(before))) {
      throw new CoreRepositoryError("invalid_aggregate", "Sweep cutoff must be a timestamp");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      const artifacts = this.listByStoreKey(storeKey, executor);
      if (artifacts.length === 0) {
        return { disposition: "delete", artifactIds: [], reason: "untracked" };
      }
      if (artifacts.some((artifact) => artifact.state === "active")) {
        return { disposition: "preserve", artifactIds: artifacts.map((artifact) => artifact.id), reason: "active" };
      }
      const linked = executor.prepare(
        `SELECT COUNT(*) AS count FROM artifact_links AS link
          JOIN artifacts AS artifact ON artifact.id = link.artifact_id
         WHERE artifact.store_key = ?`,
      ).get([storeKey]);
      if (Number(linked?.count ?? 0) > 0) {
        return { disposition: "preserve", artifactIds: artifacts.map((artifact) => artifact.id), reason: "linked" };
      }
      const pending = artifacts.filter((artifact) => artifact.state === "pending");
      if (pending.some((artifact) => Date.parse(artifact.created_at) >= Date.parse(before))) {
        return { disposition: "preserve", artifactIds: artifacts.map((artifact) => artifact.id), reason: "not_stale" };
      }
      for (const artifact of pending) this.markFailed(artifact.id, executor);
      return {
        disposition: "delete",
        artifactIds: artifacts.map((artifact) => artifact.id),
        reason: "stale_unlinked",
      };
    });
  }

  private transition(
    id: string,
    target: "active" | "quarantined" | "failed",
    reason: string | null,
    transaction?: SqliteExecutorPort,
  ): ArtifactRecord {
    return inTransaction(this.connection, transaction, (executor) => {
      const current = this.requireById(id, executor);
      if (current.state === target && current.quarantine_reason === reason) return current;
      const allowed = target === "quarantined"
        ? current.state !== "quarantined"
        : current.state === "pending";
      if (!allowed) {
        throw new CoreRepositoryError(
          "invalid_artifact_transition",
          `Artifact ${id} cannot transition from ${current.state} to ${target}`,
        );
      }
      executor.prepare(
        "UPDATE artifacts SET state = ?, quarantine_reason = ? WHERE id = ?",
      ).run([target, reason, id]);
      return this.requireById(id, executor);
    });
  }

  private requireById(id: string, executor: SqliteExecutorPort): ArtifactRecord {
    const artifact = this.getById(id, executor);
    if (artifact === null) {
      throw new CoreRepositoryError("artifact_not_found", `Artifact ${id} was not found`);
    }
    return artifact;
  }

  private requireLink(id: string, executor: SqliteExecutorPort): ArtifactLink {
    const row = executor.prepare(
      `SELECT link.id, link.artifact_id, link.analysis_version_id, link.role,
              link.provenance_id, analysis.schema_version
         FROM artifact_links AS link
         JOIN analysis_versions AS analysis ON analysis.id = link.analysis_version_id
        WHERE link.id = ?`,
    ).get([id]);
    if (row === undefined) {
      throw new CoreRepositoryError("invalid_aggregate", `Artifact link ${id} was not found after insertion`);
    }
    return parseArtifactLink(row);
  }
}

function parseEvidence(row: SqliteRow): EvidenceRecord {
  return EvidenceRecordSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    attribute_id: requiredString(row, "attribute_id"),
    origin: requiredString(row, "origin"),
    source_id: nullableString(row, "source_id"),
    artifact_id: nullableString(row, "artifact_id"),
    polarity: requiredString(row, "polarity"),
    source_pointer: nullableString(row, "source_pointer"),
    applicability: parseJson(row.applicability_json, "applicability_json"),
    observed_value: parseJson(row.observed_value_json, "observed_value_json"),
  });
}

function parseAttribute(row: SqliteRow, evidenceIds: readonly string[]): TechnicalAttribute {
  return TechnicalAttributeSchema.parse({
    schema_version: requiredString(row, "schema_version"),
    id: requiredString(row, "id"),
    entity_id: requiredString(row, "entity_id"),
    path: requiredString(row, "path"),
    value: row.value_json === null ? null : parseJson(row.value_json, "value_json"),
    value_type: requiredString(row, "value_type"),
    unit: nullableString(row, "unit"),
    state: requiredString(row, "state"),
    quality: requiredString(row, "quality"),
    applicability: parseJson(row.applicability_json, "applicability_json"),
    evidence_ids: evidenceIds,
    derivation: row.derivation_json === null ? null : parseJson(row.derivation_json, "derivation_json"),
  });
}

export class EvidenceRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  saveClaim(input: EvidenceClaimAggregate, transaction?: SqliteExecutorPort): EvidenceClaimAggregate {
    const attribute = TechnicalAttributeSchema.parse(input.attribute);
    const evidenceRecords = input.evidenceRecords.map((record) => EvidenceRecordSchema.parse(record));
    unique(evidenceRecords.map((record) => record.id), "Evidence");
    if (!sameSet(attribute.evidence_ids, evidenceRecords.map((record) => record.id))
        || evidenceRecords.some((record) => record.attribute_id !== attribute.id)) {
      throw new CoreRepositoryError(
        "invalid_aggregate",
        "Attribute evidence identifiers must exactly match the evidence aggregate",
      );
    }

    return inTransaction(this.connection, transaction, (executor) => {
      assertAnalysisMutable(executor, input.analysisVersionId);
      if (analysisSchemaVersion(executor, input.analysisVersionId) !== attribute.schema_version) {
        throw new CoreRepositoryError("invalid_aggregate", "Attribute schema must match its analysis");
      }
      const entity = executor.prepare(
        "SELECT kind FROM entities WHERE id = ? AND analysis_version_id = ?",
      ).get([attribute.entity_id, input.analysisVersionId]);
      if (entity === undefined) {
        throw new CoreRepositoryError("invalid_aggregate", "Attribute entity is outside its analysis");
      }
      const definition = TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1[attribute.path];
      if (!(definition.entity_kinds as readonly string[]).includes(requiredString(entity, "kind"))) {
        throw new CoreRepositoryError("invalid_aggregate", "Attribute path is not valid for its entity kind");
      }
      const existingAttributeId = this.scopedAttributeId(
        executor,
        input.analysisVersionId,
        attribute.entity_id,
        attribute.path,
        attribute.applicability,
      );
      const persistedAttributeId = existingAttributeId ?? attribute.id;
      if (existingAttributeId === null) {
        executor.prepare(
          `INSERT INTO technical_attributes(
             id, analysis_version_id, entity_id, path, value_json, value_type, unit, state,
             quality, applicability_json, derivation_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run([
          attribute.id,
          input.analysisVersionId,
          attribute.entity_id,
          attribute.path,
          attribute.value === null ? null : jsonText(attribute.value),
          attribute.value_type,
          attribute.unit,
          attribute.state,
          attribute.quality,
          jsonText(attribute.applicability),
          attribute.derivation === null ? null : jsonText(attribute.derivation),
        ]);
      }
      for (const evidence of evidenceRecords) {
        this.insertEvidence(executor, input.analysisVersionId, {
          ...evidence,
          attribute_id: persistedAttributeId,
        });
      }
      return this.requireClaim(persistedAttributeId, executor);
    });
  }

  /**
   * Persists the single active projection for one analysis/entity/path/applicability scope.
   * Original claims remain append-only in evidence_records; projection reduction never rewrites them.
   */
  saveActiveProjection(
    analysisVersionId: string,
    projectionInput: TechnicalAttribute,
    transaction?: SqliteExecutorPort,
  ): EvidenceClaimAggregate {
    const projection = TechnicalAttributeSchema.parse(projectionInput);
    return inTransaction(this.connection, transaction, (executor) => {
      assertAnalysisMutable(executor, analysisVersionId);
      if (analysisSchemaVersion(executor, analysisVersionId) !== projection.schema_version) {
        throw new CoreRepositoryError("invalid_aggregate", "Attribute schema must match its analysis");
      }
      const entity = executor.prepare(
        "SELECT kind FROM entities WHERE id = ? AND analysis_version_id = ?",
      ).get([projection.entity_id, analysisVersionId]);
      if (entity === undefined) {
        throw new CoreRepositoryError("invalid_aggregate", "Attribute entity is outside its analysis");
      }
      const definition = TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1[projection.path];
      if (!(definition.entity_kinds as readonly string[]).includes(requiredString(entity, "kind"))) {
        throw new CoreRepositoryError("invalid_aggregate", "Attribute path is not valid for its entity kind");
      }

      const existingAttributeId = this.scopedAttributeId(
        executor,
        analysisVersionId,
        projection.entity_id,
        projection.path,
        projection.applicability,
      );
      const persistedAttributeId = existingAttributeId ?? projection.id;
      if (existingAttributeId === null) {
        executor.prepare(
          `INSERT INTO technical_attributes(
             id, analysis_version_id, entity_id, path, value_json, value_type, unit, state,
             quality, applicability_json, derivation_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run([
          persistedAttributeId,
          analysisVersionId,
          projection.entity_id,
          projection.path,
          projection.value === null ? null : jsonText(projection.value),
          projection.value_type,
          projection.unit,
          projection.state,
          projection.quality,
          jsonText(projection.applicability),
          projection.derivation === null ? null : jsonText(projection.derivation),
        ]);
      } else {
        executor.prepare(
          `UPDATE technical_attributes
              SET value_json = ?, value_type = ?, unit = ?, state = ?, quality = ?, derivation_json = ?
            WHERE id = ?`,
        ).run([
          projection.value === null ? null : jsonText(projection.value),
          projection.value_type,
          projection.unit,
          projection.state,
          projection.quality,
          projection.derivation === null ? null : jsonText(projection.derivation),
          persistedAttributeId,
        ]);
      }
      return this.requireClaim(persistedAttributeId, executor);
    });
  }

  appendEvidence(
    attributeId: string,
    evidenceInput: EvidenceRecord,
    transaction?: SqliteExecutorPort,
  ): EvidenceClaimAggregate {
    const evidence = EvidenceRecordSchema.parse(evidenceInput);
    if (evidence.attribute_id !== attributeId) {
      throw new CoreRepositoryError("invalid_aggregate", "Evidence must identify the target attribute");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      const analysisVersionId = analysisIdForAttribute(executor, attributeId);
      assertAnalysisMutable(executor, analysisVersionId);
      this.insertEvidence(executor, analysisVersionId, evidence);
      return this.requireClaim(attributeId, executor);
    });
  }

  getClaim(attributeId: string, transaction?: SqliteExecutorPort): EvidenceClaimAggregate | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT attribute.id, attribute.analysis_version_id, attribute.entity_id, attribute.path,
              attribute.value_json, attribute.value_type, attribute.unit, attribute.state,
              attribute.quality, attribute.applicability_json, attribute.derivation_json,
              analysis.schema_version
         FROM technical_attributes AS attribute
         JOIN analysis_versions AS analysis ON analysis.id = attribute.analysis_version_id
        WHERE attribute.id = ?`,
    ).get([attributeId]);
    if (row === undefined) return null;
    const evidenceRecords = this.listEvidence(attributeId, executor);
    return {
      analysisVersionId: requiredString(row, "analysis_version_id"),
      attribute: parseAttribute(row, evidenceRecords.map((record) => record.id)),
      evidenceRecords,
    };
  }

  listClaims(analysisVersionId: string, transaction?: SqliteExecutorPort): EvidenceClaimAggregate[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      "SELECT id FROM technical_attributes WHERE analysis_version_id = ? ORDER BY id",
    ).all([analysisVersionId]).map((row) => this.requireClaim(requiredString(row, "id"), executor));
  }

  createContradiction(
    contradictionInput: ContradictionRecord,
    transaction?: SqliteExecutorPort,
  ): ContradictionRecord {
    const contradiction = ContradictionRecordSchema.parse(contradictionInput);
    if (contradiction.status !== "unresolved" || contradiction.resolution_history.length !== 0) {
      throw new CoreRepositoryError(
        "invalid_aggregate",
        "Contradictions must be created unresolved and resolved by appending history",
      );
    }
    unique(contradiction.affected_attribute_ids, "Affected attribute");
    unique(contradiction.claim_evidence_ids, "Contradiction claim");
    return inTransaction(this.connection, transaction, (executor) => {
      assertAnalysisMutable(executor, contradiction.analysis_version_id);
      if (analysisSchemaVersion(executor, contradiction.analysis_version_id) !== contradiction.schema_version) {
        throw new CoreRepositoryError("invalid_aggregate", "Contradiction schema must match its analysis");
      }
      const affectedAttributeIds = contradiction.claim_evidence_ids.map((evidenceId) => {
        const row = executor.prepare(
          `SELECT attribute.id, attribute.analysis_version_id
             FROM evidence_records AS evidence
             JOIN technical_attributes AS attribute ON attribute.id = evidence.attribute_id
            WHERE evidence.id = ?`,
        ).get([evidenceId]);
        if (row === undefined
            || requiredString(row, "analysis_version_id") !== contradiction.analysis_version_id) {
          throw new CoreRepositoryError("invalid_aggregate", "Contradiction claim is outside its analysis");
        }
        return requiredString(row, "id");
      });
      if (!sameSet(contradiction.affected_attribute_ids, [...new Set(affectedAttributeIds)])) {
        throw new CoreRepositoryError(
          "invalid_aggregate",
          "Affected attributes must exactly match contradiction claim evidence",
        );
      }
      executor.prepare(
        `INSERT INTO contradictions(
           id, analysis_version_id, status, affected_path, applicability_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run([
        contradiction.id,
        contradiction.analysis_version_id,
        contradiction.status,
        contradiction.affected_path,
        jsonText(contradiction.applicability),
        contradiction.created_at,
      ]);
      const insertClaim = executor.prepare(
        "INSERT INTO contradiction_claims(contradiction_id, evidence_id) VALUES (?, ?)",
      );
      for (const evidenceId of contradiction.claim_evidence_ids) {
        insertClaim.run([contradiction.id, evidenceId]);
      }
      return this.requireContradiction(contradiction.id, executor);
    });
  }

  appendResolution(
    input: PersistedContradictionResolution,
    transaction?: SqliteExecutorPort,
  ): ContradictionRecord {
    if (input.id.trim().length === 0 || input.contradictionId.trim().length === 0) {
      throw new CoreRepositoryError("invalid_aggregate", "Resolution identifiers cannot be empty");
    }
    const resolution = ContradictionResolutionSchema.parse(input.resolution);
    return inTransaction(this.connection, transaction, (executor) => {
      const contradiction = executor.prepare(
        "SELECT analysis_version_id FROM contradictions WHERE id = ?",
      ).get([input.contradictionId]);
      if (contradiction === undefined) {
        throw new CoreRepositoryError(
          "contradiction_not_found",
          `Contradiction ${input.contradictionId} was not found`,
        );
      }
      const analysisVersionId = requiredString(contradiction, "analysis_version_id");
      assertAnalysisMutable(executor, analysisVersionId);
      const resolvingEvidence = executor.prepare(
        `SELECT attribute.analysis_version_id
           FROM evidence_records AS evidence
           JOIN technical_attributes AS attribute ON attribute.id = evidence.attribute_id
          WHERE evidence.id = ?`,
      ).get([resolution.resolving_evidence_id]);
      if (resolvingEvidence === undefined
          || requiredString(resolvingEvidence, "analysis_version_id") !== analysisVersionId) {
        throw new CoreRepositoryError("invalid_aggregate", "Resolving evidence is outside the contradiction analysis");
      }
      executor.prepare(
        `INSERT INTO contradiction_resolutions(
           id, contradiction_id, rationale, resolving_evidence_id, resolver, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run([
        input.id,
        input.contradictionId,
        resolution.rationale,
        resolution.resolving_evidence_id,
        resolution.resolver,
        resolution.resolved_at,
      ]);
      executor.prepare("UPDATE contradictions SET status = 'resolved' WHERE id = ?")
        .run([input.contradictionId]);
      return this.requireContradiction(input.contradictionId, executor);
    });
  }

  getContradiction(id: string, transaction?: SqliteExecutorPort): ContradictionRecord | null {
    const executor = transaction ?? this.connection;
    const row = executor.prepare(
      `SELECT contradiction.id, contradiction.analysis_version_id, contradiction.status,
              contradiction.affected_path, contradiction.applicability_json,
              contradiction.created_at, analysis.schema_version
         FROM contradictions AS contradiction
         JOIN analysis_versions AS analysis ON analysis.id = contradiction.analysis_version_id
        WHERE contradiction.id = ?`,
    ).get([id]);
    if (row === undefined) return null;
    const claims = executor.prepare(
      `SELECT claim.evidence_id, evidence.attribute_id
         FROM contradiction_claims AS claim
         JOIN evidence_records AS evidence ON evidence.id = claim.evidence_id
        WHERE claim.contradiction_id = ? ORDER BY claim.evidence_id`,
    ).all([id]);
    const resolutions = executor.prepare(
      `SELECT rationale, resolving_evidence_id, resolver, resolved_at
         FROM contradiction_resolutions
        WHERE contradiction_id = ? ORDER BY resolved_at, id`,
    ).all([id]).map((resolutionRow) => ContradictionResolutionSchema.parse({
      rationale: requiredString(resolutionRow, "rationale"),
      resolving_evidence_id: requiredString(resolutionRow, "resolving_evidence_id"),
      resolver: requiredString(resolutionRow, "resolver"),
      resolved_at: requiredString(resolutionRow, "resolved_at"),
    }));
    return ContradictionRecordSchema.parse({
      schema_version: requiredString(row, "schema_version"),
      id: requiredString(row, "id"),
      analysis_version_id: requiredString(row, "analysis_version_id"),
      status: requiredString(row, "status"),
      affected_path: requiredString(row, "affected_path"),
      affected_attribute_ids: [...new Set(claims.map((claim) => requiredString(claim, "attribute_id")))].sort(),
      claim_evidence_ids: claims.map((claim) => requiredString(claim, "evidence_id")),
      applicability: parseJson(row.applicability_json, "applicability_json"),
      created_at: requiredString(row, "created_at"),
      resolution_history: resolutions,
    });
  }

  listContradictions(
    analysisVersionId: string,
    transaction?: SqliteExecutorPort,
  ): ContradictionRecord[] {
    const executor = transaction ?? this.connection;
    return executor.prepare(
      "SELECT id FROM contradictions WHERE analysis_version_id = ? ORDER BY created_at, id",
    ).all([analysisVersionId]).map((row) => this.requireContradiction(requiredString(row, "id"), executor));
  }

  private scopedAttributeId(
    executor: SqliteExecutorPort,
    analysisVersionId: string,
    entityId: string,
    path: string,
    applicability: TechnicalAttribute["applicability"],
  ): string | null {
    const row = executor.prepare(
      `SELECT id FROM technical_attributes
        WHERE analysis_version_id = ? AND entity_id = ? AND path = ? AND applicability_json = ?`,
    ).get([analysisVersionId, entityId, path, jsonText(applicability)]);
    return row === undefined ? null : requiredString(row, "id");
  }

  private insertEvidence(
    executor: SqliteExecutorPort,
    analysisVersionId: string,
    evidence: EvidenceRecord,
  ): void {
    if (analysisIdForAttribute(executor, evidence.attribute_id) !== analysisVersionId) {
      throw new CoreRepositoryError("invalid_aggregate", "Evidence attribute is outside its analysis");
    }
    if (evidence.schema_version !== analysisSchemaVersion(executor, analysisVersionId)) {
      throw new CoreRepositoryError("invalid_aggregate", "Evidence schema must match its analysis");
    }
    if (evidence.source_id !== null && analysisIdForSource(executor, evidence.source_id) !== analysisVersionId) {
      throw new CoreRepositoryError("invalid_aggregate", "Evidence source is outside its analysis");
    }
    if (evidence.artifact_id !== null
        && executor.prepare("SELECT id FROM artifacts WHERE id = ?").get([evidence.artifact_id]) === undefined) {
      throw new CoreRepositoryError("artifact_not_found", `Artifact ${evidence.artifact_id} was not found`);
    }
    executor.prepare(
      `INSERT INTO evidence_records(
         id, attribute_id, origin, source_id, artifact_id, polarity, source_pointer,
         applicability_json, observed_value_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run([
      evidence.id,
      evidence.attribute_id,
      evidence.origin,
      evidence.source_id,
      evidence.artifact_id,
      evidence.polarity,
      evidence.source_pointer,
      jsonText(evidence.applicability),
      jsonText(evidence.observed_value),
    ]);
  }

  private listEvidence(attributeId: string, executor: SqliteExecutorPort): EvidenceRecord[] {
    return executor.prepare(
      `SELECT evidence.id, evidence.attribute_id, evidence.origin, evidence.source_id,
              evidence.artifact_id, evidence.polarity, evidence.source_pointer,
              evidence.applicability_json, evidence.observed_value_json, analysis.schema_version
         FROM evidence_records AS evidence
         JOIN technical_attributes AS attribute ON attribute.id = evidence.attribute_id
         JOIN analysis_versions AS analysis ON analysis.id = attribute.analysis_version_id
        WHERE evidence.attribute_id = ? ORDER BY evidence.id`,
    ).all([attributeId]).map(parseEvidence);
  }

  private requireClaim(attributeId: string, executor: SqliteExecutorPort): EvidenceClaimAggregate {
    const claim = this.getClaim(attributeId, executor);
    if (claim === null) {
      throw new CoreRepositoryError("evidence_not_found", `Attribute ${attributeId} was not found`);
    }
    return claim;
  }

  private requireContradiction(id: string, executor: SqliteExecutorPort): ContradictionRecord {
    const contradiction = this.getContradiction(id, executor);
    if (contradiction === null) {
      throw new CoreRepositoryError("contradiction_not_found", `Contradiction ${id} was not found`);
    }
    return contradiction;
  }
}
