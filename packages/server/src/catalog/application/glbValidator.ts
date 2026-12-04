import { GLTF_SCENE_ROOT_SENTINEL, parseGltfNodeIndexReference, type BoardFace, type GlbArtifactReference } from "@btc/shared";
import type { ArtifactStore } from "../ports";
import {
  ArtifactLifecycleCoordinator,
  type ArtifactLifecycleFailureMetadata,
} from "./artifactLifecycleCoordinator";

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const TRANSFORM_FIELDS = {
  matrix: 16,
  rotation: 4,
  scale: 3,
  translation: 3,
} as const;
const ACCESSOR_COMPONENT_BYTES: Readonly<Record<number, number>> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};
const ACCESSOR_TYPE_COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

/**
 * glTF extensions that the Three.js GLTFLoader used by the viewer handles without extra decoders. Draco, meshopt
 * and KTX2/Basis are not listed: the viewer configures none of those decoders. Quantized meshes are not listed
 * because dimension measurement reads float positions.
 */
export const THREE_COMPATIBLE_GLB_EXTENSIONS = [
  "KHR_materials_clearcoat",
  "KHR_materials_dispersion",
  "KHR_materials_emissive_strength",
  "KHR_materials_ior",
  "KHR_materials_iridescence",
  "KHR_materials_sheen",
  "KHR_materials_specular",
  "KHR_materials_transmission",
  "KHR_materials_unlit",
  "KHR_materials_volume",
  "KHR_materials_anisotropy",
  "KHR_texture_transform",
  "KHR_lights_punctual",
  "EXT_texture_webp",
  "EXT_texture_avif",
] as const;

export interface GlbValidationLimits {
  readonly maxBytes: number;
  readonly maxNodes: number;
  readonly maxMeshes: number;
  readonly maxMaterials: number;
  readonly maxBuffers: number;
  readonly maxBufferViews: number;
  readonly maxAccessors: number;
  readonly maxPrimitives: number;
  readonly maxTriangles: number;
  readonly maxTextures: number;
  readonly maxImages: number;
  readonly maxDimensionMm: number;
}

export interface GlbMappingExpectation {
  readonly componentId: string;
  readonly nodeName: string;
  readonly face: BoardFace;
}

export interface GlbRootManifest {
  readonly faces: Partial<Record<BoardFace, string>>;
  readonly accessories: readonly { readonly entityId: string; readonly nodeName: string }[];
}

export interface GlbDimensionsMm {
  readonly x: number | null;
  readonly y: number | null;
  readonly z: number | null;
}

export interface GlbDimensionExpectation {
  readonly evidence: GlbDimensionsMm;
  readonly manifest: GlbDimensionsMm;
  readonly evidenceIds: readonly string[];
  readonly absoluteToleranceMm: number;
  readonly relativeTolerance: number;
}

export interface GlbValidationProvenanceInput {
  readonly conversionProvenanceId: string;
  readonly mappingManifestId: string;
  readonly evidenceIds: readonly string[];
}

export interface GlbValidationRequest {
  readonly validationId: string;
  readonly artifactId: string;
  readonly roots: GlbRootManifest;
  readonly mappings: readonly GlbMappingExpectation[];
  readonly dimensions: GlbDimensionExpectation | null;
  readonly provenance: GlbValidationProvenanceInput;
}

export interface GlbValidationDiagnostic {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface GlbValidationMetadata {
  readonly validatorId: string;
  readonly validatorVersion: string;
  readonly validationId: string;
  readonly validatedAt: string;
  readonly artifactId: string;
  readonly artifactSha256: string | null;
  readonly byteSize: number | null;
  /** Exact roots and mappings covered by this structural validation. */
  readonly roots: GlbRootManifest;
  readonly mappings: readonly GlbMappingExpectation[];
  readonly counts: {
    readonly nodes: number;
    readonly meshes: number;
    readonly materials: number;
    readonly buffers: number;
    readonly bufferViews: number;
    readonly accessors: number;
    readonly primitives: number;
    readonly triangles: number;
    readonly textures: number;
    readonly images: number;
  };
  readonly extensionsUsed: readonly string[];
  readonly measuredDimensionsMm: GlbDimensionsMm | null;
  readonly mappingCount: number;
  readonly diagnosticsTruncated: boolean;
}

export interface GlbValidationProvenance extends GlbValidationProvenanceInput {
  readonly validatorId: string;
  readonly validatorVersion: string;
  readonly validationId: string;
  readonly artifactId: string;
  readonly artifactSha256: string | null;
  readonly result: "validated" | "rejected";
}

export type GlbValidationResult =
  | {
      readonly ok: true;
      /** This is the only artifact reference suitable for a ViewerProjection. */
      readonly activeArtifact: GlbArtifactReference;
      readonly metadata: GlbValidationMetadata;
      readonly provenance: GlbValidationProvenance;
      readonly diagnostics: readonly GlbValidationDiagnostic[];
    }
  | {
      readonly ok: false;
      readonly metadata: GlbValidationMetadata;
      readonly provenance: GlbValidationProvenance;
      readonly diagnostics: readonly GlbValidationDiagnostic[];
      readonly quarantine: {
        readonly attempted: boolean;
        readonly invalidatedGeometryRecordIds: readonly string[];
        readonly failure: ArtifactLifecycleFailureMetadata | null;
      };
    };

export interface GlbValidatorOptions {
  readonly id: string;
  readonly version: string;
  readonly store: ArtifactStore;
  readonly lifecycle: ArtifactLifecycleCoordinator;
  readonly limits: GlbValidationLimits;
  readonly allowedExtensions: readonly string[];
  readonly maxDiagnostics: number;
  readonly maxDiagnosticBytes: number;
  readonly now?: () => Date;
}

interface JsonObject { readonly [key: string]: unknown }
interface ParsedGlb {
  readonly json: JsonObject;
  readonly bin: Uint8Array | null;
}

interface MutableCounts {
  nodes: number;
  meshes: number;
  materials: number;
  buffers: number;
  bufferViews: number;
  accessors: number;
  primitives: number;
  triangles: number;
  textures: number;
  images: number;
}

class Diagnostics {
  readonly items: GlbValidationDiagnostic[] = [];
  truncated = false;

