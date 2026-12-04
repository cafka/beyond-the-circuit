import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { isZipMetadataEntry, normalizeZipEntryName } from "../infrastructure/ecad/ecadFormats";
import {
  SourceCandidateSchema,
  SourceRecordSchema,
  GLTF_SCENE_ROOT_SENTINEL,
  type SourceCandidate,
  type SourceRecord,
} from "@btc/shared";

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRIES = 2_000;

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

/** Most STEP entries extracted from one archive (board, assemblies, variants); the caller ranks them. */
const MAX_STEP_ENTRIES = 8;

/**
 * Extracts STEP entries after validating the central directory, paths, sizes, methods, and CRCs. Directory entries,
 * "./" prefixes and repeated separators are normalized like Python's zipfile (ITC); traversal is still rejected.
 */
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
    const name = normalizeZipEntryName(Buffer.from(input.subarray(cursor + 46, cursor + 46 + nameLength)).toString("utf8"));
    totalDeclared += uncompressed;
    if (totalDeclared > limits.maxTotalBytes) throw new Error("ZIP declared output exceeds the approved byte limit");
    if (name !== null && !isZipMetadataEntry(name) && /\.(?:step|stp)$/i.test(name) && selected.length < MAX_STEP_ENTRIES) {
      selected.push({ name, method, crc, compressed, uncompressed, local });
    }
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

interface GlbAccessorJson {
  readonly count?: unknown;
}

interface GlbPrimitiveJson {
  readonly mode?: unknown;
  readonly indices?: unknown;
  readonly attributes?: unknown;
}

interface GlbMeshJson {
  readonly primitives?: unknown;
}

interface GlbNodeJson {
  readonly name?: unknown;
  readonly mesh?: unknown;
  readonly children?: unknown;
}

interface GlbSceneJson {
  readonly name?: unknown;
  readonly nodes?: unknown;
}

interface GlbJson {
  readonly scene?: unknown;
  readonly scenes?: unknown;
  readonly nodes?: unknown;
  readonly meshes?: unknown;
  readonly accessors?: unknown;
  readonly materials?: unknown;
  readonly textures?: unknown;
  readonly images?: unknown;
  readonly buffers?: unknown;
  readonly animations?: unknown;
}

export interface GlbRenderMetrics {
  readonly fileBytes: number;
  readonly nodes: number;
  readonly meshes: number;
  readonly primitives: number;
  readonly triangles: number;
  readonly materials: number;
  readonly textures: number;
  readonly images: number;
  readonly buffers: number;
  readonly animations: number;
  readonly estimatedDrawCalls: number;
}

function glbJson(bytes: Uint8Array): GlbJson {
  if (bytes.byteLength < 20) throw new Error("GLB is too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) {
    throw new Error("GLB header is invalid");
  }
  if (view.getUint32(8, true) !== bytes.byteLength) throw new Error("GLB declared length differs from stored bytes");
  const jsonLength = view.getUint32(12, true);
  if (20 + jsonLength > bytes.byteLength || view.getUint32(16, true) !== 0x4e4f534a) {
    throw new Error("GLB JSON chunk is invalid");
  }
  const parsed: unknown = JSON.parse(
    Buffer.from(bytes.subarray(20, 20 + jsonLength)).toString("utf8").replace(/[\u0000\u0020]+$/u, ""),
  );
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("GLB JSON root is invalid");
  return parsed as GlbJson;
}

function objects(value: unknown): readonly Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item))
    : [];
}

function accessorElementCount(
  primitive: GlbPrimitiveJson,
  accessors: readonly GlbAccessorJson[],
): number {
  const index = Number.isSafeInteger(primitive.indices) ? Number(primitive.indices) : (() => {
    const attributes = primitive.attributes;
    if (attributes === null || typeof attributes !== "object" || Array.isArray(attributes)) return -1;
    const position = (attributes as Record<string, unknown>).POSITION;
    return Number.isSafeInteger(position) ? Number(position) : -1;
  })();
  const count = index >= 0 ? accessors[index]?.count : undefined;
  return Number.isSafeInteger(count) && Number(count) >= 0 ? Number(count) : 0;
}

