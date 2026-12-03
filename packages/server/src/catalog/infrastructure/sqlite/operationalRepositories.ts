import {
  AttemptReservationSchema,
  BudgetAuthorizationSchema,
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  CreditRecordSchema,
  HookRecordSchema,
  IdempotencyRecordSchema,
  OperationalRecordSchema,
  PreflightManifestSchema,
  PreflightReviewSchema,
  ProcessingJobSchema,
  ProcessingTransitionSchema,
  ValidationRecordSchema,
  ValidationRequestAttachmentSchema,
  type AttemptReservation,
  type BudgetAuthorization,
  type CreditRecord,
  type HookRecord,
  type IdempotencyRecord,
  type OperationalRecord,
  type PreflightManifest,
  type PreflightReview,
  type ProcessingJob,
  type ProcessingJobState,
  type ProcessingTransition,
  type ValidationRecord,
  type ValidationRequestAttachment,
} from "@btc/shared";
import type { SqliteConnectionPort, SqliteExecutorPort, SqliteRow } from "../../ports";

export type OperationalRepositoryErrorCode =
  | "aggregate_not_found"
  | "authorization_inactive"
  | "authorization_mismatch"
  | "budget_exceeded"
  | "idempotency_conflict"
  | "invalid_aggregate"
  | "invalid_transition"
  | "lease_held"
  | "lease_not_owned"
  | "manifest_mismatch"
  | "operation_in_progress"
  | "request_attachment_mismatch";

export class OperationalRepositoryError extends Error {
  constructor(readonly code: OperationalRepositoryErrorCode, message: string) {
    super(message);
    this.name = "OperationalRepositoryError";
  }
}

function requiredString(row: SqliteRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw new OperationalRepositoryError("invalid_aggregate", `Expected non-empty ${column}`);
  }
  return value;
}

function nullableString(row: SqliteRow, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw new OperationalRepositoryError("invalid_aggregate", `Expected nullable ${column}`);
  }
  return value;
}

function integer(row: SqliteRow, column: string): number {
  const value = Number(row[column]);
  if (!Number.isSafeInteger(value)) {
    throw new OperationalRepositoryError("invalid_aggregate", `Expected integer ${column}`);
  }
  return value;
}

function finiteNumber(row: SqliteRow, column: string): number {
  const value = Number(row[column]);
  if (!Number.isFinite(value)) {
    throw new OperationalRepositoryError("invalid_aggregate", `Expected finite ${column}`);
  }
  return value;
}

function nullableNumber(row: SqliteRow, column: string): number | null {
  if (row[column] === null) return null;
  return finiteNumber(row, column);
}

function jsonText(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) throw new OperationalRepositoryError("invalid_aggregate", "Value is not JSON serializable");
  return text;
}

function parseJson(value: unknown, column: string): unknown {
  if (typeof value !== "string") {
    throw new OperationalRepositoryError("invalid_aggregate", `Expected JSON text in ${column}`);
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new OperationalRepositoryError("invalid_aggregate", `Stored ${column} is not valid JSON`);
  }
}

function assertTimestamp(value: string, field: string): void {
  if (!Number.isFinite(Date.parse(value))) {
    throw new OperationalRepositoryError("invalid_aggregate", `${field} must be a valid timestamp`);
  }
}

function assertNonEmpty(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new OperationalRepositoryError("invalid_aggregate", `${field} cannot be empty`);
  }
}

function inTransaction<T>(
  connection: SqliteConnectionPort,
  transaction: SqliteExecutorPort | undefined,
  action: (executor: SqliteExecutorPort) => T,
): T {
  return transaction === undefined ? connection.transaction("immediate", action) : action(transaction);
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

const TERMINAL_JOB_STATES = new Set<ProcessingJobState>(["failed", "ready", "partial", "superseded"]);
const FAILURE_JOB_STATES = new Set<ProcessingJobState>(["blocked_authorization", "retryable_failure", "failed"]);
const FORWARD_JOB_TRANSITIONS: Readonly<Partial<Record<ProcessingJobState, readonly ProcessingJobState[]>>> = {
  queued: ["matching_catalog"],
  matching_catalog: ["discovering_sources", "publishing"],
  discovering_sources: ["retrieving_sources", "normalizing_evidence"],
  retrieving_sources: ["normalizing_evidence"],
  normalizing_evidence: ["verifying_identity"],
  verifying_identity: ["discovering_cad", "compiling_cards"],
  discovering_cad: ["retrieving_cad", "building_fallback"],
  retrieving_cad: ["converting_cad", "building_fallback"],
  converting_cad: ["validating_geometry", "building_fallback"],
  building_fallback: ["validating_geometry"],
  validating_geometry: ["compiling_cards"],
  compiling_cards: ["publishing"],
  publishing: ["ready", "partial"],
  blocked_authorization: ["retryable_failure", "failed"],
  retryable_failure: [
    "discovering_sources", "retrieving_sources", "discovering_cad", "retrieving_cad",
    "converting_cad", "building_fallback", "validating_geometry", "compiling_cards", "publishing", "failed",
  ],
  ready: ["superseded"],
  partial: ["superseded"],
};

export function isLegalProcessingTransition(from: ProcessingJobState, to: ProcessingJobState): boolean {
  return FAILURE_JOB_STATES.has(to) && !TERMINAL_JOB_STATES.has(from)
    ? true
    : (FORWARD_JOB_TRANSITIONS[from]?.includes(to) ?? false);
}

function parseJob(row: SqliteRow): ProcessingJob {
  return ProcessingJobSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: requiredString(row, "id"),
    analysis_version_id: requiredString(row, "analysis_version_id"),
    predecessor_analysis_version_id: nullableString(row, "predecessor_analysis_version_id"),
    kind: requiredString(row, "kind"),
    fingerprint: requiredString(row, "fingerprint"),
    state: requiredString(row, "state"),
    current_step: nullableString(row, "current_step"),
    lease_owner: nullableString(row, "lease_owner"),
    lease_until: nullableString(row, "lease_until"),
    catalog_entry_id: nullableString(row, "catalog_entry_id"),
    created_at: requiredString(row, "created_at"),
    updated_at: requiredString(row, "updated_at"),
  });
}

function jobSelect(): string {
  return `SELECT id, analysis_version_id, predecessor_analysis_version_id, catalog_entry_id,
                 kind, fingerprint, state, current_step, lease_owner, lease_until, created_at, updated_at
            FROM processing_jobs`;
}

export interface JobLeaseInput {
  readonly jobId: string;
  readonly owner: string;
  readonly now: string;
  readonly leaseUntil: string;
}

export interface JobLeaseResult {
  readonly acquired: boolean;
  readonly recovered: boolean;
  readonly job: ProcessingJob;
}

export interface AppendTransitionOptions {
  readonly leaseOwner?: string;
  readonly currentStep?: string | null;
  readonly catalogEntryId?: string | null;
}

