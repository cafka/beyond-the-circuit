import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import {
  SourceCandidateSchema,
  SourceRecordSchema,
  type SourceCandidate,
  type SourceRecord,
} from "@btc/shared";

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRIES = 64;

export interface ExtractedStep {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export interface DocumentedFact {
  readonly id: "bcm2712" | "rp1" | "board_dimensions";
  readonly value: string | readonly [number, number];
  readonly sourceKey: "product_brief" | "mechanical" | "rp1";
  readonly sourcePointer: string;
}

export interface VerifiableComponentMapping {
  readonly componentId: "component-rpi5-bcm2712" | "component-rpi5-rp1";
  readonly officialName: "BCM2712" | "RP1";
  readonly nodeName: string;
  readonly factId: "bcm2712" | "rp1";
}

export interface GroupedSourceProjection {
  readonly candidate: SourceCandidate;
  readonly source: SourceRecord;
}

/** Keeps discovery-only evidence on the candidate while projecting only persisted source fields. */
export function projectGroupedSourceCandidate(input: {
  readonly candidate: SourceCandidate;
  readonly analysisVersionId: string;
  readonly createdAt: string;
}): GroupedSourceProjection {
  const candidate = SourceCandidateSchema.parse(input.candidate);
  const source = SourceRecordSchema.parse({
    schema_version: candidate.schema_version,
    id: candidate.id,
    analysis_version_id: input.analysisVersionId,
    publisher: candidate.publisher,
    official: candidate.official,
    locator: candidate.locator,
    resource_kind: candidate.resource_kind,
    publication_date: candidate.publication_date,
    applicability: candidate.applicability,
    created_at: input.createdAt,
    accessed_at: null,
    retrieval_result: null,
  });
  return { candidate, source };
}

export function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function safeEntryName(raw: string): string {
  const name = raw.replaceAll("\\", "/");
  if (name.length === 0 || name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new Error("ZIP entry path is absolute");
  const segments = name.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("ZIP entry path contains traversal or empty segments");
  }
  return name;
}

/** Extracts at most three STEP entries after validating the central directory, paths, sizes, methods, and CRCs. */
export function extractStepEntries(
  input: Uint8Array,
  limits: { readonly maxArchiveBytes: number; readonly maxTotalBytes: number; readonly maxEntries?: number },
): readonly ExtractedStep[] {
  if (input.byteLength > limits.maxArchiveBytes) throw new Error("ZIP archive exceeds the approved byte limit");
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const lower = Math.max(0, input.byteLength - 65_557);
  let eocd = -1;
  for (let offset = input.byteLength - 22; offset >= lower; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error("ZIP end-of-central-directory record is missing");
  const disk = view.getUint16(eocd + 4, true);
  const centralDisk = view.getUint16(eocd + 6, true);
  const entries = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (disk !== 0 || centralDisk !== 0 || entries === 0 || entries > (limits.maxEntries ?? MAX_ENTRIES)) {
    throw new Error("ZIP uses unsupported disks or entry count");
  }
  if (centralOffset + centralSize > eocd) throw new Error("ZIP central directory is out of bounds");

  const selected: Array<{ name: string; method: number; crc: number; compressed: number; uncompressed: number; local: number }> = [];
  let totalDeclared = 0;
  let cursor = centralOffset;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > input.byteLength || view.getUint32(cursor, true) !== CENTRAL) throw new Error("ZIP central entry is invalid");
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressed = view.getUint32(cursor + 20, true);
    const uncompressed = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const local = view.getUint32(cursor + 42, true);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > input.byteLength || (flags & 1) !== 0 || ![0, 8].includes(method)) throw new Error("ZIP entry is encrypted, unsupported, or truncated");
    const name = safeEntryName(Buffer.from(input.subarray(cursor + 46, cursor + 46 + nameLength)).toString("utf8"));
    totalDeclared += uncompressed;
    if (totalDeclared > limits.maxTotalBytes) throw new Error("ZIP declared output exceeds the approved byte limit");
    if (/\.(?:step|stp)$/i.test(name) && selected.length < 3) selected.push({ name, method, crc, compressed, uncompressed, local });
    cursor = end;
  }
  if (selected.length === 0) throw new Error("ZIP contains no STEP resource");

  return selected.map((entry) => {
    if (entry.local + 30 > input.byteLength || view.getUint32(entry.local, true) !== LOCAL) throw new Error("ZIP local entry is invalid");
    const localNameLength = view.getUint16(entry.local + 26, true);
    const localExtraLength = view.getUint16(entry.local + 28, true);
    const start = entry.local + 30 + localNameLength + localExtraLength;
    const end = start + entry.compressed;
    if (end > input.byteLength) throw new Error("ZIP compressed payload is out of bounds");
    const compressed = input.subarray(start, end);
    const bytes = entry.method === 0
      ? Uint8Array.from(compressed)
      : Uint8Array.from(inflateRawSync(compressed, { maxOutputLength: limits.maxTotalBytes }));
    if (bytes.byteLength !== entry.uncompressed || crc32(bytes) !== entry.crc) throw new Error("ZIP STEP entry failed size or CRC validation");
    return { name: entry.name, bytes, sha256: sha256(bytes) };
  });
}

