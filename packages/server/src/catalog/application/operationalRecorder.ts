import {
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  HookRecordSchema,
  OperationalRecordSchema,
  RedactedOperationalRecordProjectionSchema,
  type FailureCategory,
  type HookRecord,
  type OperationKind,
  type OperationalRecord,
  type OperationResult,
} from "@btc/shared";
import type { Nivel, Registro } from "../../registro/registro";
import { sanear } from "../../registro/sanear";

export const OPERATION_RECORD_BOUNDS = Object.freeze({
  warnings: 50,
  relatedVersionIds: 50,
  metadataFields: 50,
  failureContextFields: 50,
  checksums: 20,
  textLength: 1_000,
  identifierLength: 200,
  nestingDepth: 6,
  arrayItems: 50,
} as const);

const SHA256 = /^[a-f0-9]{64}$/i;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

type SanitizedScalar = string | number | boolean | null;
type HookTrigger = HookRecord["trigger"];

export interface OperationWarningInput {
  readonly code: string;
  readonly message: string;
}

export interface OperationFailureInput {
  readonly category: FailureCategory;
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly context?: unknown;
}

export interface OperationalRecordInput {
  readonly id: string;
  readonly analysisVersionId?: string | null;
  readonly kind: OperationKind;
  readonly inputFingerprint: string;
  readonly correlationId: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly result: OperationResult;
  readonly warnings?: readonly OperationWarningInput[];
  readonly failure?: OperationFailureInput | null;
  readonly relatedVersionIds?: readonly string[];
  readonly checksums?: Readonly<Record<string, string>>;
  readonly metadata?: unknown;
}

export interface HookOperationalRecordInput extends Omit<OperationalRecordInput, "kind"> {
  readonly trigger: HookTrigger;
  readonly action: string;
}

export interface OperationRecordStore {
  append(input: OperationalRecord): OperationalRecord;
  appendHook(operationInput: OperationalRecord, hookInput: HookRecord): HookRecord;
}

export interface OperationalSummarySink {
  log(level: Nivel, event: string, data?: Record<string, unknown>, sessionId?: string | null): void;
}

export interface OperationalRecorderOptions {
  readonly repository: OperationRecordStore;
  readonly registro?: Pick<Registro, "log"> | OperationalSummarySink;
  readonly secrets?: readonly string[];
}

interface SanitizerOptions {
  readonly maxCadena: number;
  readonly secretos: readonly string[];
  readonly maxProfundidad: number;
  readonly maxElementosArray: number;
  readonly maxPropiedadesObjeto: number;
}