export class JobRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  create(input: ProcessingJob, transaction?: SqliteExecutorPort): ProcessingJob {
    const job = ProcessingJobSchema.parse(input);
    return inTransaction(this.connection, transaction, (executor) => {
      executor.prepare(
        `INSERT INTO processing_jobs(
           id, analysis_version_id, predecessor_analysis_version_id, catalog_entry_id, kind,
           fingerprint, state, current_step, lease_owner, lease_until, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        job.id, job.analysis_version_id, job.predecessor_analysis_version_id, job.catalog_entry_id,
        job.kind, job.fingerprint, job.state, job.current_step, job.lease_owner, job.lease_until,
        job.created_at, job.updated_at,
      ]);
      return job;
    });
  }

  getById(id: string, transaction?: SqliteExecutorPort): ProcessingJob | null {
    const row = (transaction ?? this.connection).prepare(`${jobSelect()} WHERE id = ?`).get([id]);
    return row === undefined ? null : parseJob(row);
  }

  getByAnalysisVersionId(analysisVersionId: string, transaction?: SqliteExecutorPort): ProcessingJob | null {
    const row = (transaction ?? this.connection).prepare(
      `${jobSelect()} WHERE analysis_version_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).get([analysisVersionId]);
    return row === undefined ? null : parseJob(row);
  }

  acquireLease(input: JobLeaseInput, transaction?: SqliteExecutorPort): JobLeaseResult {
    assertNonEmpty(input.owner, "owner");
    assertTimestamp(input.now, "now");
    assertTimestamp(input.leaseUntil, "leaseUntil");
    if (Date.parse(input.leaseUntil) <= Date.parse(input.now)) {
      throw new OperationalRepositoryError("invalid_aggregate", "Lease expiry must follow acquisition time");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      const current = this.requireById(input.jobId, executor);
      const activeOtherLease = current.lease_owner !== null
        && current.lease_owner !== input.owner
        && Date.parse(current.lease_until!) > Date.parse(input.now);
      if (activeOtherLease || TERMINAL_JOB_STATES.has(current.state)) {
        return { acquired: false, recovered: false, job: current };
      }
      const recovered = current.lease_owner !== null
        && current.lease_owner !== input.owner
        && Date.parse(current.lease_until!) <= Date.parse(input.now);
      executor.prepare(
        "UPDATE processing_jobs SET lease_owner = ?, lease_until = ?, updated_at = ? WHERE id = ?",
      ).run([input.owner, input.leaseUntil, input.now, input.jobId]);
      return { acquired: true, recovered, job: this.requireById(input.jobId, executor) };
    });
  }

  releaseLease(jobId: string, owner: string, releasedAt: string, transaction?: SqliteExecutorPort): ProcessingJob {
    assertNonEmpty(owner, "owner");
    assertTimestamp(releasedAt, "releasedAt");
    return inTransaction(this.connection, transaction, (executor) => {
      const current = this.requireById(jobId, executor);
      if (current.lease_owner !== owner) {
        throw new OperationalRepositoryError("lease_not_owned", `Job ${jobId} is not leased by ${owner}`);
      }
      executor.prepare(
        "UPDATE processing_jobs SET lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?",
      ).run([releasedAt, jobId]);
      return this.requireById(jobId, executor);
    });
  }