  constructor(
    private readonly maximum: number,
    private readonly maximumBytes: number,
  ) {}

  add(code: string, path: string, message: string): void {
    if (this.items.length >= this.maximum) {
      this.truncated = true;
      return;
    }
    const bytes = Buffer.from(message, "utf8");
    const bounded = bytes.byteLength <= this.maximumBytes
      ? message
      : bytes.subarray(0, this.maximumBytes).toString("utf8");
    if (bounded !== message) this.truncated = true;
    this.items.push({ code, path, message: bounded });
  }
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function objectArray(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function finiteArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value)
    && value.length === length
    && value.every((item) => typeof item === "number" && Number.isFinite(item));
}

function positiveSafeLimit(value: number, name: string, allowZero = true): number {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`${name} must be a ${allowZero ? "non-negative" : "positive"} safe integer`);
  }
  return value;
}

function emptyCounts(): MutableCounts {
  return {
    nodes: 0,
    meshes: 0,
    materials: 0,
    buffers: 0,
    bufferViews: 0,
    accessors: 0,
    primitives: 0,
    triangles: 0,
    textures: 0,
    images: 0,
  };
}

function nullDimensions(): GlbDimensionsMm {
  return { x: null, y: null, z: null };
}

function safeArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readIndex(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
}

function composeNodeMatrix(node: JsonObject): number[] {
  if (finiteArray(node.matrix, 16)) return [...node.matrix];
  const translation = finiteArray(node.translation, 3) ? node.translation : [0, 0, 0];
  const rotation = finiteArray(node.rotation, 4) ? node.rotation : [0, 0, 0, 1];
  const scale = finiteArray(node.scale, 3) ? node.scale : [1, 1, 1];
  const [x, y, z, w] = rotation;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return [
    (1 - (yy + zz)) * scale[0], (xy + wz) * scale[0], (xz - wy) * scale[0], 0,
    (xy - wz) * scale[1], (1 - (xx + zz)) * scale[1], (yz + wx) * scale[1], 0,
    (xz + wy) * scale[2], (yz - wx) * scale[2], (1 - (xx + yy)) * scale[2], 0,
    translation[0], translation[1], translation[2], 1,
  ];
}

function multiplyMatrices(left: readonly number[], right: readonly number[]): number[] {
  const result = Array<number>(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      for (let inner = 0; inner < 4; inner += 1) {
        result[column * 4 + row] += left[inner * 4 + row]! * right[column * 4 + inner]!;
      }
    }
  }
  return result;
}

function transformPoint(matrix: readonly number[], point: readonly number[]): [number, number, number] {
  return [
    matrix[0]! * point[0]! + matrix[4]! * point[1]! + matrix[8]! * point[2]! + matrix[12]!,
    matrix[1]! * point[0]! + matrix[5]! * point[1]! + matrix[9]! * point[2]! + matrix[13]!,
    matrix[2]! * point[0]! + matrix[6]! * point[1]! + matrix[10]! * point[2]! + matrix[14]!,
  ];
}

/** Board-neutral GLB trust-boundary validation. It never invokes a converter or resolves a URI. */
export class GlbValidator {
  private readonly now: () => Date;
  private readonly allowedExtensions: ReadonlySet<string>;

  constructor(private readonly options: GlbValidatorOptions) {
    if (options.id.trim().length === 0 || options.version.trim().length === 0) {
      throw new Error("GLB validator identity and version are required");
    }
    for (const [name, value] of Object.entries(options.limits)) {
      if (name === "maxDimensionMm") {
        if (!Number.isFinite(value) || value <= 0) throw new Error("maxDimensionMm must be finite and positive");
      } else {
        positiveSafeLimit(value, name, name !== "maxBytes");
      }
    }
    positiveSafeLimit(options.maxDiagnostics, "maxDiagnostics", false);
    positiveSafeLimit(options.maxDiagnosticBytes, "maxDiagnosticBytes", false);
    if (new Set(options.allowedExtensions).size !== options.allowedExtensions.length
        || options.allowedExtensions.some((extension) => extension.trim().length === 0)) {
      throw new Error("Allowed GLB extensions must be unique non-empty names");
    }
    this.allowedExtensions = new Set(options.allowedExtensions);
    this.now = options.now ?? (() => new Date());
  }

