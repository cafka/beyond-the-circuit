import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactRecord, FailureCategory } from "@btc/shared";
import {
  ArtifactLifecycleCoordinator,
  BudgetGuardError,
  OperationalRecorder,
  type BudgetInvocationGuard,
} from "../../application";
import type {
  ArtifactRead,
  ArtifactStore,
  CadConversionDiagnostics,
  CadConversionFailureCode,
  CadConversionParameterValue,
  CadConversionRequest,
  CadConversionResult,
  CadConverter,
  SqliteConnectionPort,
} from "../../ports";
import { ArtifactMetadataRepository, ProvenanceRepository, SourceRepository } from "../sqlite";

const SHA256 = /^[0-9a-f]{64}$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeCadConversionIdentifier(value: string): boolean {
  return SAFE_NAME.test(value);
}
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_DIAGNOSTIC_BYTES = 4_096;
const MAX_RECEIPT_BYTES = 65_536;
const MAX_ARGUMENTS = 256;
const MAX_ARGUMENT_BYTES = 4_096;

export type CadParameterRule =
  | { readonly type: "string"; readonly allowedValues: readonly string[] }
  | { readonly type: "number"; readonly minimum: number; readonly maximum: number }
  | { readonly type: "boolean" };

export interface CadParameterSet {
  readonly version: string;
  readonly rules: Readonly<Record<string, CadParameterRule>>;
}

export interface CadInputFormatConfiguration {
  readonly format: string;
  readonly extension: string;
}

export interface ConverterArgumentContext {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly inputFormat: string;
  readonly inputSha256: string;
  readonly parameters: Readonly<Record<string, CadConversionParameterValue>>;
}

export interface DirectProcessInvocation {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly workingDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly outputPath: string;
  readonly timeoutMs: number;
  readonly cpuMs: number;
  readonly outputBytes: number;
  readonly diagnosticBytes: number;
  readonly shell: false;
  readonly signal: AbortSignal;
}

export interface DirectProcessResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly cpuLimitExceeded: boolean;
  readonly outputLimitExceeded: boolean;
  readonly durationMs: number;
  readonly diagnostics: CadConversionDiagnostics;
}

export interface DirectProcessRunner {
  run(invocation: DirectProcessInvocation): Promise<DirectProcessResult>;
}

export interface ConversionClock {
  now(): Date;
}

export class SystemConversionClock implements ConversionClock {
  now(): Date { return new Date(); }
}

interface CommonConverterOptions {
  readonly store: ArtifactStore;
  readonly artifactLifecycle: ArtifactLifecycleCoordinator;
  readonly connection: SqliteConnectionPort;
  readonly recorder: OperationalRecorder;
  readonly clock?: ConversionClock;
  readonly nextId: () => string;
  readonly diagnosticBytes?: number;
}

export interface IsolatedProcessCadConverterOptions extends CommonConverterOptions {
  readonly id: string;
  readonly version: string;
  readonly executableId: string;
  readonly executableVersion: string;
  readonly executablePath: string;
  readonly privateWorkingRoot: string;
  readonly inputFormats: readonly CadInputFormatConfiguration[];
  readonly parameterSets: readonly CadParameterSet[];
  readonly fixedEnvironment: Readonly<Record<string, string>>;
  readonly maxInputBytes: number;
  readonly receiptFileSuffix?: ".receipt.json";
  readonly buildArguments: (context: ConverterArgumentContext) => readonly string[];
  readonly runner?: DirectProcessRunner;
  readonly budgetGuard?: BudgetInvocationGuard;
  readonly externalOperation?: {
    readonly exactResource: string;
    readonly conservativeAmount: number;
    readonly currencyOrCredit: string;
  } | null;
}

export interface DeterministicFakeCadConverterOptions extends CommonConverterOptions {
  readonly id?: string;
  readonly version?: string;
  readonly inputFormats: readonly string[];
  readonly parameterSets: readonly CadParameterSet[];
}

interface PreparedConversion {
  readonly extension: string;
  readonly parameters: Readonly<Record<string, CadConversionParameterValue>>;
}

interface ConversionExecution {
  readonly bytes: Uint8Array;
  readonly warnings: readonly string[];
  readonly diagnostics: CadConversionDiagnostics;
  readonly durationMs: number;
  readonly receipt: Readonly<Record<string, unknown>> | null;
}

class ConversionFailure extends Error {
  constructor(
    readonly category: FailureCategory,
    readonly code: CadConversionFailureCode,
    message: string,
    readonly retryable: boolean,
    readonly diagnostics: CadConversionDiagnostics = emptyDiagnostics(),
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ConversionFailure";
  }
}

function emptyDiagnostics(): CadConversionDiagnostics {
  return { stdout: "", stderr: "", truncated: false };
}