/** Reads render-cost metadata directly from the GLB JSON chunk without constructing Three.js objects. */
export function parseGlbRenderMetrics(bytes: Uint8Array): GlbRenderMetrics {
  const json = glbJson(bytes);
  const nodes = objects(json.nodes) as readonly GlbNodeJson[];
  const meshes = objects(json.meshes) as readonly GlbMeshJson[];
  const accessors = objects(json.accessors) as readonly GlbAccessorJson[];
  const primitiveCounts = meshes.map((mesh) => objects(mesh.primitives).length);
  let primitives = 0;
  let triangles = 0;
  for (const mesh of meshes) {
    for (const primitive of objects(mesh.primitives) as readonly GlbPrimitiveJson[]) {
      primitives += 1;
      const elements = accessorElementCount(primitive, accessors);
      const mode = Number.isSafeInteger(primitive.mode) ? Number(primitive.mode) : 4;
      if (mode === 4) triangles += Math.floor(elements / 3);
      else if (mode === 5 || mode === 6) triangles += Math.max(0, elements - 2);
    }
  }
  const estimatedDrawCalls = nodes.reduce((total, node) => {
    const meshIndex = Number.isSafeInteger(node.mesh) ? Number(node.mesh) : -1;
    return total + (meshIndex >= 0 ? (primitiveCounts[meshIndex] ?? 0) : 0);
  }, 0);
  return {
    fileBytes: bytes.byteLength,
    nodes: nodes.length,
    meshes: meshes.length,
    primitives,
    triangles,
    materials: objects(json.materials).length,
    textures: objects(json.textures).length,
    images: objects(json.images).length,
    buffers: objects(json.buffers).length,
    animations: objects(json.animations).length,
    estimatedDrawCalls,
  };
}

export interface GlbSceneMetadata {
  readonly defaultSceneIndex: number;
  readonly defaultSceneName: string | null;
  readonly sceneRootNodeIndices: readonly number[];
  readonly namedSceneRoots: readonly { readonly index: number; readonly name: string }[];
  readonly nodeParents: readonly (number | null)[];
  readonly renderableMeshNodeIndices: readonly number[];
  readonly resolvedRootName: string;
  readonly usesSceneRootSentinel: boolean;
}

function glbIndices(value: unknown, limit: number): number[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => Number.isSafeInteger(candidate)
    && Number(candidate) >= 0 && Number(candidate) < limit ? [Number(candidate)] : []);
}

/** Resolves one full-model root from the default glTF scene, never from array/name order. */
export function parseGlbSceneMetadata(bytes: Uint8Array): GlbSceneMetadata {
  const json = glbJson(bytes);
  const nodes = objects(json.nodes) as readonly GlbNodeJson[];
  const scenes = objects(json.scenes) as readonly GlbSceneJson[];
  if (scenes.length === 0) throw new Error("GLB has no scene");
  const requestedScene = Number.isSafeInteger(json.scene) ? Number(json.scene) : 0;
  if (requestedScene < 0 || requestedScene >= scenes.length) throw new Error("GLB default scene index is invalid");
  const scene = scenes[requestedScene]!;
  const sceneRoots = [...new Set(glbIndices(scene.nodes, nodes.length))];
  if (sceneRoots.length === 0) throw new Error("GLB default scene has no root nodes");

  const parents = Array<number | null>(nodes.length).fill(null);
  nodes.forEach((node, parent) => {
    for (const child of glbIndices(node.children, nodes.length)) {
      if (parents[child] !== null && parents[child] !== parent) throw new Error("GLB node has multiple parents");
      parents[child] = parent;
    }
  });
  const reachable = new Set<number>();
  const pending = [...sceneRoots];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    pending.push(...glbIndices(nodes[current]?.children, nodes.length));
  }
  const renderable = [...reachable].filter((index) => {
    const mesh = nodes[index]?.mesh;
    return Number.isSafeInteger(mesh) && Number(mesh) >= 0;
  }).sort((left, right) => left - right);

  let resolvedRootName: string = GLTF_SCENE_ROOT_SENTINEL;
  if (sceneRoots.length === 1 && renderable.length > 0) {
    const ancestors = (index: number): number[] => {
      const result: number[] = [];
      const seen = new Set<number>();
      let current: number | null = index;
      while (current !== null && !seen.has(current)) {
        seen.add(current);
        result.push(current);
        current = parents[current] ?? null;
      }
      return result;
    };
    let common = new Set(ancestors(renderable[0]!));
    for (const index of renderable.slice(1)) {
      const next = new Set(ancestors(index));
      common = new Set([...common].filter((candidate) => next.has(candidate)));
    }
    const nameCounts = new Map<string, number>();
    nodes.forEach((node) => {
      if (typeof node.name === "string" && node.name.trim() !== "") {
        nameCounts.set(node.name, (nameCounts.get(node.name) ?? 0) + 1);
      }
    });
    const depth = (index: number): number => ancestors(index).length;
    const namedCommon = [...common]
      .filter((index) => typeof nodes[index]?.name === "string"
        && (nodes[index]!.name as string).trim() !== ""
        && nameCounts.get(nodes[index]!.name as string) === 1)
      .sort((left, right) => depth(right) - depth(left) || left - right);
    const selected = namedCommon[0];
    if (selected !== undefined) resolvedRootName = nodes[selected]!.name as string;
  }

  return {
    defaultSceneIndex: requestedScene,
    defaultSceneName: typeof scene.name === "string" && scene.name.trim() !== "" ? scene.name : null,
    sceneRootNodeIndices: sceneRoots,
    namedSceneRoots: sceneRoots.flatMap((index) => {
      const name = nodes[index]?.name;
      return typeof name === "string" && name.trim() !== "" ? [{ index, name }] : [];
    }),
    nodeParents: parents,
    renderableMeshNodeIndices: renderable,
    resolvedRootName,
    usesSceneRootSentinel: resolvedRootName === GLTF_SCENE_ROOT_SENTINEL,
  };
}