  appendTransition(
    input: ProcessingTransition,
    options: AppendTransitionOptions = {},
    transaction?: SqliteExecutorPort,
  ): ProcessingTransition {
    const transition = ProcessingTransitionSchema.parse(input);
    return inTransaction(this.connection, transaction, (executor) => {
      const job = this.requireById(transition.job_id, executor);
      if (options.leaseOwner !== undefined && job.lease_owner !== options.leaseOwner) {
        throw new OperationalRepositoryError("lease_not_owned", `Job ${job.id} lease owner does not match`);
      }
      const priorCount = integer(
        executor.prepare("SELECT COUNT(*) AS count FROM processing_transitions WHERE job_id = ?").get([job.id])!,
        "count",
      );
      const initialAudit = transition.from_state === null && priorCount === 0 && transition.to_state === job.state;
      if (!initialAudit) {
        if (transition.from_state !== job.state || !isLegalProcessingTransition(job.state, transition.to_state)) {
          throw new OperationalRepositoryError(
            "invalid_transition",
            `Illegal processing transition ${String(transition.from_state)} -> ${transition.to_state}`,
          );
        }
      }
      executor.prepare(
        `INSERT INTO processing_transitions(id, job_id, from_state, to_state, reason, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run([
        transition.id, transition.job_id, transition.from_state, transition.to_state,
        transition.reason_code, transition.occurred_at,
      ]);
      if (!initialAudit) {
        const catalogEntryId = options.catalogEntryId === undefined ? job.catalog_entry_id : options.catalogEntryId;
        executor.prepare(
          `UPDATE processing_jobs
              SET state = ?, current_step = ?, catalog_entry_id = ?, updated_at = ?
            WHERE id = ?`,
        ).run([
          transition.to_state,
          options.currentStep === undefined ? job.current_step : options.currentStep,
          catalogEntryId,
          transition.occurred_at,
          job.id,
        ]);
      }
      return transition;
    });
  }

  listTransitions(jobId: string, transaction?: SqliteExecutorPort): ProcessingTransition[] {
    return (transaction ?? this.connection).prepare(
      `SELECT id, job_id, from_state, to_state, reason, occurred_at
         FROM processing_transitions WHERE job_id = ? ORDER BY occurred_at, id`,
    ).all([jobId]).map((row) => ProcessingTransitionSchema.parse({
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: requiredString(row, "id"),
      job_id: requiredString(row, "job_id"),
      from_state: nullableString(row, "from_state"),
      to_state: requiredString(row, "to_state"),
      reason_code: requiredString(row, "reason"),
      occurred_at: requiredString(row, "occurred_at"),
    }));
  }

  private requireById(id: string, executor: SqliteExecutorPort): ProcessingJob {
    const job = this.getById(id, executor);
    if (job === null) throw new OperationalRepositoryError("aggregate_not_found", `Job ${id} was not found`);
    return job;
  }
}

function parseIdempotency(row: SqliteRow): IdempotencyRecord {
  return IdempotencyRecordSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    scope: requiredString(row, "scope"),
    key_hash: requiredString(row, "key_hash"),
    request_hash: requiredString(row, "request_hash"),
    state: requiredString(row, "state"),
    response_status: row.response_status === null ? null : integer(row, "response_status"),
    response_body: row.response_json === null ? null : parseJson(row.response_json, "response_json"),
    created_at: requiredString(row, "created_at"),
    expires_at: requiredString(row, "expires_at"),
  });
}

export type IdempotencyClaimStatus = "claimed" | "in_progress" | "replay";
export interface IdempotencyClaimResult {
  readonly status: IdempotencyClaimStatus;
  readonly record: IdempotencyRecord;
}

export class IdempotencyRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  claim(input: IdempotencyRecord, now: string, transaction?: SqliteExecutorPort): IdempotencyClaimResult {
    const proposed = IdempotencyRecordSchema.parse(input);
    if (proposed.state !== "in_progress") {
      throw new OperationalRepositoryError("invalid_aggregate", "An idempotency claim must start in progress");
    }
    assertTimestamp(now, "now");
    return inTransaction(this.connection, transaction, (executor) => {
      const existing = this.get(proposed.scope, proposed.key_hash, executor);
      if (existing === null) {
        this.insert(proposed, executor);
        return { status: "claimed", record: proposed };
      }
      if (existing.request_hash !== proposed.request_hash) {
        throw new OperationalRepositoryError("idempotency_conflict", "Idempotency key was reused with a different request");
      }
      if (Date.parse(existing.expires_at) <= Date.parse(now)) {
        executor.prepare(
          `UPDATE idempotency_records
              SET request_hash = ?, response_status = NULL, response_json = NULL,
                  state = 'in_progress', created_at = ?, expires_at = ?
            WHERE scope = ? AND key_hash = ?`,
        ).run([proposed.request_hash, proposed.created_at, proposed.expires_at, proposed.scope, proposed.key_hash]);
        return { status: "claimed", record: proposed };
      }
      return { status: existing.state === "completed" ? "replay" : "in_progress", record: existing };
    });
  }

  complete(input: IdempotencyRecord, transaction?: SqliteExecutorPort): IdempotencyRecord {
    const completed = IdempotencyRecordSchema.parse(input);
    if (completed.state !== "completed") {
      throw new OperationalRepositoryError("invalid_aggregate", "Completion requires a completed idempotency record");
    }
    return this.finish(completed, transaction);
  }

  fail(input: IdempotencyRecord, transaction?: SqliteExecutorPort): IdempotencyRecord {
    const failed = IdempotencyRecordSchema.parse(input);
    if (failed.state !== "failed") {
      throw new OperationalRepositoryError("invalid_aggregate", "Failure requires a failed idempotency record");
    }
    return this.finish(failed, transaction);
  }

  get(scope: string, keyHash: string, transaction?: SqliteExecutorPort): IdempotencyRecord | null {
    const row = (transaction ?? this.connection).prepare(
      `SELECT scope, key_hash, request_hash, response_status, response_json, state, created_at, expires_at
         FROM idempotency_records WHERE scope = ? AND key_hash = ?`,
    ).get([scope, keyHash]);
    return row === undefined ? null : parseIdempotency(row);
  }

  private insert(record: IdempotencyRecord, executor: SqliteExecutorPort): void {
    executor.prepare(
      `INSERT INTO idempotency_records(
         scope, key_hash, request_hash, response_status, response_json, state, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run([
      record.scope, record.key_hash, record.request_hash, record.response_status,
      record.response_body === null ? null : jsonText(record.response_body), record.state,
      record.created_at, record.expires_at,
    ]);
  }

  private finish(record: IdempotencyRecord, transaction?: SqliteExecutorPort): IdempotencyRecord {
    return inTransaction(this.connection, transaction, (executor) => {
      const existing = this.get(record.scope, record.key_hash, executor);
      if (existing === null) {
        throw new OperationalRepositoryError("aggregate_not_found", "Idempotency claim was not found");
      }
      if (existing.request_hash !== record.request_hash) {
        throw new OperationalRepositoryError("idempotency_conflict", "Stored request hash does not match completion");
      }
      if (existing.state !== "in_progress") {
        if (existing.state === record.state
          && existing.response_status === record.response_status
          && jsonText(existing.response_body) === jsonText(record.response_body)) return existing;
        throw new OperationalRepositoryError("invalid_aggregate", "Idempotency record is already final");
      }
      executor.prepare(
        `UPDATE idempotency_records SET response_status = ?, response_json = ?, state = ?, expires_at = ?
          WHERE scope = ? AND key_hash = ? AND state = 'in_progress'`,
      ).run([
        record.response_status, record.response_body === null ? null : jsonText(record.response_body),
        record.state, record.expires_at, record.scope, record.key_hash,
      ]);
      return this.get(record.scope, record.key_hash, executor)!;
    });
  }
}

function parseOperation(row: SqliteRow): OperationalRecord {
  return OperationalRecordSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: requiredString(row, "id"),
    analysis_version_id: nullableString(row, "analysis_version_id"),
    kind: requiredString(row, "kind"),
    input_fingerprint: requiredString(row, "input_fingerprint"),
    correlation_id: requiredString(row, "correlation_id"),
    started_at: requiredString(row, "started_at"),
    duration_ms: integer(row, "duration_ms"),
    result: requiredString(row, "result"),
    warnings: parseJson(row.warnings_json, "warnings_json"),
    failure: row.failure_json === null ? null : parseJson(row.failure_json, "failure_json"),
    related_version_ids: parseJson(row.related_version_ids_json, "related_version_ids_json"),
    sanitized_metadata: parseJson(row.metadata_json, "metadata_json"),
  });
}

export class OperationRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  append(input: OperationalRecord, transaction?: SqliteExecutorPort): OperationalRecord {
    const record = OperationalRecordSchema.parse(input);
    return inTransaction(this.connection, transaction, (executor) => {
      this.insert(record, executor);
      return record;
    });
  }

  appendHook(operationInput: OperationalRecord, hookInput: HookRecord, transaction?: SqliteExecutorPort): HookRecord {
    const operation = OperationalRecordSchema.parse(operationInput);
    const hook = HookRecordSchema.parse(hookInput);
    if (operation.kind !== "hook" || hook.operational_record_id !== operation.id
      || hook.result !== operation.result || hook.duration_ms !== operation.duration_ms) {
      throw new OperationalRepositoryError("invalid_aggregate", "Hook record must match its hook operation");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      this.insert(operation, executor);
      executor.prepare(
        `INSERT INTO hook_records(operational_record_id, trigger, action, result, duration_ms)
         VALUES (?, ?, ?, ?, ?)`,
      ).run([hook.operational_record_id, hook.trigger, hook.action, hook.result, hook.duration_ms]);
      return hook;
    });
  }

  getById(id: string, transaction?: SqliteExecutorPort): OperationalRecord | null {
    const row = (transaction ?? this.connection).prepare(
      `SELECT id, analysis_version_id, kind, input_fingerprint, correlation_id, started_at,
              duration_ms, result, warnings_json, failure_json, related_version_ids_json, metadata_json
         FROM operational_records WHERE id = ?`,
    ).get([id]);
    return row === undefined ? null : parseOperation(row);
  }

  listByFingerprint(fingerprint: string, transaction?: SqliteExecutorPort): OperationalRecord[] {
    return (transaction ?? this.connection).prepare(
      `SELECT id, analysis_version_id, kind, input_fingerprint, correlation_id, started_at,
              duration_ms, result, warnings_json, failure_json, related_version_ids_json, metadata_json
         FROM operational_records WHERE input_fingerprint = ? ORDER BY started_at, id`,
    ).all([fingerprint]).map(parseOperation);
  }