function elapsed(start: Date, end: Date): number {
  return Math.max(0, Math.floor(end.getTime() - start.getTime()));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalize(child)] as const);
    return Object.fromEntries(entries);
  }
  return value;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

function boundedDiagnostic(value: string, maximumBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maximumBytes) return { text: value, truncated: false };
  return { text: bytes.subarray(0, maximumBytes).toString("utf8"), truncated: true };
}

function sanitizeDiagnostics(
  diagnostics: CadConversionDiagnostics,
  maximumBytes: number,
  privateValues: readonly string[],
): CadConversionDiagnostics {
  const replacePrivateValues = (value: string): string => privateValues.reduce(
    (current, privateValue) => privateValue.length === 0 ? current : current.replaceAll(privateValue, "[private]"),
    value,
  );
  const stdout = boundedDiagnostic(replacePrivateValues(diagnostics.stdout), maximumBytes);
  const stderr = boundedDiagnostic(replacePrivateValues(diagnostics.stderr), maximumBytes);
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: diagnostics.truncated || stdout.truncated || stderr.truncated,
  };
}

function validatePositiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConversionFailure("validation_failed", "invalid_request", `${name} must be a positive safe integer`, false);
  }
  return value;
}

function normalizedParameters(
  request: CadConversionRequest,
  sets: readonly CadParameterSet[],
): Readonly<Record<string, CadConversionParameterValue>> {
  const set = sets.find((candidate) => candidate.version === request.parameters.version);
  if (set === undefined) {
    throw new ConversionFailure(
      "validation_failed", "unsupported_parameter_version", "Conversion parameter version is not supported", false,
    );
  }
  const values = request.parameters.values;
  const suppliedKeys = Object.keys(values).sort();
  const allowedKeys = Object.keys(set.rules).sort();
  if (suppliedKeys.some((key) => !allowedKeys.includes(key))) {
    throw new ConversionFailure("validation_failed", "invalid_parameter", "Conversion parameters contain a non-allow-listed key", false);
  }
  const normalized: Record<string, CadConversionParameterValue> = {};
  for (const key of suppliedKeys) {
    if (!SAFE_NAME.test(key)) {
      throw new ConversionFailure("validation_failed", "invalid_parameter", "Conversion parameter name is invalid", false);
    }
    const rule = set.rules[key];
    const value = values[key];
    if (rule === undefined || value === undefined) {
      throw new ConversionFailure("validation_failed", "invalid_parameter", "Conversion parameter is not allow-listed", false);
    }
    if (rule.type === "string") {
      if (typeof value !== "string" || !rule.allowedValues.includes(value)) {
        throw new ConversionFailure("validation_failed", "invalid_parameter", "Conversion string parameter is outside its allow-list", false);
      }
    } else if (rule.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)
          || value < rule.minimum || value > rule.maximum) {
        throw new ConversionFailure("validation_failed", "invalid_parameter", "Conversion numeric parameter is outside its range", false);
      }
    } else if (typeof value !== "boolean") {
      throw new ConversionFailure("validation_failed", "invalid_parameter", "Conversion boolean parameter has the wrong type", false);
    }
    normalized[key] = value;
  }
  return Object.freeze(normalized);
}

function assertRequest(request: CadConversionRequest): void {
  if (!isSafeCadConversionIdentifier(request.analysisVersionId) || !isSafeCadConversionIdentifier(request.operationId)
      || !isSafeCadConversionIdentifier(request.correlationId) || !isSafeCadConversionIdentifier(request.input.artifactId)
      || !isSafeCadConversionIdentifier(request.outputArtifactId) || !isSafeCadConversionIdentifier(request.provenanceId)
      || !isSafeCadConversionIdentifier(request.artifactLinkId) || !SHA256.test(request.input.sha256)) {
    throw new ConversionFailure("validation_failed", "invalid_request", "Conversion request identifiers or checksum are invalid", false);
  }
  validatePositiveLimit(request.limits.operation_timeout_ms, "operation_timeout_ms");
  validatePositiveLimit(request.limits.converter_cpu_ms, "converter_cpu_ms");
  validatePositiveLimit(request.limits.converter_output_bytes, "converter_output_bytes");
  if (request.limits.conversion_attempts < 1) {
    throw new ConversionFailure("validation_failed", "invalid_request", "At least one conversion attempt must be permitted", false);
  }
  if (request.provenance.sourceIds.length === 0 || request.provenance.resourceAttemptIds.length === 0) {
    throw new ConversionFailure("validation_failed", "invalid_request", "Conversion source provenance is required", false);
  }
}