export function glbNodeNames(bytes: Uint8Array): readonly string[] {
  if (bytes.byteLength < 20) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) return [];
  const jsonLength = view.getUint32(12, true);
  if (20 + jsonLength > bytes.byteLength || view.getUint32(16, true) !== 0x4e4f534a) return [];
  const json = JSON.parse(Buffer.from(bytes.subarray(20, 20 + jsonLength)).toString("utf8").replace(/\u0000+$/g, "")) as { nodes?: Array<{ name?: unknown }> };
  return [...new Set((json.nodes ?? []).flatMap((node) => typeof node.name === "string" && node.name.trim() !== "" ? [node.name] : []))];
}

export function normalizeDocumentedFacts(input: {
  readonly productBrief: string;
  readonly mechanical: string;
  readonly rp1: string;
}): readonly DocumentedFact[] {
  const facts: DocumentedFact[] = [];
  if (/\bBCM2712\b/i.test(input.productBrief)) facts.push({ id: "bcm2712", value: "BCM2712", sourceKey: "product_brief", sourcePointer: "Extracted PDF text: BCM2712" });
  if (/\bRP1\b/i.test(input.rp1) || /\bRP1\b/i.test(input.productBrief)) facts.push({ id: "rp1", value: "RP1", sourceKey: /\bRP1\b/i.test(input.rp1) ? "rp1" : "product_brief", sourcePointer: "Extracted PDF text: RP1" });
  const compact = input.mechanical.replace(/\s+/g, " ");
  const dimensions = /(?:85(?:\.0+)?\s*(?:mm)?[\s\S]{0,100}56(?:\.0+)?\s*mm)|(?:56(?:\.0+)?\s*(?:mm)?[\s\S]{0,100}85(?:\.0+)?\s*mm)/i.test(compact);
  if (dimensions) facts.push({ id: "board_dimensions", value: [85, 56], sourceKey: "mechanical", sourcePointer: "Extracted mechanical drawing text: 85 mm × 56 mm" });
  return facts;
}

export function mapVerifiableComponents(
  nodeNames: readonly string[],
  facts: readonly DocumentedFact[],
): readonly VerifiableComponentMapping[] {
  const result: VerifiableComponentMapping[] = [];
  const factIds = new Set(facts.map((fact) => fact.id));
  const uniqueNode = (pattern: RegExp): string | null => {
    const matches = nodeNames.filter((name) => pattern.test(name));
    return matches.length === 1 ? matches[0]! : null;
  };
  const bcm = factIds.has("bcm2712") ? uniqueNode(/(?:^|[^A-Za-z0-9])BCM2712(?:[^A-Za-z0-9]|$)/i) : null;
  if (bcm !== null) result.push({ componentId: "component-rpi5-bcm2712", officialName: "BCM2712", nodeName: bcm, factId: "bcm2712" });
  const rp1 = factIds.has("rp1") ? uniqueNode(/(?:^|[^A-Za-z0-9])RP1(?:[^A-Za-z0-9]|$)/i) : null;
  if (rp1 !== null) result.push({ componentId: "component-rpi5-rp1", officialName: "RP1", nodeName: rp1, factId: "rp1" });
  return result;
}