  listByAnalysisVersionId(analysisVersionId: string, transaction?: SqliteExecutorPort): OperationalRecord[] {
    return (transaction ?? this.connection).prepare(
      `SELECT id, analysis_version_id, kind, input_fingerprint, correlation_id, started_at,
              duration_ms, result, warnings_json, failure_json, related_version_ids_json, metadata_json
         FROM operational_records WHERE analysis_version_id = ? ORDER BY started_at, id`,
    ).all([analysisVersionId]).map(parseOperation);
  }

  private insert(record: OperationalRecord, executor: SqliteExecutorPort): void {
    executor.prepare(
      `INSERT INTO operational_records(
         id, analysis_version_id, kind, input_fingerprint, correlation_id, started_at, duration_ms,
         result, warnings_json, failure_json, related_version_ids_json, metadata_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run([
      record.id, record.analysis_version_id, record.kind, record.input_fingerprint,
      record.correlation_id, record.started_at, record.duration_ms, record.result,
      jsonText(record.warnings), record.failure === null ? null : jsonText(record.failure),
      jsonText(record.related_version_ids), jsonText(record.sanitized_metadata),
    ]);
  }
}

export class PreflightRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  saveManifest(input: PreflightManifest, transaction?: SqliteExecutorPort): PreflightManifest {
    const manifest = PreflightManifestSchema.parse(input);
    return inTransaction(this.connection, transaction, (executor) => {
      const versionRow = executor.prepare(
        "SELECT MAX(version) AS version FROM preflight_manifests WHERE id = ?",
      ).get([manifest.id]);
      const currentVersion = versionRow?.version === null || versionRow?.version === undefined
        ? 0
        : integer(versionRow, "version");
      if (manifest.version !== currentVersion + 1) {
        throw new OperationalRepositoryError("invalid_aggregate", "Manifest versions must be contiguous and immutable");
      }
      executor.prepare(
        `INSERT INTO preflight_manifests(
           id, version, manifest_sha256, payload_json, valid_from, valid_until, state, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        manifest.id, manifest.version, manifest.manifest_sha256, jsonText(manifest),
        manifest.valid_from, manifest.valid_until, manifest.state, manifest.created_at,
      ]);
      return manifest;
    });
  }

  getManifest(id: string, version: number, transaction?: SqliteExecutorPort): PreflightManifest | null {
    const row = (transaction ?? this.connection).prepare(
      `SELECT id, version, manifest_sha256, payload_json, valid_from, valid_until, state, created_at
         FROM preflight_manifests WHERE id = ? AND version = ?`,
    ).get([id, version]);
    if (row === undefined) return null;
    const manifest = PreflightManifestSchema.parse(parseJson(row.payload_json, "payload_json"));
    if (manifest.id !== requiredString(row, "id")
      || manifest.version !== integer(row, "version")
      || manifest.manifest_sha256 !== requiredString(row, "manifest_sha256")
      || manifest.valid_from !== requiredString(row, "valid_from")
      || manifest.valid_until !== requiredString(row, "valid_until")
      || manifest.state !== requiredString(row, "state")
      || manifest.created_at !== requiredString(row, "created_at")) {
      throw new OperationalRepositoryError("manifest_mismatch", "Stored manifest envelope does not match its immutable payload");
    }
    return manifest;
  }

  appendReview(input: PreflightReview, transaction?: SqliteExecutorPort): PreflightReview {
    const review = PreflightReviewSchema.parse(input);
    return inTransaction(this.connection, transaction, (executor) => {
      const manifest = this.getManifest(review.manifest_id, review.manifest_version, executor);
      if (manifest === null || manifest.manifest_sha256 !== review.manifest_sha256) {
        throw new OperationalRepositoryError("manifest_mismatch", "Review does not match an immutable manifest checksum");
      }
      executor.prepare(
        `INSERT INTO preflight_reviews(
           id, manifest_id, manifest_version, manifest_sha256, decision, reviewed_by, reviewed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        review.id, review.manifest_id, review.manifest_version, review.manifest_sha256,
        review.decision, review.reviewed_by, review.reviewed_at,
      ]);
      return review;
    });
  }

  getReview(id: string, transaction?: SqliteExecutorPort): PreflightReview | null {
    const row = (transaction ?? this.connection).prepare(
      `SELECT id, manifest_id, manifest_version, manifest_sha256, decision, reviewed_by, reviewed_at
         FROM preflight_reviews WHERE id = ?`,
    ).get([id]);
    return row === undefined ? null : PreflightReviewSchema.parse({
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: requiredString(row, "id"),
      manifest_id: requiredString(row, "manifest_id"),
      manifest_version: integer(row, "manifest_version"),
      manifest_sha256: requiredString(row, "manifest_sha256"),
      decision: requiredString(row, "decision"),
      reviewed_by: requiredString(row, "reviewed_by"),
      reviewed_at: requiredString(row, "reviewed_at"),
    });
  }
}

function parseAuthorization(row: SqliteRow): BudgetAuthorization {
  const scope = parseJson(row.resource_scope_json, "resource_scope_json");
  if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
    throw new OperationalRepositoryError("invalid_aggregate", "Stored authorization scope must be an object");
  }
  return BudgetAuthorizationSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: requiredString(row, "id"),
    kind: requiredString(row, "kind"),
    state: requiredString(row, "state"),
    preflight_manifest_id: nullableString(row, "preflight_manifest_id"),
    preflight_manifest_version: row.preflight_manifest_version === null ? null : integer(row, "preflight_manifest_version"),
    preflight_manifest_sha256: nullableString(row, "preflight_manifest_sha256"),
    reviewed_by_review_id: nullableString(row, "reviewed_by_review_id"),
    ...scope,
    max_attempts: integer(row, "max_attempts"),
    max_amounts: parseJson(row.max_amounts_json, "max_amounts_json"),
    valid_from: requiredString(row, "valid_from"),
    valid_until: requiredString(row, "valid_until"),
    authorized_by: requiredString(row, "authorized_by"),
    created_at: requiredString(row, "created_at"),
  });
}

function assertAuthorizationNarrowsManifest(
  authorization: BudgetAuthorization,
  manifest: PreflightManifest,
  review: PreflightReview,
): void {
  const operationKinds = new Set(manifest.operations.map((item) => item.operation_kind));
  const resources = new Set(manifest.operations.map((item) => item.exact_resource));
  const adapters = new Set(manifest.resources.map((item) => `${item.source_adapter_id}@${item.source_adapter_version}`));
  const requestHeaderProfiles = new Set(manifest.resources.flatMap((item) => item.request_header_profile === undefined
    ? []
    : [`${item.request_header_profile.id}@${item.request_header_profile.version}:${item.request_header_profile.sha256}`]));
  const authorizationHeaderProfiles = new Set((authorization.request_header_profiles ?? []).map((item) =>
    `${item.id}@${item.version}:${item.sha256}`));
  const formats = new Set([
    ...manifest.resources.flatMap((item) => item.accepted_media_types),
    ...(manifest.converter?.allowed_input_formats ?? []),
    ...(manifest.converter === undefined ? [] : [manifest.converter.output_format]),
  ]);
  const publishers = new Set(manifest.resources.map((item) => item.publisher));
  const converter = manifest.converter === undefined
    ? null
    : `${manifest.converter.id}@${manifest.converter.version}`;
  const totals = new Map(manifest.conservative_totals.map((item) => [item.currency_or_credit, item.amount] as const));
  const scopeBroadened = authorization.preflight_manifest_id !== manifest.id
    || authorization.preflight_manifest_version !== manifest.version
    || authorization.preflight_manifest_sha256 !== manifest.manifest_sha256
    || authorization.reviewed_by_review_id !== review.id
    || review.decision !== "approved"
    || authorization.operation_kinds.some((item) => !operationKinds.has(item))
    || authorization.exact_resources.some((item) => !resources.has(item))
    || authorization.adapter_ids_and_versions.some((item) => !adapters.has(item))
    || authorizationHeaderProfiles.size !== requestHeaderProfiles.size
    || [...authorizationHeaderProfiles].some((item) => !requestHeaderProfiles.has(item))
    || (authorization.official_publishers ?? []).some((item) => !publishers.has(item))
    || (authorization.official_only === true && manifest.resources.some((item) => !item.official_only))
    || authorization.allowed_formats.some((item) => !formats.has(item))
    || authorization.converter_id_and_version !== converter
    || authorization.max_attempts > manifest.required_attempt_count
    || authorization.max_amounts.some((item) => item.amount > (totals.get(item.currency_or_credit) ?? -1))
    || Date.parse(authorization.valid_from) < Date.parse(manifest.valid_from)
    || Date.parse(authorization.valid_until) > Date.parse(manifest.valid_until)
    || authorization.isolation.workspace_policy !== manifest.isolation.workspace_policy
    || authorization.isolation.process_policy !== manifest.isolation.process_policy
    || authorization.isolation.network_egress_policy !== manifest.isolation.network_egress_policy
    || authorization.isolation.credential_policy !== manifest.isolation.credential_policy;
  const limitKeys = Object.keys(manifest.limits) as Array<keyof typeof manifest.limits>;
  if (scopeBroadened || limitKeys.some((key) => authorization.limits[key] > manifest.limits[key])) {
    throw new OperationalRepositoryError("authorization_mismatch", "Real E2E authorization broadens its reviewed manifest");
  }
}

export interface ReserveAttemptInput {
  readonly reservation: AttemptReservation;
  readonly now: string;
}

export interface BudgetAvailability {
  readonly authorization: BudgetAuthorization;
  readonly usedAttempts: number;
  readonly remainingAttempts: number;
  readonly remainingAmount: number;
}

export class BudgetRepository {
  constructor(
    private readonly connection: SqliteConnectionPort,
    private readonly preflights = new PreflightRepository(connection),
  ) {}

  saveAuthorization(input: BudgetAuthorization, transaction?: SqliteExecutorPort): BudgetAuthorization {
    const authorization = BudgetAuthorizationSchema.parse(input);
    return inTransaction(this.connection, transaction, (executor) => {
      if (authorization.preflight_manifest_id !== null) {
        const manifest = this.preflights.getManifest(
          authorization.preflight_manifest_id, authorization.preflight_manifest_version!, executor,
        );
        const review = this.preflights.getReview(authorization.reviewed_by_review_id!, executor);
        if (manifest === null || review === null || manifest.state !== "ready" || manifest.blocking_conditions.length > 0) {
          throw new OperationalRepositoryError("authorization_mismatch", "Preflight-bound authorization requires a ready reviewed manifest");
        }
        assertAuthorizationNarrowsManifest(authorization, manifest, review);
      }
      const scope = {
        operation_kinds: authorization.operation_kinds,
        exact_resources: authorization.exact_resources,
        adapter_ids_and_versions: authorization.adapter_ids_and_versions,
        request_header_profiles: authorization.request_header_profiles,
        official_publishers: authorization.official_publishers,
        official_only: authorization.official_only,
        converter_id_and_version: authorization.converter_id_and_version,
        allowed_formats: authorization.allowed_formats,
        isolation: authorization.isolation,
        limits: authorization.limits,
      };
      executor.prepare(
        `INSERT INTO budget_authorizations(
           id, kind, preflight_manifest_id, preflight_manifest_version, preflight_manifest_sha256,
           reviewed_by_review_id, resource_scope_json, max_amounts_json, max_attempts,
           valid_from, valid_until, state, authorized_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        authorization.id, authorization.kind, authorization.preflight_manifest_id,
        authorization.preflight_manifest_version, authorization.preflight_manifest_sha256,
        authorization.reviewed_by_review_id, jsonText(scope), jsonText(authorization.max_amounts),
        authorization.max_attempts, authorization.valid_from, authorization.valid_until,
        authorization.state, authorization.authorized_by, authorization.created_at,
      ]);
      return authorization;
    });
  }

  getAuthorization(id: string, transaction?: SqliteExecutorPort): BudgetAuthorization | null {
    const row = (transaction ?? this.connection).prepare(
      `SELECT id, kind, preflight_manifest_id, preflight_manifest_version, preflight_manifest_sha256,
              reviewed_by_review_id, resource_scope_json, max_amounts_json, max_attempts,
              valid_from, valid_until, state, authorized_by, created_at
         FROM budget_authorizations WHERE id = ?`,
    ).get([id]);
    return row === undefined ? null : parseAuthorization(row);
  }

  setState(
    id: string,
    state: BudgetAuthorization["state"],
    transaction?: SqliteExecutorPort,
  ): BudgetAuthorization {
    return inTransaction(this.connection, transaction, (executor) => {
      if (this.getAuthorization(id, executor) === null) {
        throw new OperationalRepositoryError("aggregate_not_found", `Authorization ${id} was not found`);
      }
      executor.prepare("UPDATE budget_authorizations SET state = ? WHERE id = ?").run([state, id]);
      return this.getAuthorization(id, executor)!;
    });
  }

  getAvailability(
    authorizationId: string,
    currencyOrCredit: string,
    transaction?: SqliteExecutorPort,
  ): BudgetAvailability {
    const executor = transaction ?? this.connection;
    const authorization = this.getAuthorization(authorizationId, executor);
    if (authorization === null) {
      throw new OperationalRepositoryError("authorization_inactive", "No applicable authorization exists");
    }
    const maximum = authorization.max_amounts.find(
      (item) => item.currency_or_credit === currencyOrCredit,
    )?.amount;
    if (maximum === undefined) {
      throw new OperationalRepositoryError("authorization_mismatch", "Credit unit is not authorized");
    }
    const attemptsRow = executor.prepare(
      "SELECT COUNT(*) AS count FROM attempt_reservations WHERE authorization_id = ? AND state <> 'rejected'",
    ).get([authorizationId])!;
    const latestRow = executor.prepare(
      `SELECT remaining_amount FROM credit_records
        WHERE authorization_id = ? AND currency_or_credit = ?
        ORDER BY rowid DESC LIMIT 1`,
    ).get([authorizationId, currencyOrCredit]);
    const unledgeredRow = executor.prepare(
      `SELECT COALESCE(SUM(reservation.reserved_amount), 0) AS amount
         FROM attempt_reservations AS reservation
         LEFT JOIN credit_records AS credit
           ON credit.reservation_id = reservation.id AND credit.kind = 'reservation'
        WHERE reservation.authorization_id = ?
          AND reservation.currency_or_credit = ?
          AND reservation.state <> 'rejected'
          AND credit.id IS NULL`,
    ).get([authorizationId, currencyOrCredit])!;
    const usedAttempts = integer(attemptsRow, "count");
    const ledgerRemaining = latestRow === undefined ? maximum : finiteNumber(latestRow, "remaining_amount");
    const remainingAmount = ledgerRemaining - finiteNumber(unledgeredRow, "amount");
    return {
      authorization,
      usedAttempts,
      remainingAttempts: Math.max(0, authorization.max_attempts - usedAttempts),
      remainingAmount: Math.max(0, remainingAmount),
    };
  }

  reserveAttempt(input: ReserveAttemptInput, transaction?: SqliteExecutorPort): AttemptReservation {
    const reservation = AttemptReservationSchema.parse(input.reservation);
    assertTimestamp(input.now, "now");
    if (reservation.state !== "reserved") {
      throw new OperationalRepositoryError("invalid_aggregate", "New attempts must be reserved before external work");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      const availability = this.getAvailability(
        reservation.authorization_id,
        reservation.currency_or_credit,
        executor,
      );
      const authorization = availability.authorization;
      if (authorization.state !== "active"
        || Date.parse(input.now) < Date.parse(authorization.valid_from)
        || Date.parse(input.now) >= Date.parse(authorization.valid_until)) {
        throw new OperationalRepositoryError("authorization_inactive", "No active applicable authorization exists");
      }
      const adapterMismatch = authorization.adapter_ids_and_versions.length === 0
        ? reservation.adapter_id_and_version !== null
        : reservation.adapter_id_and_version === null
          || !authorization.adapter_ids_and_versions.includes(reservation.adapter_id_and_version);
      const formatMismatch = authorization.allowed_formats.length === 0
        ? reservation.format !== null
        : reservation.format === null || !authorization.allowed_formats.includes(reservation.format);
      const authorizedHeaderProfiles = authorization.request_header_profiles ?? [];
      const headerProfileMismatch = authorizedHeaderProfiles.length === 0
        ? reservation.request_header_profile != null
        : reservation.request_header_profile == null || !authorizedHeaderProfiles.some((profile) =>
          profile.id === reservation.request_header_profile?.id
          && profile.version === reservation.request_header_profile.version
          && profile.sha256 === reservation.request_header_profile.sha256);
      const scopeMismatch = !authorization.operation_kinds.includes(reservation.operation_kind)
        || !authorization.exact_resources.includes(reservation.exact_resource)
        || adapterMismatch
        || headerProfileMismatch
        || reservation.converter_id_and_version !== authorization.converter_id_and_version
        || formatMismatch;
      if (scopeMismatch) {
        throw new OperationalRepositoryError("authorization_mismatch", "Attempt is outside the exact authorized scope");
      }
      if (reservation.attempt_number !== availability.usedAttempts + 1
        || availability.remainingAttempts < 1
        || reservation.reserved_amount > availability.remainingAmount + Number.EPSILON) {
        throw new OperationalRepositoryError("budget_exceeded", "Attempt count or conservative amount exceeds authorization");
      }
      executor.prepare(
        `INSERT INTO attempt_reservations(
           id, authorization_id, operation_id, operation_kind, exact_resource,
           adapter_id_and_version, request_header_profile_json, converter_id_and_version, format, reserved_amount,
           currency_or_credit, attempt_number, state, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        reservation.id, reservation.authorization_id, reservation.operation_id,
        reservation.operation_kind, reservation.exact_resource, reservation.adapter_id_and_version,
        reservation.request_header_profile == null ? null : jsonText(reservation.request_header_profile),
        reservation.converter_id_and_version, reservation.format, reservation.reserved_amount,
        reservation.currency_or_credit, reservation.attempt_number, reservation.state, reservation.created_at,
      ]);
      return reservation;
    });
  }

  getReservation(id: string, transaction?: SqliteExecutorPort): AttemptReservation | null {
    const row = (transaction ?? this.connection).prepare(
      `SELECT id, authorization_id, operation_id, operation_kind, exact_resource,
              adapter_id_and_version, request_header_profile_json, converter_id_and_version, format, reserved_amount,
              currency_or_credit, attempt_number, state, created_at
         FROM attempt_reservations WHERE id = ?`,
    ).get([id]);
    return row === undefined ? null : AttemptReservationSchema.parse({
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: requiredString(row, "id"),
      authorization_id: requiredString(row, "authorization_id"),
      operation_id: requiredString(row, "operation_id"),
      operation_kind: requiredString(row, "operation_kind"),
      exact_resource: requiredString(row, "exact_resource"),
      adapter_id_and_version: nullableString(row, "adapter_id_and_version"),
      ...(row.request_header_profile_json === null ? {} : {
        request_header_profile: parseJson(row.request_header_profile_json, "request_header_profile_json"),
      }),
      converter_id_and_version: nullableString(row, "converter_id_and_version"),
      format: nullableString(row, "format"),
      reserved_amount: finiteNumber(row, "reserved_amount"),
      currency_or_credit: requiredString(row, "currency_or_credit"),
      attempt_number: integer(row, "attempt_number"),
      state: requiredString(row, "state"),
      created_at: requiredString(row, "created_at"),
    });
  }
}

function parseCredit(row: SqliteRow): CreditRecord {
  return CreditRecordSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: requiredString(row, "id"),
    authorization_id: requiredString(row, "authorization_id"),
    reservation_id: nullableString(row, "reservation_id"),
    operation_id: requiredString(row, "operation_id"),
    kind: requiredString(row, "kind"),
    reserved_amount: finiteNumber(row, "reserved_amount"),
    charged_amount: nullableNumber(row, "charged_amount"),
    released_amount: nullableNumber(row, "released_amount"),
    currency_or_credit: requiredString(row, "currency_or_credit"),
    provider_usage: row.provider_usage_json === null ? null : parseJson(row.provider_usage_json, "provider_usage_json"),
    provider_usage_cost: nullableNumber(row, "provider_usage_cost"),
    rate_basis_version: nullableString(row, "rate_basis_version"),
    remaining_amount: finiteNumber(row, "remaining_amount"),
    remaining_attempts: integer(row, "remaining_attempts"),
    operational_record_id: requiredString(row, "operational_record_id"),
    created_at: requiredString(row, "created_at"),
  });
}

export class CreditRepository {
  constructor(
    private readonly connection: SqliteConnectionPort,
    private readonly budgets = new BudgetRepository(connection),
  ) {}

  append(input: CreditRecord, transaction?: SqliteExecutorPort): CreditRecord {
    const record = CreditRecordSchema.parse(input);
    return inTransaction(this.connection, transaction, (executor) => {
      const authorization = this.budgets.getAuthorization(record.authorization_id, executor);
      if (authorization === null) {
        throw new OperationalRepositoryError("aggregate_not_found", "Credit authorization was not found");
      }
      const reservation = record.reservation_id === null
        ? null
        : this.budgets.getReservation(record.reservation_id, executor);
      if (reservation !== null && (reservation.authorization_id !== record.authorization_id
        || reservation.operation_id !== record.operation_id
        || reservation.reserved_amount !== record.reserved_amount
        || reservation.currency_or_credit !== record.currency_or_credit)) {
        throw new OperationalRepositoryError("authorization_mismatch", "Credit record does not match its attempt reservation");
      }
      if (record.reservation_id !== null && reservation === null) {
        throw new OperationalRepositoryError("aggregate_not_found", "Credit reservation was not found");
      }
      if (record.reservation_id !== null) {
        const existingRows = executor.prepare(
          "SELECT kind FROM credit_records WHERE reservation_id = ? ORDER BY created_at, id",
        ).all([record.reservation_id]);
        const hasReservationCredit = existingRows.some((row) => row.kind === "reservation");
        const hasFinalCredit = existingRows.some((row) => row.kind !== "reservation");
        if ((record.kind === "reservation" && hasReservationCredit)
          || (record.kind !== "reservation" && (!hasReservationCredit || hasFinalCredit))) {
          throw new OperationalRepositoryError(
            "invalid_aggregate",
            "Each attempt requires exactly one reservation credit and at most one final settlement",
          );
        }
      }
      const attemptsRow = executor.prepare(
        "SELECT COUNT(*) AS count FROM attempt_reservations WHERE authorization_id = ? AND state <> 'rejected'",
      ).get([record.authorization_id])!;
      const expectedAttempts = Math.max(0, authorization.max_attempts - integer(attemptsRow, "count"));
      const latestRow = executor.prepare(
        `SELECT * FROM credit_records
          WHERE authorization_id = ? AND currency_or_credit = ?
          ORDER BY rowid DESC LIMIT 1`,
      ).get([record.authorization_id, record.currency_or_credit]);
      const maximum = authorization.max_amounts.find(
        (item) => item.currency_or_credit === record.currency_or_credit,
      )?.amount;
      if (maximum === undefined) {
        throw new OperationalRepositoryError("authorization_mismatch", "Credit unit is not authorized");
      }
      const priorRemaining = latestRow === undefined ? maximum : parseCredit(latestRow).remaining_amount;
      const expectedRemaining = record.kind === "reservation"
        ? priorRemaining - record.reserved_amount
        : record.kind === "settlement"
          ? priorRemaining + record.reserved_amount - (record.charged_amount ?? record.reserved_amount)
          : record.kind === "release"
            ? priorRemaining + (record.released_amount ?? 0)
            : priorRemaining;
      if (Math.abs(record.remaining_amount - expectedRemaining) > 1e-9
        || record.remaining_attempts !== expectedAttempts
        || expectedRemaining < -1e-9 || expectedRemaining > maximum + 1e-9) {
        throw new OperationalRepositoryError("budget_exceeded", "Credit ledger remainder is inconsistent with authorization");
      }
      executor.prepare(
        `INSERT INTO credit_records(
           id, authorization_id, reservation_id, operation_id, kind, reserved_amount,
           charged_amount, released_amount, currency_or_credit, provider_usage_json,
           provider_usage_cost, rate_basis_version, remaining_amount, remaining_attempts,
           operational_record_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run([
        record.id, record.authorization_id, record.reservation_id, record.operation_id,
        record.kind, record.reserved_amount, record.charged_amount, record.released_amount,
        record.currency_or_credit, record.provider_usage === null ? null : jsonText(record.provider_usage),
        record.provider_usage_cost, record.rate_basis_version, record.remaining_amount,
        record.remaining_attempts, record.operational_record_id, record.created_at,
      ]);
      if (record.reservation_id !== null && record.kind !== "reservation") {
        const state = record.kind === "settlement"
          ? "settled"
          : record.kind === "release"
            ? "released"
            : record.kind === "retention"
              ? "retained"
              : "rejected";
        executor.prepare("UPDATE attempt_reservations SET state = ? WHERE id = ?")
          .run([state, record.reservation_id]);
      }
      return record;
    });
  }

  listByReservation(reservationId: string, transaction?: SqliteExecutorPort): CreditRecord[] {
    return (transaction ?? this.connection).prepare(
      "SELECT * FROM credit_records WHERE reservation_id = ? ORDER BY rowid",
    ).all([reservationId]).map(parseCredit);
  }

  listByAuthorization(authorizationId: string, transaction?: SqliteExecutorPort): CreditRecord[] {
    return (transaction ?? this.connection).prepare(
      "SELECT * FROM credit_records WHERE authorization_id = ? ORDER BY rowid",
    ).all([authorizationId]).map(parseCredit);
  }
}