async function writeArtifactInput(read: ArtifactRead, destination: string, maxBytes: number): Promise<void> {
  const handle = await open(destination, "wx", 0o600);
  let offset = 0;
  try {
    for await (const chunk of read.bytes) {
      offset += chunk.byteLength;
      if (offset > maxBytes) {
        throw new ConversionFailure("size_exceeded", "invalid_request", "CAD input exceeds the configured converter limit", false);
      }
      await handle.write(chunk);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (offset !== read.byteSize) {
    throw new ConversionFailure("integrity_failed", "input_checksum_mismatch", "Stored CAD input length changed while resolving it", false);
  }
}

function validateArguments(arguments_: readonly string[]): readonly string[] {
  if (arguments_.length > MAX_ARGUMENTS) {
    throw new ConversionFailure("validation_failed", "invalid_request", "Configured converter argument count exceeds its limit", false);
  }
  return arguments_.map((argument) => {
    if (typeof argument !== "string" || argument.includes("\0") || Buffer.byteLength(argument) > MAX_ARGUMENT_BYTES) {
      throw new ConversionFailure("validation_failed", "invalid_request", "Configured converter argument is invalid", false);
    }
    return argument;
  });
}

function validateEnvironment(environment: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (!ENVIRONMENT_NAME.test(key) || typeof value !== "string" || value.includes("\0")) {
      throw new ConversionFailure("validation_failed", "invalid_request", "Configured converter environment is invalid", false);
    }
    result[key] = value;
  }
  return Object.freeze(result);
}

function fakeGlbCandidate(inputSha256: string, converterId: string, converterVersion: string, parameters: unknown): Uint8Array {
  const json = JSON.stringify(canonicalize({
    asset: { generator: `${converterId}@${converterVersion}`, version: "2.0" },
    extras: { input_sha256: inputSha256, parameters },
  }));
  const jsonBytes = Buffer.from(json, "utf8");
  const paddedLength = Math.ceil(jsonBytes.byteLength / 4) * 4;
  const totalLength = 12 + 8 + paddedLength;
  const bytes = Buffer.alloc(totalLength, 0x20);
  bytes.writeUInt32LE(0x46546c67, 0);
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(totalLength, 8);
  bytes.writeUInt32LE(paddedLength, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  jsonBytes.copy(bytes, 20);
  return Uint8Array.from(bytes);
}

export class NodeDirectProcessRunner implements DirectProcessRunner {
  run(invocation: DirectProcessInvocation): Promise<DirectProcessResult> {
    if (invocation.shell !== false) throw new Error("Direct process runner forbids shell execution");
    if (invocation.signal.aborted) {
      return Promise.resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        cpuLimitExceeded: false,
        outputLimitExceeded: false,
        durationMs: 0,
        diagnostics: emptyDiagnostics(),
      });
    }
    const started = Date.now();
    return new Promise<DirectProcessResult>((resolve, reject) => {
      const child = spawn(invocation.executable, [...invocation.arguments], {
        cwd: invocation.workingDirectory,
        env: { ...invocation.environment },
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let settled = false;
      let timedOut = false;
      let cpuLimitExceeded = false;
      let outputLimitExceeded = false;
      let diagnosticsTruncated = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const capture = (chunks: Buffer[], current: number, chunk: Buffer): number => {
        const remaining = Math.max(0, invocation.diagnosticBytes - current);
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        if (chunk.byteLength > remaining) diagnosticsTruncated = true;
        return current + Math.min(chunk.byteLength, remaining);
      };
      child.stdout.on("data", (chunk: Buffer) => { stdoutBytes = capture(stdoutChunks, stdoutBytes, chunk); });
      child.stderr.on("data", (chunk: Buffer) => { stderrBytes = capture(stderrChunks, stderrBytes, chunk); });
      const terminate = (): void => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
      const timeoutTimer = setTimeout(() => { timedOut = true; terminate(); }, invocation.timeoutMs);
      const cpuTimer = invocation.cpuMs < invocation.timeoutMs
        ? setTimeout(() => { cpuLimitExceeded = true; terminate(); }, invocation.cpuMs)
        : null;
      let outputCheckRunning = false;
      const outputMonitor = setInterval(() => {
        if (outputCheckRunning) return;
        outputCheckRunning = true;
        void stat(invocation.outputPath).then((output) => {
          if (output.size > invocation.outputBytes) {
            outputLimitExceeded = true;
            terminate();
          }
        }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") terminate();
        }).finally(() => { outputCheckRunning = false; });
      }, 10);
      const onAbort = (): void => terminate();
      invocation.signal.addEventListener("abort", onAbort, { once: true });
      const cleanup = (): void => {
        clearTimeout(timeoutTimer);
        if (cpuTimer !== null) clearTimeout(cpuTimer);
        clearInterval(outputMonitor);
        invocation.signal.removeEventListener("abort", onAbort);
      };
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });
      child.once("close", (exitCode, processSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          exitCode,
          signal: processSignal,
          timedOut,
          cpuLimitExceeded,
          outputLimitExceeded,
          durationMs: Math.max(0, Date.now() - started),
          diagnostics: {
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
            truncated: diagnosticsTruncated,
          },
        });
      });
    });
  }
}