export interface GlbNamedMeshNode {
  readonly index: number;
  readonly name: string;
  readonly normalizedName: string;
}

export function normalizeGlbNodeName(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
}

/** Returns only uniquely named renderable nodes from the default scene. */
export function parseGlbNamedMeshNodes(bytes: Uint8Array): readonly GlbNamedMeshNode[] {
  const json = glbJson(bytes);
  const nodes = objects(json.nodes) as readonly GlbNodeJson[];
  const metadata = parseGlbSceneMetadata(bytes);
  const rawCounts = new Map<string, number>();
  for (const index of metadata.renderableMeshNodeIndices) {
    const name = nodes[index]?.name;
    if (typeof name === "string" && name.trim() !== "") rawCounts.set(name, (rawCounts.get(name) ?? 0) + 1);
  }
  return metadata.renderableMeshNodeIndices.flatMap((index) => {
    const name = nodes[index]?.name;
    return typeof name === "string" && name.trim() !== "" && rawCounts.get(name) === 1
      ? [{ index, name, normalizedName: normalizeGlbNodeName(name) }]
      : [];
  });
}

export function glbNodeNames(bytes: Uint8Array): readonly string[] {
  const json = glbJson(bytes);
  return [...new Set((objects(json.nodes) as readonly GlbNodeJson[]).flatMap(
    (node) => typeof node.name === "string" && node.name.trim() !== "" ? [node.name] : [],
  ))];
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
  const historicalPrefix = `${baseOperationId}:retry:`;
  const safePrefix = `${baseOperationId}-retry-`;
  const prefix = operationId.startsWith(historicalPrefix)
    ? historicalPrefix
    : operationId.startsWith(safePrefix) ? safePrefix : null;
  if (prefix === null) return null;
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
    operationId: nextRetry === 0 ? input.baseOperationId : `${input.baseOperationId}-retry-${nextRetry}`,
    retryNumber: nextRetry,
  };
}

export function projectGroupedConversionOutputIds(input: {
  readonly idSeed: string;
  readonly retryNumber: number;
}): {
  readonly outputArtifactId: string;
  readonly provenanceId: string;
  readonly artifactLinkId: string;
} {
  if (!/^[0-9a-f]{16}$/.test(input.idSeed)) {
    throw new Error("Grouped conversion ID seed must be a 16-character lowercase hexadecimal digest prefix");
  }
  if (!Number.isSafeInteger(input.retryNumber) || input.retryNumber < 0) {
    throw new Error("Grouped conversion retry number must be a non-negative safe integer");
  }
  const retrySuffix = input.retryNumber === 0 ? "" : `-retry-${input.retryNumber}`;
  return {
    outputArtifactId: `artifact-rpi5-real-glb-${input.idSeed}${retrySuffix}`,
    provenanceId: `provenance-cad-conversion-${input.idSeed}${retrySuffix}`,
    artifactLinkId: `link-cad-conversion-${input.idSeed}${retrySuffix}`,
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