function parseValidationRequest(row: SqliteRow): ValidationRequestAttachment {
  return ValidationRequestAttachmentSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: requiredString(row, "id"),
    fingerprint: requiredString(row, "fingerprint"),
    check_set_hash: requiredString(row, "check_set_hash"),
    trigger: requiredString(row, "trigger"),
    requested_at: requiredString(row, "requested_at"),
    validation_record_id: nullableString(row, "validation_record_id"),
  });
}

function parseValidation(row: SqliteRow): ValidationRecord {
  return ValidationRecordSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: requiredString(row, "id"),
    operational_record_id: requiredString(row, "operational_record_id"),
    fingerprint: requiredString(row, "fingerprint"),
    check_set_hash: requiredString(row, "check_set_hash"),
    request_ids: parseJson(row.request_ids_json, "request_ids_json"),
    checks: parseJson(row.checks_json, "checks_json"),
    pass_count: integer(row, "pass_count"),
    failure_count: integer(row, "failure_count"),
    duration_ms: integer(row, "duration_ms"),
    triggers: parseJson(row.triggers_json, "triggers_json"),
    cache_status: requiredString(row, "cache_status"),
    result: requiredString(row, "result"),
    prior_record_id: nullableString(row, "prior_record_id"),
    forced_authorization_id: nullableString(row, "authorization_id"),
    created_at: requiredString(row, "created_at"),
  });
}