abstract class ArtifactBackedCadConverter implements CadConverter {
  abstract readonly id: string;
  abstract readonly version: string;
  protected readonly clock: ConversionClock;
  protected readonly diagnosticBytes: number;
  private readonly provenance: ProvenanceRepository;
  private readonly sources: SourceRepository;
  private readonly artifacts: ArtifactMetadataRepository;

  protected constructor(protected readonly common: CommonConverterOptions) {
    this.clock = common.clock ?? new SystemConversionClock();
    this.diagnosticBytes = common.diagnosticBytes ?? DEFAULT_DIAGNOSTIC_BYTES;
    validatePositiveLimit(this.diagnosticBytes, "diagnosticBytes");
    this.provenance = new ProvenanceRepository(common.connection);
    this.sources = new SourceRepository(common.connection);
    this.artifacts = new ArtifactMetadataRepository(common.connection);
  }

  async convert(request: CadConversionRequest, signal: AbortSignal): Promise<CadConversionResult> {
    const started = this.clock.now();
    const engine = this.engineIdentity();
    let diagnostics = emptyDiagnostics();
    try {
      assertRequest(request);
      const prepared = this.prepare(request);
      const inputArtifact = await this.common.artifactLifecycle.verifyActive(request.input.artifactId)
        .catch((error: unknown) => {
          throw new ConversionFailure(
            "integrity_failed", "input_artifact_unavailable", "Stored CAD input is unavailable or failed integrity verification", false,
            emptyDiagnostics(), { cause: error },
          );
        });
      if (inputArtifact.sha256 !== request.input.sha256) {
        throw new ConversionFailure(
          "integrity_failed", "input_checksum_mismatch", "Stored CAD input checksum does not match the conversion request", false,
        );
      }
      const sourceLocators = this.validateSourceChain(request, inputArtifact);
      const inputRead = await this.common.store.open(inputArtifact.store_key);
      const execution = await this.execute(request, prepared, inputRead, signal);
      diagnostics = execution.diagnostics;
      if (execution.bytes.byteLength > request.limits.converter_output_bytes) {
        throw new ConversionFailure(
          "size_exceeded", "output_size_exceeded", "Converter output exceeds its configured byte limit", false, diagnostics,
        );
      }
      const outputSha256 = createHash("sha256").update(execution.bytes).digest("hex");
      const createdAt = this.clock.now().toISOString();
      const activated = await this.common.artifactLifecycle.storeAndActivate({
        schemaVersion: request.schemaVersion,
        artifactId: request.outputArtifactId,
        mediaType: "model/gltf-binary",
        createdAt,
        bytes: (async function* (): AsyncGenerator<Uint8Array> { yield execution.bytes; })(),
        expectation: {
          maxBytes: request.limits.converter_output_bytes,
          expectedSha256: outputSha256,
        },
        prepareActivation: (artifact, transaction) => {
          this.provenance.save({
            schema_version: request.schemaVersion,
            id: request.provenanceId,
            analysis_version_id: request.analysisVersionId,
            kind: "conversion",
            source_ids: [...request.provenance.sourceIds],
            source_locators: sourceLocators,
            resource_attempt_ids: [...request.provenance.resourceAttemptIds],
            artifact_ids: [inputArtifact.id, artifact.id],
            artifact_checksums: [inputArtifact.sha256, artifact.sha256],
            transformations: [{
              id: `${request.provenanceId}-transformation`,
              kind: "cad_to_glb_candidate",
              tool_id: engine.id,
              tool_version: engine.version,
              parameters: {
                parameter_version: request.parameters.version,
                values: prepared.parameters,
                receipt: execution.receipt,
              } as never,
              input_checksums: [inputArtifact.sha256],
              output_checksum: artifact.sha256,
              created_at: createdAt,
            }],
            adapters: [{ id: this.id, version: this.version }],
            created_at: createdAt,
          }, transaction);
          return {
            schema_version: request.schemaVersion,
            id: request.artifactLinkId,
            analysis_version_id: request.analysisVersionId,
            role: "geometry_output",
            provenance_id: request.provenanceId,
          };
        },
      }).catch((error: unknown) => {
        throw new ConversionFailure(
          "internal_error", "output_persistence_failed", "GLB candidate could not be stored through the artifact lifecycle", true,
          diagnostics, { cause: error },
        );
      });
      const durationMs = Math.max(execution.durationMs, elapsed(started, this.clock.now()));
      const manifest = {
        inputArtifactId: inputArtifact.id,
        inputSha256: inputArtifact.sha256,
        outputArtifactId: activated.artifact.id,
        outputSha256: activated.artifact.sha256,
        converterId: this.id,
        converterVersion: this.version,
        engineId: engine.id,
        engineVersion: engine.version,
        parameterVersion: request.parameters.version,
        parameters: prepared.parameters,
        durationMs,
        warnings: [...execution.warnings],
        validationStatus: "not_validated" as const,
      };
      this.common.recorder.record({
        id: this.common.nextId(),
        analysisVersionId: request.analysisVersionId,
        kind: "cad_conversion",
        inputFingerprint: this.operationFingerprint(request, prepared.parameters),
        correlationId: request.correlationId,
        startedAt: started.toISOString(),
        durationMs,
        result: "succeeded",
        warnings: execution.warnings.map((warning) => ({ code: "converter_warning", message: warning })),
        checksums: { input: inputArtifact.sha256, output: activated.artifact.sha256 },
        metadata: {
          operation_id: request.operationId,
          input_artifact_id: inputArtifact.id,
          output_artifact_id: activated.artifact.id,
          input_format: request.input.format,
          output_format: "glb",
          converter_id: this.id,
          converter_version: this.version,
          engine_id: engine.id,
          engine_version: engine.version,
          parameter_version: request.parameters.version,
          receipt_sha256: execution.receipt === null ? null : fingerprint(execution.receipt),
          receipt_schema_version: typeof execution.receipt?.schema_version === "string"
            ? execution.receipt.schema_version : null,
          validation_status: "not_validated",
          diagnostics_truncated: diagnostics.truncated,
        },
      });
      return { ok: true, artifact: activated.artifact, manifest, diagnostics };
    } catch (error) {
      const failure = this.classify(error, signal.aborted, diagnostics);
      const durationMs = elapsed(started, this.clock.now());
      this.common.recorder.record({
        id: this.common.nextId(),
        analysisVersionId: request.analysisVersionId,
        kind: "cad_conversion",
        inputFingerprint: fingerprint({
          converter: `${this.id}@${this.version}`,
          engine: `${engine.id}@${engine.version}`,
          input: request.input,
          parameters: request.parameters,
          limits: request.limits,
        }),
        correlationId: request.correlationId,
        startedAt: started.toISOString(),
        durationMs,
        result: failure.category === "authorization_rejected" || failure.category === "authorization_required"
          ? "blocked" : signal.aborted ? "cancelled" : "failed",
        failure: {
          category: failure.category,
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
          context: {
            input_artifact_id: request.input.artifactId,
            input_format: request.input.format,
            converter_id: this.id,
            converter_version: this.version,
            engine_id: engine.id,
            engine_version: engine.version,
            diagnostics_stdout: failure.diagnostics.stdout,
            diagnostics_stderr: failure.diagnostics.stderr,
            diagnostics_truncated: failure.diagnostics.truncated,
          },
        },
        checksums: SHA256.test(request.input.sha256) ? { input: request.input.sha256 } : {},
        metadata: {
          operation_id: request.operationId,
          input_artifact_id: request.input.artifactId,
          output_artifact_id: null,
          converter_id: this.id,
          converter_version: this.version,
          engine_id: engine.id,
          engine_version: engine.version,
          parameter_version: request.parameters.version,
        },
      });
      return {
        ok: false,
        category: failure.category,
        code: failure.code,
        message: failure.message,
        retryable: failure.retryable,
        diagnostics: failure.diagnostics,
      };
    }
  }