function isScalar(value: unknown): value is SanitizedScalar {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function boundedSanitizedText(value: string, options: SanitizerOptions, maximum: number): string {
  const sanitized = sanear(value, { ...options, maxCadena: maximum });
  return typeof sanitized === "string" && sanitized.length > 0 ? sanitized : "[valor omitido]";
}

function sanitizedIdentifier(value: string, options: SanitizerOptions): string {
  return boundedSanitizedText(value, options, OPERATION_RECORD_BOUNDS.identifierLength);
}

function scalarRecord(value: unknown, options: SanitizerOptions, maximumFields: number): Record<string, SanitizedScalar> {
  const sanitized = sanear(value, { ...options, maxPropiedadesObjeto: maximumFields });
  if (sanitized === null || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return { sanitization_status: "[valor no compatible omitido]" };
  }

  const output: Record<string, SanitizedScalar> = {};
  for (const key of Object.keys(sanitized).sort(compareText).slice(0, maximumFields)) {
    const field = (sanitized as Record<string, unknown>)[key];
    output[key] = isScalar(field)
      ? field
      : boundedSanitizedText(JSON.stringify(field), options, OPERATION_RECORD_BOUNDS.textLength);
  }
  return output;
}

function assertProtectedDigest(value: string, name: string, options: SanitizerOptions): string {
  const sanitized = boundedSanitizedText(value, options, value.length);
  if (sanitized !== value) throw new TypeError(`${name} contains protected content`);
  if (!SHA256.test(value)) throw new TypeError(`${name} must be a SHA-256 digest`);
  return value.toLowerCase();
}

function warningRecords(
  warnings: readonly OperationWarningInput[],
  options: SanitizerOptions,
  truncated: boolean,
): OperationalRecord["warnings"] {
  const maximumInput = truncated ? OPERATION_RECORD_BOUNDS.warnings - 1 : OPERATION_RECORD_BOUNDS.warnings;
  const result = warnings.slice(0, maximumInput).map((warning) => ({
    code: sanitizedIdentifier(warning.code, options),
    message: boundedSanitizedText(warning.message, options, OPERATION_RECORD_BOUNDS.textLength),
  }));
  if (truncated) {
    result.push({
      code: "operational_warnings_truncated",
      message: `${warnings.length - maximumInput} additional warnings were omitted`,
    });
  }
  return result;
}

function safeChecksums(
  checksums: Readonly<Record<string, string>>,
  options: SanitizerOptions,
): Record<string, string> {
  const output: Record<string, string> = {};
  for (const label of Object.keys(checksums).sort(compareText).slice(0, OPERATION_RECORD_BOUNDS.checksums)) {
    const safeLabel = boundedSanitizedText(label, options, 80).replace(/[^A-Za-z0-9_-]/g, "_");
    const value = checksums[label];
    if (value === undefined) continue;
    output[safeLabel] = assertProtectedDigest(value, `checksum ${safeLabel}`, options);
  }
  return output;
}

function summaryLevel(result: OperationResult): Nivel {
  if (result === "failed" || result === "blocked") return "ERROR";
  if (result === "partial" || result === "cancelled") return "WARN";
  return "INFO";
}

/** Creates the intentionally narrow projection permitted at an API boundary. */
export function operationalApiSummary(record: OperationalRecord) {
  return RedactedOperationalRecordProjectionSchema.parse({
    schema_version: record.schema_version,
    id: record.id,
    kind: record.kind,
    started_at: record.started_at,
    duration_ms: record.duration_ms,
    result: record.result,
    warning_codes: record.warnings.map((warning) => warning.code),
    failure: record.failure === null ? null : {
      category: record.failure.category,
      code: record.failure.code,
      retryable: record.failure.retryable,
    },
    correlation_id: record.correlation_id,
  });
}

/**
 * Shared Modules C-G recorder. SQLite is written first as the durable source;
 * the existing JSONL Registro receives only a sanitized, bounded summary.
 */
export class OperationalRecorder {
  private readonly sanitizerOptions: SanitizerOptions;

  constructor(private readonly options: OperationalRecorderOptions) {
    this.sanitizerOptions = {
      maxCadena: OPERATION_RECORD_BOUNDS.textLength,
      secretos: [...(options.secrets ?? [])],
      maxProfundidad: OPERATION_RECORD_BOUNDS.nestingDepth,
      maxElementosArray: OPERATION_RECORD_BOUNDS.arrayItems,
      maxPropiedadesObjeto: OPERATION_RECORD_BOUNDS.metadataFields,
    };
  }

  /** Builds the sanitized record for a caller that must persist it in a larger SQLite transaction. */
  prepare(input: OperationalRecordInput): OperationalRecord {
    return this.buildRecord(input);
  }

  /** Emits the secondary sanitized summary after an atomically persisted prepared record commits. */
  summarizePersisted(
    record: OperationalRecord,
    checksums: Readonly<Record<string, string>> = {},
  ): void {
    this.writeSummary(record, checksums);
  }

  record(input: OperationalRecordInput): OperationalRecord {
    const record = this.prepare(input);
    const appended = this.options.repository.append(record);
    this.writeSummary(appended, input.checksums ?? {});
    return appended;
  }

  recordHook(input: HookOperationalRecordInput): { operation: OperationalRecord; hook: HookRecord } {
    const operation = this.buildRecord({ ...input, kind: "hook" });
    const hook = HookRecordSchema.parse({
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      operational_record_id: operation.id,
      trigger: input.trigger,
      action: boundedSanitizedText(input.action, this.sanitizerOptions, OPERATION_RECORD_BOUNDS.textLength),
      result: operation.result,
      duration_ms: operation.duration_ms,
    });
    const appendedHook = this.options.repository.appendHook(operation, hook);
    this.writeSummary(operation, input.checksums ?? {}, {
      trigger: appendedHook.trigger,
      action: appendedHook.action,
    });
    return { operation, hook: appendedHook };
  }

  private buildRecord(input: OperationalRecordInput): OperationalRecord {
    const warnings = input.warnings ?? [];
    const checksums = safeChecksums(input.checksums ?? {}, this.sanitizerOptions);
    const checksumEntries = Object.entries(checksums);
    const metadata = scalarRecord(
      input.metadata ?? {},
      this.sanitizerOptions,
      OPERATION_RECORD_BOUNDS.metadataFields - checksumEntries.length,
    );
    for (const [label, checksum] of checksumEntries) metadata[`checksum_${label}`] = checksum;

    const failure = input.failure === null || input.failure === undefined ? null : {
      category: input.failure.category,
      code: sanitizedIdentifier(input.failure.code, this.sanitizerOptions),
      message: boundedSanitizedText(input.failure.message, this.sanitizerOptions, OPERATION_RECORD_BOUNDS.textLength),
      retryable: input.failure.retryable,
      sanitized_context: scalarRecord(
        input.failure.context ?? {},
        this.sanitizerOptions,
        OPERATION_RECORD_BOUNDS.failureContextFields,
      ),
    };

    return OperationalRecordSchema.parse({
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: sanitizedIdentifier(input.id, this.sanitizerOptions),
      analysis_version_id: input.analysisVersionId === null || input.analysisVersionId === undefined
        ? null
        : sanitizedIdentifier(input.analysisVersionId, this.sanitizerOptions),
      kind: input.kind,
      input_fingerprint: assertProtectedDigest(input.inputFingerprint, "input fingerprint", this.sanitizerOptions),
      correlation_id: sanitizedIdentifier(input.correlationId, this.sanitizerOptions),
      started_at: input.startedAt,
      duration_ms: input.durationMs,
      result: input.result,
      warnings: warningRecords(
        warnings,
        this.sanitizerOptions,
        warnings.length > OPERATION_RECORD_BOUNDS.warnings,
      ),
      failure,
      related_version_ids: (input.relatedVersionIds ?? [])
        .slice(0, OPERATION_RECORD_BOUNDS.relatedVersionIds)
        .map((id) => sanitizedIdentifier(id, this.sanitizerOptions)),
      sanitized_metadata: metadata,
    });
  }

  private writeSummary(
    record: OperationalRecord,
    inputChecksums: Readonly<Record<string, string>>,
    hook?: { readonly trigger: HookTrigger; readonly action: string },
  ): void {
    if (this.options.registro === undefined) return;
    const checksums = safeChecksums(inputChecksums, this.sanitizerOptions);
    const summary = {
      schema_version: record.schema_version,
      operation_id: record.id,
      analysis_version_id: record.analysis_version_id,
      kind: record.kind,
      input_fingerprint: record.input_fingerprint,
      correlation_id: record.correlation_id,
      started_at: record.started_at,
      duration_ms: record.duration_ms,
      result: record.result,
      warning_codes: record.warnings.map((warning) => warning.code),
      failure: record.failure === null ? null : {
        category: record.failure.category,
        code: record.failure.code,
        retryable: record.failure.retryable,
      },
      related_version_ids: record.related_version_ids,
      checksums,
      ...(hook === undefined ? {} : { hook }),
    };
    try {
      this.options.registro.log(summaryLevel(record.result), "catalog_operational_record", summary, record.correlation_id);
    } catch {
      // JSONL diagnostics are secondary; the durable SQLite append already succeeded.
    }
  }
}