export const PYTHON_OCP_PACKAGE_VERSION = "7.9.3.1.1" as const;
export const PYTHON_OCP_INSTALL_COMMAND = 'winget install --exact --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements; if ($LASTEXITCODE -eq 0) { py -3.12 -m pip install --requirement "packages/server/scripts/requirements-cad-conversion.txt" }' as const;

export interface PythonOcpRuntime {
  readonly executablePath: string;
  readonly launcherArguments: readonly string[];
  readonly packageVersion: typeof PYTHON_OCP_PACKAGE_VERSION;
}

export interface GroupedPythonConverterProjection {
  readonly id: string;
  readonly version: string;
  readonly executableId: "cadquery-ocp";
  readonly executableVersion: typeof PYTHON_OCP_PACKAGE_VERSION;
  readonly executablePath: string;
  readonly launcherArguments: readonly string[];
  readonly allowedInputFormats: readonly string[];
  readonly outputFormat: "glb";
}

export interface GroupedConverterConfiguration {
  readonly converter?: {
    readonly id: string;
    readonly version: string;
    readonly allowed_input_formats: readonly string[];
    readonly output_format: string;
  };
}

/** Projects the versioned local converter configuration onto the detected Python runtime. */
export function projectGroupedPythonConverter(
  configuration: GroupedConverterConfiguration,
  runtime: PythonOcpRuntime,
): GroupedPythonConverterProjection {
  const converter = configuration.converter;
  if (converter === undefined) throw new Error("Cycle configuration omits the grouped converter contract");
  if (converter.output_format !== "glb" || !converter.allowed_input_formats.includes("step")) {
    throw new Error("Grouped converter configuration does not allow STEP to GLB");
  }
  if (runtime.packageVersion !== PYTHON_OCP_PACKAGE_VERSION) {
    throw new Error(`cadquery-ocp ${PYTHON_OCP_PACKAGE_VERSION} is required`);
  }
  return {
    id: converter.id,
    version: converter.version,
    executableId: "cadquery-ocp",
    executableVersion: runtime.packageVersion,
    executablePath: runtime.executablePath,
    launcherArguments: [...runtime.launcherArguments],
    allowedInputFormats: ["step"],
    outputFormat: "glb",
  };
}

export function buildPythonOcpConverterArguments(input: {
  readonly launcherArguments: readonly string[];
  readonly converterScriptPath: string;
  readonly inputPath: string;
  readonly outputPath: string;
  readonly inputFormat: string;
  readonly inputSha256: string;
}): readonly string[] {
  if (!/^[0-9a-f]{64}$/.test(input.inputSha256)) throw new Error("Python converter requires an exact lowercase source SHA-256");
  if (!["step", "stp", "iges", "igs"].includes(input.inputFormat)) throw new Error("Python converter input format is not allow-listed");
  return [
    ...input.launcherArguments,
    input.converterScriptPath,
    "--input", input.inputPath,
    "--output", input.outputPath,
    "--input-format", input.inputFormat,
    "--expected-source-sha256", input.inputSha256,
    "--receipt", `${input.outputPath}.receipt.json`,
  ];
}

export interface OperationFamilyAttempt {
  readonly operationId: string;
  readonly result: string;
  readonly reusableArtifact: boolean;
}

export type OperationFamilyPlan =
  | { readonly action: "reuse"; readonly operationId: string; readonly retryNumber: number | null }
  | { readonly action: "attempt"; readonly operationId: string; readonly retryNumber: number };