  protected abstract prepare(request: CadConversionRequest): PreparedConversion;
  protected abstract engineIdentity(): { readonly id: string; readonly version: string };
  protected abstract execute(
    request: CadConversionRequest,
    prepared: PreparedConversion,
    input: ArtifactRead,
    signal: AbortSignal,
  ): Promise<ConversionExecution>;

  private validateSourceChain(request: CadConversionRequest, input: ArtifactRecord): string[] {
    const sourceIds = [...new Set(request.provenance.sourceIds)];
    const attemptIds = new Set(request.provenance.resourceAttemptIds);
    if (sourceIds.length !== request.provenance.sourceIds.length
        || attemptIds.size !== request.provenance.resourceAttemptIds.length) {
      throw new ConversionFailure("validation_failed", "invalid_request", "Conversion provenance identifiers must be unique", false);
    }
    const sources = sourceIds.map((id) => this.sources.getById(id));
    if (sources.some((source) => source === null || source.analysis_version_id !== request.analysisVersionId)) {
      throw new ConversionFailure("validation_failed", "invalid_request", "Conversion source is outside the requested analysis", false);
    }
    const attempts = sources.flatMap((source) => source === null ? [] : this.sources.listAttempts(source.id));
      const selected = attempts.filter((attempt) => attemptIds.has(attempt.id));
    if (selected.length !== attemptIds.size
        || !(selected.some((attempt) => attempt.artifact_id === input.id) || this.derivedFromRetrieval(request, input, selected, sourceIds))) {
      throw new ConversionFailure(
        "validation_failed", "invalid_request", "Conversion retrieval provenance does not identify the stored CAD input", false,
      );
    }
    return sources.flatMap((source) => source === null ? [] : [source.locator]);
  }