  async validate(request: GlbValidationRequest): Promise<GlbValidationResult> {
    const diagnostics = new Diagnostics(this.options.maxDiagnostics, this.options.maxDiagnosticBytes);
    const counts = emptyCounts();
    const extensionsUsed: string[] = [];
    let artifactSha256: string | null = null;
    let byteSize: number | null = null;
    let measuredDimensionsMm: GlbDimensionsMm | null = null;

    const failure = async (attemptQuarantine: boolean): Promise<GlbValidationResult> => {
      let quarantineFailure: ArtifactLifecycleFailureMetadata | null = null;
      let invalidatedGeometryRecordIds: readonly string[] = [];
      if (attemptQuarantine) {
        try {
          const quarantined = await this.options.lifecycle.quarantineInvalid(
            request.artifactId,
            diagnostics.items[0]?.code ?? "glb_validation_failed",
          );
          invalidatedGeometryRecordIds = quarantined.invalidatedGeometryRecordIds;
        } catch (error) {
          if (error instanceof Error && "metadata" in error) {
            quarantineFailure = (error as Error & { metadata: ArtifactLifecycleFailureMetadata }).metadata;
          }
        }
      }
      const metadata = this.metadata(
        request, artifactSha256, byteSize, counts, extensionsUsed, measuredDimensionsMm, diagnostics.truncated,
      );
      return {
        ok: false,
        metadata,
        provenance: this.provenance(request, artifactSha256, "rejected"),
        diagnostics: diagnostics.items,
        quarantine: { attempted: attemptQuarantine, invalidatedGeometryRecordIds, failure: quarantineFailure },
      };
    };

    let artifact;
    try {
      artifact = await this.options.lifecycle.verifyActive(request.artifactId);
    } catch {
      diagnostics.add("artifact_integrity_unavailable", "artifact", "GLB candidate is not integrity-active");
      return failure(false);
    }
    artifactSha256 = artifact.sha256;
    byteSize = artifact.byte_size;
    if (artifact.media_type !== "model/gltf-binary") {
      diagnostics.add("invalid_media_type", "artifact.media_type", "Artifact media type is not model/gltf-binary");
      return failure(true);
    }
    if (artifact.byte_size > this.options.limits.maxBytes) {
      diagnostics.add("byte_limit_exceeded", "artifact.byte_size", "GLB exceeds the configured byte limit");
      return failure(true);
    }

    let bytes: Uint8Array;
    try {
      const read = await this.options.store.open(artifact.store_key);
      const chunks: Uint8Array[] = [];
      let observed = 0;
      for await (const chunk of read.bytes) {
        observed += chunk.byteLength;
        if (observed > this.options.limits.maxBytes || observed > artifact.byte_size) {
          diagnostics.add("byte_limit_exceeded", "artifact.bytes", "Stored GLB bytes exceed their declared or configured limit");
          return failure(true);
        }
        chunks.push(chunk);
      }
      bytes = Uint8Array.from(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
      if (bytes.byteLength !== artifact.byte_size) {
        diagnostics.add("artifact_length_mismatch", "artifact.bytes", "Stored GLB length changed after integrity verification");
        return failure(true);
      }
    } catch {
      diagnostics.add("artifact_read_failed", "artifact.bytes", "Stored GLB bytes could not be read");
      return failure(true);
    }

    const parsed = this.parseContainer(bytes, diagnostics);
    if (parsed === null) return failure(true);
    const nodes = objectArray(parsed.json.nodes);
    const meshes = objectArray(parsed.json.meshes);
    const materials = objectArray(parsed.json.materials);
    const buffers = objectArray(parsed.json.buffers);
    const bufferViews = objectArray(parsed.json.bufferViews);
    const accessors = objectArray(parsed.json.accessors);
    const textures = objectArray(parsed.json.textures);
    const images = objectArray(parsed.json.images);
    Object.assign(counts, {
      nodes: nodes.length,
      meshes: meshes.length,
      materials: materials.length,
      buffers: buffers.length,
      bufferViews: bufferViews.length,
      accessors: accessors.length,
      textures: textures.length,
      images: images.length,
    });

    this.checkCollectionLimits(counts, diagnostics);
    this.checkExtensions(parsed.json, extensionsUsed, diagnostics);
    this.checkExternalResources(buffers, images, diagnostics);
    this.checkTransforms(nodes, diagnostics);
    this.checkBuffers(parsed.bin, buffers, bufferViews, accessors, diagnostics);
    this.checkGraphReferences(parsed.json, nodes, meshes, materials, accessors, textures, images, counts, diagnostics);
    this.checkRootsAndMappings(parsed.json, nodes, request.roots, request.mappings, diagnostics);
    measuredDimensionsMm = this.measureDimensions(nodes, meshes, accessors);
    this.checkDimensions(request.dimensions, measuredDimensionsMm, diagnostics);

    if (diagnostics.items.length > 0) return failure(true);
    const metadata = this.metadata(
      request, artifact.sha256, artifact.byte_size, counts, extensionsUsed, measuredDimensionsMm, diagnostics.truncated,
    );
    return {
      ok: true,
      activeArtifact: {
        id: artifact.id,
        checksum: artifact.sha256,
        media_type: "model/gltf-binary",
      },
      metadata,
      provenance: this.provenance(request, artifact.sha256, "validated"),
      diagnostics: diagnostics.items,
    };
  }

  private parseContainer(bytes: Uint8Array, diagnostics: Diagnostics): ParsedGlb | null {
    if (bytes.byteLength < 20) {
      diagnostics.add("glb_header_truncated", "header", "GLB is too short to contain a header and JSON chunk");
      return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== GLB_MAGIC) diagnostics.add("glb_magic_invalid", "header.magic", "GLB magic is invalid");
    if (view.getUint32(4, true) !== GLB_VERSION) diagnostics.add("glb_version_unsupported", "header.version", "Only GLB version 2 is supported");
    if (view.getUint32(8, true) !== bytes.byteLength) diagnostics.add("glb_length_mismatch", "header.length", "GLB declared length does not match stored bytes");
    let offset = 12;
    let json: JsonObject | null = null;
    let bin: Uint8Array | null = null;
    let chunkIndex = 0;
    while (offset < bytes.byteLength) {
      if (offset + 8 > bytes.byteLength) {
        diagnostics.add("glb_chunk_header_truncated", `chunks.${chunkIndex}`, "GLB chunk header is truncated");
        return null;
      }
      const length = view.getUint32(offset, true);
      const type = view.getUint32(offset + 4, true);
      offset += 8;
      if (length % 4 !== 0 || offset + length > bytes.byteLength) {
        diagnostics.add("glb_chunk_length_invalid", `chunks.${chunkIndex}`, "GLB chunk length is unaligned or exceeds the container");
        return null;
      }
      const payload = bytes.subarray(offset, offset + length);
      offset += length;
      if (chunkIndex === 0 && type !== JSON_CHUNK) {
        diagnostics.add("glb_json_chunk_missing", "chunks.0", "The first GLB chunk must be JSON");
      } else if (type === JSON_CHUNK) {
        if (json !== null || chunkIndex !== 0) {
          diagnostics.add("glb_json_chunk_duplicate", `chunks.${chunkIndex}`, "GLB must contain exactly one leading JSON chunk");
        } else {
          try {
            const text = Buffer.from(payload).toString("utf8").replace(/[\u0000\u0020]+$/u, "");
            const value: unknown = JSON.parse(text);
            if (!isObject(value)) diagnostics.add("glb_json_invalid", "chunks.0", "GLB JSON root must be an object");
            else json = value;
          } catch {
            diagnostics.add("glb_json_invalid", "chunks.0", "GLB JSON chunk is not valid JSON");
          }
        }
      } else if (type === BIN_CHUNK) {
        if (bin !== null) diagnostics.add("glb_bin_chunk_duplicate", `chunks.${chunkIndex}`, "GLB may contain at most one binary chunk");
        else bin = payload;
      } else {
        diagnostics.add("glb_chunk_type_unsupported", `chunks.${chunkIndex}`, "GLB contains an unsupported chunk type");
      }
      chunkIndex += 1;
    }
    if (offset !== bytes.byteLength) diagnostics.add("glb_length_mismatch", "chunks", "GLB chunks do not consume the declared container");
    if (json === null) return null;
    const asset = isObject(json.asset) ? json.asset : null;
    if (asset?.version !== "2.0") diagnostics.add("gltf_asset_version_unsupported", "asset.version", "glTF asset version must be 2.0");
    return { json, bin };
  }

  private checkCollectionLimits(counts: MutableCounts, diagnostics: Diagnostics): void {
    const pairs: ReadonlyArray<[keyof MutableCounts, number]> = [
      ["nodes", this.options.limits.maxNodes], ["meshes", this.options.limits.maxMeshes],
      ["materials", this.options.limits.maxMaterials], ["buffers", this.options.limits.maxBuffers],
      ["bufferViews", this.options.limits.maxBufferViews], ["accessors", this.options.limits.maxAccessors],
      ["textures", this.options.limits.maxTextures], ["images", this.options.limits.maxImages],
    ];
    for (const [name, limit] of pairs) {
      if (counts[name] > limit) diagnostics.add(`${name}_limit_exceeded`, name, `${name} exceeds its configured limit`);
    }
  }

  private checkExtensions(json: JsonObject, output: string[], diagnostics: Diagnostics): void {
    const used = safeArray(json.extensionsUsed);
    const required = safeArray(json.extensionsRequired);
    for (const [kind, values] of [["extensionsUsed", used], ["extensionsRequired", required]] as const) {
      values.forEach((value, index) => {
        if (typeof value !== "string" || value.length === 0) {
          diagnostics.add("extension_name_invalid", `${kind}.${index}`, "Extension names must be non-empty strings");
          return;
        }
        if (!output.includes(value)) output.push(value);
        if (!this.allowedExtensions.has(value)) {
          diagnostics.add("extension_unsupported", `${kind}.${index}`, "GLB extension is not allow-listed");
        }
      });
    }
    if (required.some((extension) => typeof extension === "string" && !used.includes(extension))) {
      diagnostics.add("extension_declaration_invalid", "extensionsRequired", "Every required extension must also be declared as used");
    }
  }

  private checkExternalResources(buffers: JsonObject[], images: JsonObject[], diagnostics: Diagnostics): void {
    buffers.forEach((buffer, index) => {
      if ("uri" in buffer) diagnostics.add("external_resource_rejected", `buffers.${index}.uri`, "GLB buffers cannot reference external or embedded URIs");
    });
    images.forEach((image, index) => {
      if ("uri" in image) diagnostics.add("external_resource_rejected", `images.${index}.uri`, "GLB images cannot reference external or embedded URIs");
      if ("mimeType" in image && image.mimeType !== "image/png" && image.mimeType !== "image/jpeg" && image.mimeType !== "image/webp") {
        diagnostics.add("image_media_type_unsafe", `images.${index}.mimeType`, "Image media type is not allow-listed");
      }
    });
  }

  private checkTransforms(nodes: JsonObject[], diagnostics: Diagnostics): void {
    nodes.forEach((node, nodeIndex) => {
      for (const [field, length] of Object.entries(TRANSFORM_FIELDS)) {
        if (field in node && !finiteArray(node[field], length)) {
          diagnostics.add("node_transform_non_finite", `nodes.${nodeIndex}.${field}`, "Node transform must contain only finite numbers with the required length");
        }
      }
      if ("matrix" in node && ("translation" in node || "rotation" in node || "scale" in node)) {
        diagnostics.add("node_transform_ambiguous", `nodes.${nodeIndex}`, "A node cannot combine matrix and TRS transforms");
      }
    });
  }

  private checkBuffers(
    bin: Uint8Array | null,
    buffers: JsonObject[],
    bufferViews: JsonObject[],
    accessors: JsonObject[],
    diagnostics: Diagnostics,
  ): void {
    if (buffers.length > 1) diagnostics.add("glb_buffer_count_invalid", "buffers", "A GLB can bind only one URI-free binary buffer");
    const declaredLength = buffers.length === 1 ? readIndex(buffers[0]?.byteLength) : null;
    if (bin === null && declaredLength !== null && declaredLength > 0) {
      diagnostics.add("glb_bin_chunk_missing", "buffers.0", "Declared binary buffer has no GLB binary chunk");
    }
    if (bin !== null && buffers.length === 0) diagnostics.add("glb_buffer_declaration_missing", "buffers", "Binary chunk requires one buffer declaration");
    if (bin !== null && declaredLength !== null
        && (declaredLength > bin.byteLength || bin.byteLength - declaredLength > 3)) {
      diagnostics.add("glb_bin_length_mismatch", "buffers.0.byteLength", "Binary chunk length is inconsistent with the declared buffer length");
    }
    bufferViews.forEach((bufferView, index) => {
      const buffer = readIndex(bufferView.buffer);
      const byteOffset = bufferView.byteOffset === undefined ? 0 : readIndex(bufferView.byteOffset);
      const byteLength = readIndex(bufferView.byteLength);
      if (buffer !== 0 || byteOffset === null || byteLength === null || declaredLength === null
          || byteOffset + byteLength > declaredLength) {
        diagnostics.add("buffer_view_out_of_bounds", `bufferViews.${index}`, "Buffer view is outside the declared GLB binary buffer");
      }
    });
    accessors.forEach((accessor, index) => {
      const count = readIndex(accessor.count);
      const componentBytes = typeof accessor.componentType === "number" ? ACCESSOR_COMPONENT_BYTES[accessor.componentType] : undefined;
      const components = typeof accessor.type === "string" ? ACCESSOR_TYPE_COMPONENTS[accessor.type] : undefined;
      const viewIndex = accessor.bufferView === undefined ? null : readIndex(accessor.bufferView);
      if (count === null || componentBytes === undefined || components === undefined) {
        diagnostics.add("accessor_invalid", `accessors.${index}`, "Accessor count, component type, or shape is invalid");
        return;
      }
      if (viewIndex === null) return;
      const bufferView = bufferViews[viewIndex];
      const accessorOffset = accessor.byteOffset === undefined ? 0 : readIndex(accessor.byteOffset);
      const viewLength = bufferView === undefined ? null : readIndex(bufferView.byteLength);
      const stride = bufferView?.byteStride === undefined ? componentBytes * components : readIndex(bufferView.byteStride);
      if (accessorOffset === null || viewLength === null || stride === null || stride < componentBytes * components
          || (count > 0 && accessorOffset + ((count - 1) * stride) + (componentBytes * components) > viewLength)) {
        diagnostics.add("accessor_out_of_bounds", `accessors.${index}`, "Accessor range exceeds its buffer view");
      }
    });
  }

  private checkGraphReferences(
    json: JsonObject,
    nodes: JsonObject[],
    meshes: JsonObject[],
    materials: JsonObject[],
    accessors: JsonObject[],
    textures: JsonObject[],
    images: JsonObject[],
    counts: MutableCounts,
    diagnostics: Diagnostics,
  ): void {
    const parents = new Map<number, number>();
    nodes.forEach((node, nodeIndex) => {
      const mesh = node.mesh === undefined ? null : readIndex(node.mesh);
      if (mesh !== null && mesh >= meshes.length) diagnostics.add("node_mesh_invalid", `nodes.${nodeIndex}.mesh`, "Node mesh index is out of range");
      safeArray(node.children).forEach((child, childIndex) => {
        const childNode = readIndex(child);
        if (childNode === null || childNode >= nodes.length || childNode === nodeIndex) {
          diagnostics.add("node_child_invalid", `nodes.${nodeIndex}.children.${childIndex}`, "Node child index is invalid");
        } else if (parents.has(childNode)) {
          diagnostics.add("node_multiple_parents", `nodes.${nodeIndex}.children.${childIndex}`, "Node graph cannot assign multiple parents to one node");
        } else {
          parents.set(childNode, nodeIndex);
        }
      });
    });
    const visiting = new Set<number>();
    const visited = new Set<number>();
    const visit = (index: number): void => {
      if (visiting.has(index)) {
        diagnostics.add("node_cycle", `nodes.${index}`, "Node graph contains a cycle");
        return;
      }
      if (visited.has(index)) return;
      visiting.add(index);
      safeArray(nodes[index]?.children).forEach((child) => {
        const childIndex = readIndex(child);
        if (childIndex !== null && childIndex < nodes.length) visit(childIndex);
      });
      visiting.delete(index);
      visited.add(index);
    };
    nodes.forEach((_node, index) => visit(index));

    objectArray(json.scenes).forEach((scene, sceneIndex) => safeArray(scene.nodes).forEach((node, index) => {
      const nodeIndex = readIndex(node);
      if (nodeIndex === null || nodeIndex >= nodes.length) diagnostics.add("scene_node_invalid", `scenes.${sceneIndex}.nodes.${index}`, "Scene node index is out of range");
    }));
    meshes.forEach((mesh, meshIndex) => {
      const primitives = objectArray(mesh.primitives);
      counts.primitives += primitives.length;
      primitives.forEach((primitive, primitiveIndex) => {
        const material = primitive.material === undefined ? null : readIndex(primitive.material);
        if (material !== null && material >= materials.length) diagnostics.add("primitive_material_invalid", `meshes.${meshIndex}.primitives.${primitiveIndex}.material`, "Primitive material index is out of range");
        const attributes = isObject(primitive.attributes) ? primitive.attributes : {};
        for (const [semantic, accessorValue] of Object.entries(attributes)) {
          const accessor = readIndex(accessorValue);
          if (accessor === null || accessor >= accessors.length) diagnostics.add("primitive_accessor_invalid", `meshes.${meshIndex}.primitives.${primitiveIndex}.attributes.${semantic}`, "Primitive accessor index is out of range");
        }
        const indexAccessor = primitive.indices === undefined ? null : readIndex(primitive.indices);
        if (indexAccessor !== null && indexAccessor >= accessors.length) diagnostics.add("primitive_indices_invalid", `meshes.${meshIndex}.primitives.${primitiveIndex}.indices`, "Primitive indices accessor is out of range");
        const positionAccessor = readIndex(attributes.POSITION);
        const elementAccessor = indexAccessor ?? positionAccessor;
        const elementCount = elementAccessor === null || elementAccessor >= accessors.length ? 0 : readIndex(accessors[elementAccessor]?.count) ?? 0;
        const mode = primitive.mode === undefined ? 4 : readIndex(primitive.mode);
        if (mode === null || mode > 6) diagnostics.add("primitive_mode_unsupported", `meshes.${meshIndex}.primitives.${primitiveIndex}.mode`, "Primitive mode is unsupported");
        else if (mode === 4) counts.triangles += Math.floor(elementCount / 3);
        else if (mode === 5 || mode === 6) counts.triangles += Math.max(0, elementCount - 2);
      });
    });
    if (counts.primitives > this.options.limits.maxPrimitives) diagnostics.add("primitives_limit_exceeded", "meshes", "Mesh primitives exceed their configured limit");
    if (counts.triangles > this.options.limits.maxTriangles) diagnostics.add("triangles_limit_exceeded", "meshes", "Mesh triangles exceed their configured limit");
    textures.forEach((texture, index) => {
      const source = texture.source === undefined ? null : readIndex(texture.source);
      if (source !== null && source >= images.length) diagnostics.add("texture_source_invalid", `textures.${index}.source`, "Texture source index is out of range");
    });
  }

  private checkRootsAndMappings(
    json: JsonObject,
    nodes: JsonObject[],
    roots: GlbRootManifest,
    mappings: readonly GlbMappingExpectation[],
    diagnostics: Diagnostics,
  ): void {
    const names = new Map<string, number[]>();
    nodes.forEach((node, index) => {
      if (typeof node.name === "string") names.set(node.name, [...(names.get(node.name) ?? []), index]);
    });
    const rootEntries: Array<{ label: string; name: string; face: BoardFace | null }> = [];
    for (const face of ["front", "rear"] as const) {
      const name = roots.faces[face];
      if (name !== undefined) rootEntries.push({ label: `faces.${face}`, name, face });
    }
    roots.accessories.forEach((accessory, index) => rootEntries.push({
      label: `accessories.${index}`,
      name: accessory.nodeName,
      face: null,
    }));
    const resolve = (name: string, path: string): number | null => {
      const byIndex = parseGltfNodeIndexReference(name);
      if (byIndex !== null) {
        if (byIndex >= nodes.length) { diagnostics.add("mapping_node_missing", path, "Referenced glTF node index is out of range"); return null; }
        return byIndex;
      }
      const matches = names.get(name) ?? [];
      if (matches.length !== 1) {
        diagnostics.add(matches.length === 0 ? "mapping_node_missing" : "mapping_node_duplicate", path, "Required node name must resolve to exactly one GLB node");
        return null;
      }
      return matches[0]!;
    };
    const descendants = (root: number): Set<number> => {
      const found = new Set<number>();
      const pending = [root];
      while (pending.length > 0) {
        const current = pending.pop()!;
        if (found.has(current)) continue;
        found.add(current);
        safeArray(nodes[current]?.children).forEach((child) => {
          const index = readIndex(child);
          if (index !== null && index < nodes.length) pending.push(index);
        });
      }
      return found;
    };
    const sceneSubtree = (): Set<number> => {
      const scenes = objectArray(json.scenes);
      const sceneIndex = json.scene === undefined ? 0 : readIndex(json.scene);
      if (sceneIndex === null || sceneIndex >= scenes.length) {
        diagnostics.add("scene_root_invalid", "scene", "Default glTF scene must resolve before using the scene-root sentinel");
        return new Set<number>();
      }
      const roots = safeArray(scenes[sceneIndex]?.nodes)
        .map(readIndex)
        .filter((index): index is number => index !== null && index < nodes.length);
      if (roots.length === 0) {
        diagnostics.add("scene_root_invalid", `scenes.${sceneIndex}.nodes`, "Default glTF scene has no valid roots");
        return new Set<number>();
      }
      const result = new Set<number>();
      roots.forEach((root) => descendants(root).forEach((node) => result.add(node)));
      return result;
    };
    const resolvedRoots = rootEntries.map((root) => {
      if (root.name === GLTF_SCENE_ROOT_SENTINEL) {
        return { ...root, index: null, subtree: sceneSubtree() };
      }
      const index = resolve(root.name, root.label);
      return { ...root, index, subtree: index === null ? new Set<number>() : descendants(index) };
    });
    for (let left = 0; left < resolvedRoots.length; left += 1) {
      for (let right = left + 1; right < resolvedRoots.length; right += 1) {
        const overlaps = [...resolvedRoots[left]!.subtree].some((node) => resolvedRoots[right]!.subtree.has(node));
        if (overlaps) diagnostics.add("root_overlap", `${resolvedRoots[left]!.label}|${resolvedRoots[right]!.label}`, "Face and accessory root subtrees must be disjoint");
      }
    }
    const mappingNames = mappings.map((mapping) => mapping.nodeName);
    if (new Set(mappingNames).size !== mappingNames.length) {
      diagnostics.add("mapping_node_duplicate", "mappings", "Each component mapping must use a distinct GLB node name");
    }
    const componentIds = mappings.map((mapping) => mapping.componentId);
    if (new Set(componentIds).size !== componentIds.length) diagnostics.add("mapping_component_duplicate", "mappings", "Each mapped component must appear once");
    mappings.forEach((mapping, index) => {
      const node = resolve(mapping.nodeName, `mappings.${index}.nodeName`);
      const root = resolvedRoots.find((candidate) => candidate.face === mapping.face);
      if (root === undefined) diagnostics.add("mapping_face_root_missing", `mappings.${index}.face`, "Mapped component face has no declared root");
      else if (node !== null && !root.subtree.has(node)) diagnostics.add("mapping_outside_face_root", `mappings.${index}.nodeName`, "Mapped component is outside its declared face root");
    });
  }

  private measureDimensions(nodes: JsonObject[], meshes: JsonObject[], accessors: JsonObject[]): GlbDimensionsMm | null {
    const parents = new Map<number, number>();
    nodes.forEach((node, index) => safeArray(node.children).forEach((child) => {
      const childIndex = readIndex(child);
      if (childIndex !== null && !parents.has(childIndex)) parents.set(childIndex, index);
    }));
    const world = new Map<number, number[]>();
    const matrixFor = (index: number): number[] => {
      const cached = world.get(index);
      if (cached !== undefined) return cached;
      const local = composeNodeMatrix(nodes[index] ?? {});
      const parent = parents.get(index);
      const result = parent === undefined ? local : multiplyMatrices(matrixFor(parent), local);
      world.set(index, result);
      return result;
    };
    const minimum = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
    const maximum = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
    let found = false;
    nodes.forEach((node, nodeIndex) => {
      const meshIndex = readIndex(node.mesh);
      const mesh = meshIndex === null ? undefined : meshes[meshIndex];
      if (mesh === undefined) return;
      objectArray(mesh.primitives).forEach((primitive) => {
        const attributes = isObject(primitive.attributes) ? primitive.attributes : {};
        const positionIndex = readIndex(attributes.POSITION);
        const accessor = positionIndex === null ? undefined : accessors[positionIndex];
        if (accessor === undefined || !finiteArray(accessor.min, 3) || !finiteArray(accessor.max, 3)) return;
        const matrix = matrixFor(nodeIndex);
        for (const x of [accessor.min[0], accessor.max[0]]) for (const y of [accessor.min[1], accessor.max[1]]) for (const z of [accessor.min[2], accessor.max[2]]) {
          const point = transformPoint(matrix, [x, y, z]);
          for (let axis = 0; axis < 3; axis += 1) {
            minimum[axis] = Math.min(minimum[axis]!, point[axis]!);
            maximum[axis] = Math.max(maximum[axis]!, point[axis]!);
          }
          found = true;
        }
      });
    });
    if (!found) return null;
    return {
      x: (maximum[0]! - minimum[0]!) * 1_000,
      y: (maximum[1]! - minimum[1]!) * 1_000,
      z: (maximum[2]! - minimum[2]!) * 1_000,
    };
  }

  private checkDimensions(
    expectation: GlbDimensionExpectation | null,
    measured: GlbDimensionsMm | null,
    diagnostics: Diagnostics,
  ): void {
    const validateSet = (dimensions: GlbDimensionsMm, path: string): void => {
      for (const axis of ["x", "y", "z"] as const) {
        const value = dimensions[axis];
        if (value !== null && (!Number.isFinite(value) || value < 0 || value > this.options.limits.maxDimensionMm)) {
          diagnostics.add("dimension_invalid", `${path}.${axis}`, "Dimension must be finite, non-negative, and within the configured maximum");
        }
      }
    };
    if (measured !== null) validateSet(measured, "measuredDimensionsMm");
    if (expectation === null) return;
    validateSet(expectation.evidence, "dimensions.evidence");
    validateSet(expectation.manifest, "dimensions.manifest");
    if (!Number.isFinite(expectation.absoluteToleranceMm) || expectation.absoluteToleranceMm < 0
        || !Number.isFinite(expectation.relativeTolerance) || expectation.relativeTolerance < 0) {
      diagnostics.add("dimension_tolerance_invalid", "dimensions", "Dimension tolerances must be finite and non-negative");
      return;
    }
    const compare = (expected: GlbDimensionsMm, actual: GlbDimensionsMm, path: string): void => {
      for (const axis of ["x", "y", "z"] as const) {
        const left = expected[axis];
        const right = actual[axis];
        if (left === null || right === null || !Number.isFinite(left) || !Number.isFinite(right)) continue;
        const tolerance = Math.max(expectation.absoluteToleranceMm, Math.abs(left) * expectation.relativeTolerance);
        if (Math.abs(left - right) > tolerance) diagnostics.add("dimension_mismatch", `${path}.${axis}`, "GLB or manifest dimension exceeds the evidence tolerance");
      }
    };
    compare(expectation.evidence, expectation.manifest, "dimensions.evidence_manifest");
    if (measured !== null) {
      compare(expectation.evidence, measured, "dimensions.evidence_measured");
      compare(expectation.manifest, measured, "dimensions.manifest_measured");
    }
  }

  private metadata(
    request: GlbValidationRequest,
    artifactSha256: string | null,
    byteSize: number | null,
    counts: MutableCounts,
    extensionsUsed: readonly string[],
    measuredDimensionsMm: GlbDimensionsMm | null,
    diagnosticsTruncated: boolean,
  ): GlbValidationMetadata {
    return {
      validatorId: this.options.id,
      validatorVersion: this.options.version,
      validationId: request.validationId,
      validatedAt: this.now().toISOString(),
      artifactId: request.artifactId,
      artifactSha256,
      byteSize,
      roots: {
        faces: Object.fromEntries(
          Object.entries(request.roots.faces).sort(([left], [right]) => left.localeCompare(right)),
        ),
        accessories: [...request.roots.accessories]
          .map((root) => ({ entityId: root.entityId, nodeName: root.nodeName }))
          .sort((left, right) => left.entityId.localeCompare(right.entityId)),
      },
      mappings: [...request.mappings]
        .map((mapping) => ({
          componentId: mapping.componentId,
          nodeName: mapping.nodeName,
          face: mapping.face,
        }))
        .sort((left, right) => left.componentId.localeCompare(right.componentId)
          || left.face.localeCompare(right.face)
          || left.nodeName.localeCompare(right.nodeName)),
      counts: { ...counts },
      extensionsUsed: [...extensionsUsed].sort(),
      measuredDimensionsMm,
      mappingCount: request.mappings.length,
      diagnosticsTruncated,
    };
  }

  private provenance(
    request: GlbValidationRequest,
    artifactSha256: string | null,
    result: "validated" | "rejected",
  ): GlbValidationProvenance {
    return {
      ...request.provenance,
      evidenceIds: [...new Set(request.provenance.evidenceIds)],
      validatorId: this.options.id,
      validatorVersion: this.options.version,
      validationId: request.validationId,
      artifactId: request.artifactId,
      artifactSha256,
      result,
    };
  }
}