function operationFamilyRetryNumber(baseOperationId: string, operationId: string): number | null {
  if (operationId === baseOperationId) return 0;
  const prefix = `${baseOperationId}:retry:`;
  if (!operationId.startsWith(prefix)) return null;
  const suffix = operationId.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(suffix)) return null;
  const retryNumber = Number(suffix);
  return Number.isSafeInteger(retryNumber) ? retryNumber : null;
}

/**
 * Plans one exact operation family without treating a historical failure's retryable flag as
 * permanent family state. Occupied IDs include completed attempts, so a later valid run never
 * repeats the same operation ID.
 */
export function planOperationFamily(input: {
  readonly baseOperationId: string;
  readonly attempts: readonly OperationFamilyAttempt[];
  readonly occupiedOperationIds: readonly string[];
  readonly remainingAttempts: number;
}): OperationFamilyPlan {
  const reusable = input.attempts.filter((attempt) => attempt.result === "ok" && attempt.reusableArtifact);
  if (reusable.length > 1) {
    throw new Error(`Multiple successful reusable attempts exist for operation family ${input.baseOperationId}`);
  }
  if (reusable.length === 1) {
    const operationId = reusable[0]!.operationId;
    return {
      action: "reuse",
      operationId,
      retryNumber: operationFamilyRetryNumber(input.baseOperationId, operationId),
    };
  }
  if (!Number.isSafeInteger(input.remainingAttempts) || input.remainingAttempts < 1) {
    throw new Error(`No configured attempt remains for unfinished operation family ${input.baseOperationId}`);
  }
  const occupied = new Set([
    ...input.attempts.map((attempt) => attempt.operationId),
    ...input.occupiedOperationIds,
  ]);
  const retryNumbers = [...occupied].flatMap((operationId) => {
    const retryNumber = operationFamilyRetryNumber(input.baseOperationId, operationId);
    return retryNumber === null ? [] : [retryNumber];
  });
  const nextRetry = retryNumbers.length === 0 ? 0 : Math.max(...retryNumbers) + 1;
  return {
    action: "attempt",
    operationId: nextRetry === 0 ? input.baseOperationId : `${input.baseOperationId}:retry:${nextRetry}`,
    retryNumber: nextRetry,
  };
}

export interface GroupedResourceStatus {
  readonly key: string;
  readonly required: boolean;
  readonly status: "downloaded" | "reused" | "failed";
  readonly operationId: string | null;
  readonly artifactId: string | null;
  readonly failure: {
    readonly category: string;
    readonly code: string | null;
    readonly message: string;
  } | null;
}

/** Keeps optional documentation failure independent from the required STEP publication path. */
export function groupedPublicationCoverage(input: {
  readonly resources: readonly GroupedResourceStatus[];
  readonly stepExtracted: boolean;
  readonly converted: boolean;
  readonly validated: boolean;
  readonly mappingsComplete: boolean;
  readonly cardsComplete: boolean;
}): {
  readonly canPublish: boolean;
  readonly coverage: "complete" | "partial";
  readonly unavailableResources: readonly string[];
  readonly unavailableComponents: readonly string[];
  readonly unavailableCards: readonly string[];
} {
  const unavailableResources = input.resources
    .filter((resource) => resource.status === "failed")
    .map((resource) => resource.key);
  const requiredResourcesAvailable = input.resources
    .filter((resource) => resource.required)
    .every((resource) => resource.status !== "failed" && resource.artifactId !== null);
  const canPublish = requiredResourcesAvailable && input.stepExtracted && input.converted && input.validated;
  const unavailableComponents = input.mappingsComplete ? [] : ["component-rpi5-broadcom-2712zpkfsb00c1t"];
  const unavailableCards = input.cardsComplete ? [] : ["verified-required-component-card"];
  return {
    canPublish,
    coverage: unavailableResources.length === 0 && unavailableComponents.length === 0
      && unavailableCards.length === 0 ? "complete" : "partial",
    unavailableResources,
    unavailableComponents,
    unavailableCards,
  };
}