  /**
   * A CAD input extracted from a retrieved official archive (STEP member of a ZIP). Accepted only when a `cad_input`
   * link of this analysis points to a provenance record of this analysis that names one of the requested sources
   * and retrieval attempts, lists the retrieved archive and the input with their stored checksums, and has a
   * transformation from the archive checksum to the input checksum.
   */
  private derivedFromRetrieval(
    request: CadConversionRequest,
    input: ArtifactRecord,
    attempts: ReadonlyArray<{ readonly id: string; readonly artifact_id: string | null }>,
    sourceIds: readonly string[],
  ): boolean {
    const links = this.common.connection.prepare(
      "SELECT provenance_id FROM artifact_links WHERE artifact_id = ? AND analysis_version_id = ? AND role = 'cad_input'",
    ).all([input.id, request.analysisVersionId]);
    for (const link of links) {
      if (typeof link.provenance_id !== "string") continue;
      const record = this.provenance.getById(link.provenance_id);
      if (record === null || record.analysis_version_id !== request.analysisVersionId) continue;
      if (!record.artifact_ids.includes(input.id) || !record.artifact_checksums.includes(input.sha256)) continue;
      if (!record.source_ids.some((id) => sourceIds.includes(id))) continue;
      for (const attempt of attempts) {
        if (attempt.artifact_id === null || !record.resource_attempt_ids.includes(attempt.id) || !record.artifact_ids.includes(attempt.artifact_id)) continue;
        const archive = this.artifacts.getById(attempt.artifact_id);
        const archiveState = (archive as { readonly state?: unknown } | null)?.state;
        if (archive === null || (archiveState !== undefined && archiveState !== "active") || !record.artifact_checksums.includes(archive.sha256)) continue;
        if (record.transformations.some((transformation) => transformation.output_checksum === input.sha256
            && transformation.input_checksums.includes(archive.sha256))) {
          return true;
        }
      }
    }
    return false;
  }

  private operationFingerprint(
    request: CadConversionRequest,
    parameters: Readonly<Record<string, CadConversionParameterValue>>,
  ): string {
    const engine = this.engineIdentity();
    return fingerprint({
      kind: "cad_conversion",
      input_artifact_id: request.input.artifactId,
      input_sha256: request.input.sha256,
      input_format: request.input.format,
      output_format: "glb",
      converter_id: this.id,
      converter_version: this.version,
      engine_id: engine.id,
      engine_version: engine.version,
      parameter_version: request.parameters.version,
      parameters,
      limits: request.limits,
      analysis_version_id: request.analysisVersionId,
    });
  }

  private classify(error: unknown, aborted: boolean, diagnostics: CadConversionDiagnostics): ConversionFailure {
    if (error instanceof ConversionFailure) return error;
    if (error instanceof BudgetGuardError) {
      return new ConversionFailure(
        "authorization_rejected", "authorization_rejected", "Converter authorization was rejected", false, diagnostics,
        { cause: error },
      );
    }
    if (aborted) {
      return new ConversionFailure(
        "interrupted", "operation_interrupted", "CAD conversion was interrupted", true, diagnostics, { cause: error },
      );
    }
    return new ConversionFailure(
      "conversion_failed", "process_failed", "CAD conversion did not complete", true, diagnostics, { cause: error },
    );
  }
}

export class IsolatedProcessCadConverter extends ArtifactBackedCadConverter {
  readonly id: string;
  readonly version: string;
  private readonly formats: ReadonlyMap<string, CadInputFormatConfiguration>;
  private readonly environment: Readonly<Record<string, string>>;
  private readonly runner: DirectProcessRunner;