export interface ValidationLeaseInput {
  readonly fingerprint: string;
  readonly checkSetHash: string;
  readonly owner: string;
  readonly now: string;
  readonly leaseUntil: string;
  readonly ignoreSuccessfulCache?: boolean;
}

export type ValidationLeaseResult =
  | { readonly status: "cached"; readonly record: ValidationRecord }
  | { readonly status: "acquired"; readonly recovered: boolean }
  | { readonly status: "joined"; readonly leaseUntil: string };

export class ValidationRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  addRequest(input: ValidationRequestAttachment, transaction?: SqliteExecutorPort): ValidationRequestAttachment {
    const request = ValidationRequestAttachmentSchema.parse(input);
    if (request.validation_record_id !== null) {
      throw new OperationalRepositoryError("invalid_aggregate", "New validation requests must begin unattached");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      executor.prepare(
        `INSERT INTO validation_requests(
           id, validation_record_id, fingerprint, check_set_hash, trigger, requested_at
         ) VALUES (?, NULL, ?, ?, ?, ?)`,
      ).run([request.id, request.fingerprint, request.check_set_hash, request.trigger, request.requested_at]);
      return request;
    });
  }

  acquireSingleFlight(input: ValidationLeaseInput, transaction?: SqliteExecutorPort): ValidationLeaseResult {
    assertNonEmpty(input.owner, "owner");
    assertTimestamp(input.now, "now");
    assertTimestamp(input.leaseUntil, "leaseUntil");
    if (Date.parse(input.leaseUntil) <= Date.parse(input.now)) {
      throw new OperationalRepositoryError("invalid_aggregate", "Validation lease expiry must follow acquisition");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      if (!input.ignoreSuccessfulCache) {
        const cached = executor.prepare(
          `SELECT * FROM validation_records
            WHERE fingerprint = ? AND check_set_hash = ? AND result = 'passed'
            ORDER BY rowid DESC LIMIT 1`,
        ).get([input.fingerprint, input.checkSetHash]);
        if (cached !== undefined) return { status: "cached", record: parseValidation(cached) };
      }
      const lease = executor.prepare(
        `SELECT lease_owner, lease_until, created_at FROM validation_leases
          WHERE fingerprint = ? AND check_set_hash = ?`,
      ).get([input.fingerprint, input.checkSetHash]);
      if (lease === undefined) {
        executor.prepare(
          `INSERT INTO validation_leases(fingerprint, check_set_hash, lease_owner, lease_until, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run([input.fingerprint, input.checkSetHash, input.owner, input.leaseUntil, input.now]);
        return { status: "acquired", recovered: false };
      }
      const leaseUntil = requiredString(lease, "lease_until");
      if (Date.parse(leaseUntil) > Date.parse(input.now)) {
        return { status: "joined", leaseUntil };
      }
      executor.prepare(
        `UPDATE validation_leases SET lease_owner = ?, lease_until = ?, created_at = ?
          WHERE fingerprint = ? AND check_set_hash = ?`,
      ).run([input.owner, input.leaseUntil, input.now, input.fingerprint, input.checkSetHash]);
      return { status: "acquired", recovered: true };
    });
  }

  completeSingleFlight(
    input: ValidationRecord,
    leaseOwner: string,
    transaction?: SqliteExecutorPort,
  ): ValidationRecord {
    const record = ValidationRecordSchema.parse(input);
    if (record.cache_status === "hit") {
      throw new OperationalRepositoryError("invalid_aggregate", "Cache-hit records do not own a validation lease");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      const lease = executor.prepare(
        `SELECT lease_owner FROM validation_leases WHERE fingerprint = ? AND check_set_hash = ?`,
      ).get([record.fingerprint, record.check_set_hash]);
      if (lease === undefined || requiredString(lease, "lease_owner") !== leaseOwner) {
        throw new OperationalRepositoryError("lease_not_owned", "Validation lease is not owned by this worker");
      }
      this.insertAndAttach(record, executor);
      executor.prepare(
        "DELETE FROM validation_leases WHERE fingerprint = ? AND check_set_hash = ?",
      ).run([record.fingerprint, record.check_set_hash]);
      return record;
    });
  }

  recordCacheHit(input: ValidationRecord, transaction?: SqliteExecutorPort): ValidationRecord {
    const record = ValidationRecordSchema.parse(input);
    if (record.cache_status !== "hit") {
      throw new OperationalRepositoryError("invalid_aggregate", "Expected a cache-hit validation record");
    }
    return inTransaction(this.connection, transaction, (executor) => {
      const prior = record.prior_record_id === null ? null : this.getById(record.prior_record_id, executor);
      if (prior === null || prior.result !== "passed"
        || prior.fingerprint !== record.fingerprint || prior.check_set_hash !== record.check_set_hash) {
        throw new OperationalRepositoryError("request_attachment_mismatch", "Cache hit must reference an exact successful validation");
      }
      this.insertAndAttach(record, executor);
      return record;
    });
  }

  getById(id: string, transaction?: SqliteExecutorPort): ValidationRecord | null {
    const row = (transaction ?? this.connection).prepare("SELECT * FROM validation_records WHERE id = ?").get([id]);
    return row === undefined ? null : parseValidation(row);
  }

  getRequest(id: string, transaction?: SqliteExecutorPort): ValidationRequestAttachment | null {
    const row = (transaction ?? this.connection).prepare(
      `SELECT id, validation_record_id, fingerprint, check_set_hash, trigger, requested_at
         FROM validation_requests WHERE id = ?`,
    ).get([id]);
    return row === undefined ? null : parseValidationRequest(row);
  }

  private insertAndAttach(record: ValidationRecord, executor: SqliteExecutorPort): void {
    const pending = executor.prepare(
      `SELECT id, validation_record_id, fingerprint, check_set_hash, trigger, requested_at
         FROM validation_requests
        WHERE fingerprint = ? AND check_set_hash = ? AND validation_record_id IS NULL
        ORDER BY requested_at, id`,
    ).all([record.fingerprint, record.check_set_hash]).map(parseValidationRequest);
    const pendingIds = pending.map((item) => item.id);
    const pendingTriggers = [...new Set(pending.map((item) => item.trigger))];
    if (!sameMembers(record.request_ids, pendingIds) || !sameMembers(record.triggers, pendingTriggers)) {
      throw new OperationalRepositoryError(
        "request_attachment_mismatch",
        "Validation record must attach every pending request and trigger exactly once",
      );
    }
    if ((pending.length > 1) !== (record.cache_status === "joined")
      && record.cache_status !== "hit" && record.cache_status !== "forced") {
      throw new OperationalRepositoryError("request_attachment_mismatch", "Validation cache status does not match joined requests");
    }
    executor.prepare(
      `INSERT INTO validation_records(
         id, operational_record_id, fingerprint, check_set_hash, status, cache_status, result,
         checks_json, request_ids_json, triggers_json, pass_count, failure_count, duration_ms,
         prior_record_id, authorization_id, created_at
       ) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run([
      record.id, record.operational_record_id, record.fingerprint, record.check_set_hash,
      record.cache_status, record.result, jsonText(record.checks), jsonText(record.request_ids),
      jsonText(record.triggers), record.pass_count, record.failure_count, record.duration_ms,
      record.prior_record_id, record.forced_authorization_id, record.created_at,
    ]);
    const attach = executor.prepare(
      "UPDATE validation_requests SET validation_record_id = ? WHERE id = ? AND validation_record_id IS NULL",
    );
    for (const request of pending) attach.run([record.id, request.id]);
  }
}