  constructor(private readonly options: IsolatedProcessCadConverterOptions) {
    super(options);
    this.id = options.id;
    this.version = options.version;
    if (!SAFE_NAME.test(this.id) || !SAFE_NAME.test(this.version)
        || !SAFE_NAME.test(options.executableId) || !SAFE_NAME.test(options.executableVersion)) {
      throw new Error("Converter and executable identities must be safe non-empty identifiers");
    }
    if (options.executablePath.trim().length === 0 || options.privateWorkingRoot.trim().length === 0) {
      throw new Error("Converter executable and private working root must be configured");
    }
    validatePositiveLimit(options.maxInputBytes, "maxInputBytes");
    this.formats = new Map(options.inputFormats.map((format) => {
      if (!SAFE_NAME.test(format.format) || !/^[A-Za-z0-9]{1,16}$/.test(format.extension)) {
        throw new Error("Converter input format configuration is invalid");
      }
      return [format.format, format] as const;
    }));
    if (this.formats.size !== options.inputFormats.length || this.formats.size === 0) {
      throw new Error("Converter input formats must be non-empty and unique");
    }
    this.environment = validateEnvironment(options.fixedEnvironment);
    this.runner = options.runner ?? new NodeDirectProcessRunner();
    if (options.externalOperation !== null && options.externalOperation !== undefined) {
      if (options.budgetGuard === undefined || options.externalOperation.exactResource.trim().length === 0
          || !Number.isFinite(options.externalOperation.conservativeAmount)
          || options.externalOperation.conservativeAmount < 0
          || options.externalOperation.currencyOrCredit.trim().length === 0) {
        throw new Error("External converter configuration requires a budget guard and bounded resource estimate");
      }
    }
  }

  protected engineIdentity(): { readonly id: string; readonly version: string } {
    return { id: this.options.executableId, version: this.options.executableVersion };
  }

  protected prepare(request: CadConversionRequest): PreparedConversion {
    const format = this.formats.get(request.input.format);
    if (format === undefined) {
      throw new ConversionFailure(
        "validation_failed", "unsupported_input_format", "CAD input format is not allow-listed for this converter", false,
      );
    }
    return { extension: format.extension, parameters: normalizedParameters(request, this.options.parameterSets) };
  }

  protected async execute(
    request: CadConversionRequest,
    prepared: PreparedConversion,
    input: ArtifactRead,
    signal: AbortSignal,
  ): Promise<ConversionExecution> {
    await mkdir(this.options.privateWorkingRoot, { recursive: true, mode: 0o700 });
    await chmod(this.options.privateWorkingRoot, 0o700);
    const workDirectory = await mkdtemp(join(this.options.privateWorkingRoot, "cad-"));
    await chmod(workDirectory, 0o700);
    const inputPath = join(workDirectory, `input.${prepared.extension}`);
    const outputPath = join(workDirectory, "candidate.glb");
    try {
      await writeArtifactInput(input, inputPath, this.options.maxInputBytes);
      const arguments_ = validateArguments(this.options.buildArguments({
        inputPath,
        outputPath,
        inputFormat: request.input.format,
        inputSha256: request.input.sha256,
        parameters: prepared.parameters,
      }));
      const invoke = async (): Promise<DirectProcessResult> => this.runner.run({
        executable: this.options.executablePath,
        arguments: arguments_,
        workingDirectory: workDirectory,
        environment: this.environment,
        outputPath,
        timeoutMs: request.limits.operation_timeout_ms,
        cpuMs: request.limits.converter_cpu_ms,
        outputBytes: request.limits.converter_output_bytes,
        diagnosticBytes: this.diagnosticBytes,
        shell: false,
        signal,
      });
      let result: DirectProcessResult;
      const external = this.options.externalOperation;
      if (external !== null && external !== undefined) {
        if (request.authorization === null || this.options.budgetGuard === undefined) {
          throw new ConversionFailure(
            "authorization_required", "authorization_required", "External CAD conversion requires a budget reservation", false,
          );
        }
        result = await this.options.budgetGuard.invoke({
          authorizationId: request.authorization.authorizationId,
          operationId: request.operationId,
          operationKind: "cad_conversion",
          exactResource: external.exactResource,
          adapterIdAndVersion: null,
          converterIdAndVersion: `${this.id}@${this.version}`,
          format: request.input.format,
          conservativeAmount: external.conservativeAmount,
          currencyOrCredit: external.currencyOrCredit,
          isolation: request.authorization.isolation,
          limits: request.limits,
          correlationId: request.correlationId,
          analysisVersionId: request.analysisVersionId,
        }, async () => ({ value: await invoke(), providerUsage: null }));
      } else {
        result = await invoke();
      }
      const diagnostics = sanitizeDiagnostics(
        result.diagnostics,
        this.diagnosticBytes,
        [workDirectory, inputPath, outputPath, this.options.executablePath],
      );
      if (signal.aborted) {
        throw new ConversionFailure("interrupted", "operation_interrupted", "CAD conversion was interrupted", true, diagnostics);
      }
      if (result.outputLimitExceeded) {
        throw new ConversionFailure("size_exceeded", "output_size_exceeded", "Converter output exceeded its byte limit", false, diagnostics);
      }
      if (result.cpuLimitExceeded) {
        throw new ConversionFailure("conversion_failed", "cpu_limit_exceeded", "Converter exceeded its CPU execution limit", true, diagnostics);
      }
      if (result.timedOut) {
        throw new ConversionFailure("timeout", "operation_timeout", "Converter exceeded its operation timeout", true, diagnostics);
      }
      if (result.exitCode !== 0) {
        throw new ConversionFailure("conversion_failed", "process_failed", "Converter process returned a failure", true, diagnostics);
      }
      let outputStats;
      try {
        outputStats = await stat(outputPath);
      } catch (error) {
        throw new ConversionFailure(
          "conversion_failed", "output_missing", "Converter did not produce a GLB candidate", true, diagnostics, { cause: error },
        );
      }
      if (!outputStats.isFile()) {
        throw new ConversionFailure("conversion_failed", "output_missing", "Converter output is not a regular file", false, diagnostics);
      }
      if (outputStats.size > request.limits.converter_output_bytes) {
        throw new ConversionFailure("size_exceeded", "output_size_exceeded", "Converter output exceeded its byte limit", false, diagnostics);
      }
      const bytes = Uint8Array.from(await readFile(outputPath));
      let receipt: Readonly<Record<string, unknown>> | null = null;
      if (this.options.receiptFileSuffix !== undefined) {
        const receiptPath = `${outputPath}${this.options.receiptFileSuffix}`;
        const receiptBytes = await readFile(receiptPath).catch((error: unknown) => {
          throw new ConversionFailure(
            "conversion_failed", "output_missing", "Converter did not produce its required receipt", true, diagnostics, { cause: error },
          );
        });
        if (receiptBytes.byteLength === 0 || receiptBytes.byteLength > MAX_RECEIPT_BYTES) {
          throw new ConversionFailure(
            "conversion_failed", "process_failed", "Converter receipt is empty or exceeds its configured bound", false, diagnostics,
          );
        }
        try {
          const parsed: unknown = JSON.parse(receiptBytes.toString("utf8"));
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("receipt root");
          receipt = parsed as Readonly<Record<string, unknown>>;
        } catch (error) {
          throw new ConversionFailure(
            "conversion_failed", "process_failed", "Converter receipt is not a JSON object", false, diagnostics, { cause: error },
          );
        }
      }
      return { bytes, warnings: [], diagnostics, durationMs: result.durationMs, receipt };
    } catch (error) {
      if (error instanceof ConversionFailure || error instanceof BudgetGuardError) throw error;
      throw new ConversionFailure(
        "conversion_failed", "process_spawn_failed", "Configured converter process could not be invoked", true,
        emptyDiagnostics(), { cause: error },
      );
    } finally {
      await rm(workDirectory, { recursive: true, force: true });
    }
  }
}

/** Deterministic artifact-backed fake. Its output is a GLB candidate, never a validation claim. */
export class DeterministicFakeCadConverter extends ArtifactBackedCadConverter {
  readonly id: string;
  readonly version: string;
  private readonly formats: ReadonlySet<string>;

  constructor(private readonly options: DeterministicFakeCadConverterOptions) {
    super(options);
    this.id = options.id ?? "deterministic-fake-cad-converter";
    this.version = options.version ?? "1.0";
    this.formats = new Set(options.inputFormats);
    if (this.formats.size === 0 || this.formats.size !== options.inputFormats.length
        || [...this.formats].some((format) => !SAFE_NAME.test(format))) {
      throw new Error("Fake converter input formats must be non-empty, safe, and unique");
    }
  }

  protected engineIdentity(): { readonly id: string; readonly version: string } {
    return { id: this.id, version: this.version };
  }

  protected prepare(request: CadConversionRequest): PreparedConversion {
    if (!this.formats.has(request.input.format)) {
      throw new ConversionFailure(
        "validation_failed", "unsupported_input_format", "CAD input format is not allow-listed for this converter", false,
      );
    }
    return { extension: request.input.format, parameters: normalizedParameters(request, this.options.parameterSets) };
  }

  protected async execute(
    request: CadConversionRequest,
    prepared: PreparedConversion,
    _input: ArtifactRead,
    signal: AbortSignal,
  ): Promise<ConversionExecution> {
    if (signal.aborted) {
      throw new ConversionFailure("interrupted", "operation_interrupted", "CAD conversion was interrupted", true);
    }
    const bytes = fakeGlbCandidate(request.input.sha256, this.id, this.version, {
      version: request.parameters.version,
      values: prepared.parameters,
    });
    return { bytes, warnings: [], diagnostics: emptyDiagnostics(), durationMs: 0, receipt: null };
  }
}
