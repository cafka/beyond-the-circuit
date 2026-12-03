import {
  GEOMETRY_SCHEMA_VERSION,
  GeometryRecordSchema,
  type BoardFace,
  type CadStatus,
  type GeometryEntityKind,
  type GeometryPart,
  type GeometryRecord,
  type TechnicalAttribute,
  type TechnicalAttributePath,
} from "@btc/shared";
import type { EvidenceResolutionResult } from "./evidenceResolution";

export const PARTIAL_GEOMETRY_RULE_VERSION = "partial-geometry/1.0" as const;

const DIMENSION_PATHS = [
  "dimensions.width",
  "dimensions.height",
  "dimensions.length",
  "dimensions.thickness",
] as const satisfies readonly TechnicalAttributePath[];
const POSITION_PATHS = ["position.x", "position.y"] as const satisfies readonly TechnicalAttributePath[];

type DimensionPath = (typeof DIMENSION_PATHS)[number];
type PositionPath = (typeof POSITION_PATHS)[number];
type FallbackEntityKind = Exclude<GeometryEntityKind, "label">;
type FallbackRepresentation = "flat" | "outline";

export interface PartialGeometryEntityInput {
  readonly entityId: string;
  readonly entityKind: FallbackEntityKind;
  readonly face: BoardFace | null;
  readonly label?: string;
  readonly regionId?: string;
  readonly representation?: FallbackRepresentation;
  readonly support?: "candidate" | "unsupported";
  readonly dimensionPaths?: Readonly<{
    x: DimensionPath;
    y: DimensionPath;
    z?: DimensionPath;
  }>;
  readonly positionPaths?: Readonly<{
    x: PositionPath;
    y: PositionPath;
  }>;
}

export interface PartialGeometryBuildRequest {
  readonly geometryRecordId: string;
  readonly analysisVersionId: string;
  readonly version: number;
  readonly cadStatus: Exclude<CadStatus, "usable">;
  readonly entities: readonly PartialGeometryEntityInput[];
  /** Direct output from EvidenceResolver or EvidenceResolutionService. */
  readonly evidence: Pick<
    EvidenceResolutionResult,
    "activeAttributes" | "geometryEligibleAttributes"
  >;
  readonly componentManifest?: Readonly<{
    id: string;
    componentIds: readonly string[];
  }>;
}

export interface PartialGeometryManifestEntry {
  readonly geometry_part_id: string;
  readonly entity_id: string;
  readonly entity_kind: FallbackEntityKind;
  readonly face: BoardFace | null;
  readonly representation: FallbackRepresentation;
  readonly node_name: string;
  readonly root_node_name: string;
  readonly evidence_ids: readonly string[];
  readonly selectable: boolean;
}

/** Durable hand-off used by component mapping and GLB validation. */
export interface PartialGeometryManifest {
  readonly schema_version: typeof GEOMETRY_SCHEMA_VERSION;
  readonly geometry_record_id: string;
  readonly rule_version: typeof PARTIAL_GEOMETRY_RULE_VERSION;
  readonly face_roots: Readonly<Record<BoardFace, string | null>>;
  readonly accessory_roots: readonly Readonly<{
    accessory_entity_id: string;
    root_node_name: string;
  }>[];
  readonly entries: readonly PartialGeometryManifestEntry[];
}

export interface PartialGlbCandidate {
  readonly media_type: "model/gltf-binary";
  readonly bytes: Uint8Array;
  readonly manifest: PartialGeometryManifest;
}

export interface PartialGeometryBuildResult {
  readonly geometryRecord: GeometryRecord;
  readonly manifest: PartialGeometryManifest;
  readonly glbCandidate: PartialGlbCandidate | null;
}

export class PartialGeometryBuildError extends Error {
  constructor(
    readonly code: "invalid_input" | "duplicate_attribute",
    message: string,
  ) {
    super(message);
    this.name = "PartialGeometryBuildError";
  }
}

const DEFAULT_DIMENSIONS = {
  x: "dimensions.width",
  y: "dimensions.length",
  z: "dimensions.height",
} as const satisfies NonNullable<PartialGeometryEntityInput["dimensionPaths"]>;
const DEFAULT_POSITION = {
  x: "position.x",
  y: "position.y",
} as const satisfies NonNullable<PartialGeometryEntityInput["positionPaths"]>;
const ELIGIBLE_STATES = new Set<TechnicalAttribute["state"]>([
  "officially_verified",
  "nonofficially_supported",
  "inferred",
]);

function cleanId(value: string, field: string): string {
  const cleaned = value.trim();
  if (cleaned.length === 0) {
    throw new PartialGeometryBuildError("invalid_input", `${field} must not be empty`);
  }
  return cleaned;
}

function key(entityId: string, path: TechnicalAttributePath): string {
  return `${entityId}\u0000${path}`;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function partId(entity: PartialGeometryEntityInput): string {
  return `partial:${entity.face ?? "accessory"}:${entity.entityId}`;
}

function nodeName(entity: PartialGeometryEntityInput): string {
  return `partial-node:${entity.face ?? "accessory"}:${entity.entityKind}:${entity.entityId}`;
}

function faceRoot(face: BoardFace): string {
  return `partial-root:${face}`;
}

function accessoryRoot(entityId: string): string {
  return `partial-root:accessory:${entityId}`;
}

function attributeMap(
  attributes: readonly TechnicalAttribute[],
): ReadonlyMap<string, TechnicalAttribute> {
  const result = new Map<string, TechnicalAttribute>();
  for (const attribute of attributes) {
    if (!ELIGIBLE_STATES.has(attribute.state) || attribute.value === null) continue;
    const attributeKey = key(attribute.entity_id, attribute.path);
    if (result.has(attributeKey)) {
      throw new PartialGeometryBuildError(
        "duplicate_attribute",
        `More than one eligible attribute exists for ${attribute.entity_id}/${attribute.path}`,
      );
    }
    result.set(attributeKey, attribute);
  }
  return result;
}

function numericAttribute(
  attributes: ReadonlyMap<string, TechnicalAttribute>,
  entityId: string,
  path: TechnicalAttributePath,
  dimension: boolean,
): TechnicalAttribute | null {
  const attribute = attributes.get(key(entityId, path));
  if (attribute === undefined || typeof attribute.value !== "number" || attribute.unit !== "mm") {
    return null;
  }
  if (!Number.isFinite(attribute.value) || (dimension && attribute.value <= 0)) return null;
  return attribute;
}

function identityWithPosition(x: number, y: number): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1];
}

function compareEntities(left: PartialGeometryEntityInput, right: PartialGeometryEntityInput): number {
  const faceOrder = (face: BoardFace | null): number => face === "front" ? 0 : face === "rear" ? 1 : 2;
  return faceOrder(left.face) - faceOrder(right.face)
    || left.entityKind.localeCompare(right.entityKind)
    || left.entityId.localeCompare(right.entityId);
}

interface PlannedPart {
  readonly input: PartialGeometryEntityInput;
  readonly part: GeometryPart;
  readonly regionId: string;
  readonly exclusionReason: "contradicted" | "unsupported" | "unknown" | null;
  readonly exclusionEvidenceIds: readonly string[];
  readonly exclusionDetail: string | null;
}

function planEntity(
  input: PartialGeometryEntityInput,
  eligible: ReadonlyMap<string, TechnicalAttribute>,
  active: ReadonlyMap<string, TechnicalAttribute>,
): PlannedPart {
  const dimensions = input.dimensionPaths ?? DEFAULT_DIMENSIONS;
  const requiredPaths: TechnicalAttributePath[] = [dimensions.x, dimensions.y];
  const requiresPosition = input.entityKind === "component" || input.entityKind === "connector";
  const position = input.positionPaths ?? DEFAULT_POSITION;
  if (requiresPosition) requiredPaths.push(position.x, position.y);

  const contradictions = requiredPaths
    .map((path) => active.get(key(input.entityId, path)))
    .filter((attribute): attribute is TechnicalAttribute => attribute?.state === "contradicted");
  const contradictedEvidence = sortedUnique(contradictions.flatMap((attribute) => attribute.evidence_ids));
  const x = numericAttribute(eligible, input.entityId, dimensions.x, true);
  const y = numericAttribute(eligible, input.entityId, dimensions.y, true);
  const positionX = requiresPosition
    ? numericAttribute(eligible, input.entityId, position.x, false)
    : null;
  const positionY = requiresPosition
    ? numericAttribute(eligible, input.entityId, position.y, false)
    : null;
  const unsupported = input.support === "unsupported";
  const available = !unsupported
    && contradictions.length === 0
    && x !== null
    && y !== null
    && (!requiresPosition || (positionX !== null && positionY !== null));
  const id = partId(input);
  const zPath = dimensions.z ?? DEFAULT_DIMENSIONS.z;
  const z = numericAttribute(eligible, input.entityId, zPath, true);

  if (!available) {
    const reason = contradictions.length > 0
      ? "contradicted" as const
      : unsupported
        ? "unsupported" as const
        : "unknown" as const;
    const detail = reason === "contradicted"
      ? "A required geometry attribute is contradicted."
      : reason === "unsupported"
        ? "The region is explicitly unsupported by available evidence."
        : "Required documented dimensions or position are unavailable.";
    return {
      input,
      regionId: input.regionId ?? input.entityId,
      exclusionReason: reason,
      exclusionEvidenceIds: contradictedEvidence,
      exclusionDetail: detail,
      part: {
        schema_version: GEOMETRY_SCHEMA_VERSION,
        id,
        entity_id: input.entityId,
        entity_kind: input.entityKind,
        face: input.face,
        representation: "unavailable",
        node_name: null,
        dimensions_mm: { x: null, y: null, z: null },
        transform: null,
        evidence_ids: contradictedEvidence,
        unknown_fields: ["dimensions_mm.x", "dimensions_mm.y", "dimensions_mm.z"],
      },
    };
  }

  const evidenceIds = sortedUnique([
    ...x.evidence_ids,
    ...y.evidence_ids,
    ...(positionX?.evidence_ids ?? []),
    ...(positionY?.evidence_ids ?? []),
  ]);
  return {
    input,
    regionId: input.regionId ?? input.entityId,
    exclusionReason: null,
    exclusionEvidenceIds: [],
    exclusionDetail: null,
    part: {
      schema_version: GEOMETRY_SCHEMA_VERSION,
      id,
      entity_id: input.entityId,
      entity_kind: input.entityKind,
      face: input.face,
      representation: input.representation
        ?? (input.entityKind === "board" || input.entityKind === "accessory" ? "outline" : "flat"),
      node_name: nodeName(input),
      dimensions_mm: { x: x.value as number, y: y.value as number, z: null },
      transform: requiresPosition
        ? identityWithPosition(positionX!.value as number, positionY!.value as number)
        : null,
      evidence_ids: evidenceIds,
      unknown_fields: z === null ? ["dimensions_mm.z"] : [],
    },
  };
}

function coverageState(supported: number, unknown: number): "complete" | "partial" | "unavailable" {
  if (supported === 0) return "unavailable";
  return unknown === 0 ? "complete" : "partial";
}

function encodeUtf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function pad4(length: number): number {
  return (4 - (length % 4)) % 4;
}

function buildGlb(parts: readonly GeometryPart[], manifest: PartialGeometryManifest): Uint8Array {
  const rendered = parts.filter((part) => part.node_name !== null);
  const binaryChunks: Uint8Array[] = [];
  const bufferViews: Array<Record<string, number>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const meshes: Array<Record<string, unknown>> = [];
  let binaryLength = 0;

  const append = (bytes: Uint8Array, target: number): number => {
    const leading = pad4(binaryLength);
    if (leading > 0) {
      binaryChunks.push(new Uint8Array(leading));
      binaryLength += leading;
    }
    const index = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: binaryLength, byteLength: bytes.byteLength, target });
    binaryChunks.push(bytes);
    binaryLength += bytes.byteLength;
    return index;
  };

  for (const part of rendered) {
    const width = part.dimensions_mm.x!;
    const length = part.dimensions_mm.y!;
    const coordinates = [
      -width / 2, -length / 2, 0,
      width / 2, -length / 2, 0,
      width / 2, length / 2, 0,
      -width / 2, length / 2, 0,
    ];
    const vertexBytes = new Uint8Array(coordinates.length * 4);
    const vertexView = new DataView(vertexBytes.buffer);
    coordinates.forEach((value, index) => vertexView.setFloat32(index * 4, value, true));
    const positionBufferView = append(vertexBytes, 34962);
    const positionAccessor = accessors.length;
    accessors.push({
      bufferView: positionBufferView,
      componentType: 5126,
      count: 4,
      type: "VEC3",
      min: [-width / 2, -length / 2, 0],
      max: [width / 2, length / 2, 0],
    });

    const indices = part.representation === "flat"
      ? [0, 1, 2, 0, 2, 3]
      : [0, 1, 2, 3];
    const indexBytes = new Uint8Array(indices.length * 2);
    const indexView = new DataView(indexBytes.buffer);
    indices.forEach((value, index) => indexView.setUint16(index * 2, value, true));
    const indexBufferView = append(indexBytes, 34963);
    const indexAccessor = accessors.length;
    accessors.push({
      bufferView: indexBufferView,
      componentType: 5123,
      count: indices.length,
      type: "SCALAR",
      min: [0],
      max: [3],
    });
    meshes.push({
      name: `${part.node_name}:mesh`,
      primitives: [{
        attributes: { POSITION: positionAccessor },
        indices: indexAccessor,
        mode: part.representation === "flat" ? 4 : 2,
      }],
    });
  }

  const roots = [
    ...(["front", "rear"] as const)
      .filter((face) => manifest.face_roots[face] !== null)
      .map((face) => manifest.face_roots[face]!),
    ...manifest.accessory_roots.map((root) => root.root_node_name),
  ];
  const rootIndex = new Map(roots.map((name, index) => [name, index]));
  const partNodeOffset = roots.length;
  const entryByPart = new Map(manifest.entries.map((entry) => [entry.geometry_part_id, entry]));
  const nodes: Array<Record<string, unknown>> = roots.map((name) => ({ name, children: [] as number[] }));
  rendered.forEach((part, index) => {
    const entry = entryByPart.get(part.id)!;
    const node: Record<string, unknown> = { name: part.node_name, mesh: index };
    if (part.transform !== null) node.matrix = part.transform;
    nodes.push(node);
    const parent = nodes[rootIndex.get(entry.root_node_name)!]!;
    (parent.children as number[]).push(partNodeOffset + index);
  });

  const binary = new Uint8Array(binaryLength + pad4(binaryLength));
  let binaryOffset = 0;
  for (const chunk of binaryChunks) {
    binary.set(chunk, binaryOffset);
    binaryOffset += chunk.byteLength;
  }
  const jsonObject = {
    asset: { version: "2.0", generator: PARTIAL_GEOMETRY_RULE_VERSION },
    scene: 0,
    scenes: [{ nodes: roots.map((_, index) => index) }],
    nodes,
    meshes,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binary.byteLength }],
  };
  const jsonRaw = encodeUtf8(JSON.stringify(jsonObject));
  const json = new Uint8Array(jsonRaw.byteLength + pad4(jsonRaw.byteLength));
  json.fill(0x20);
  json.set(jsonRaw);

  const totalLength = 12 + 8 + json.byteLength + 8 + binary.byteLength;
  const glb = new Uint8Array(totalLength);
  const header = new DataView(glb.buffer);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, totalLength, true);
  header.setUint32(12, json.byteLength, true);
  header.setUint32(16, 0x4e4f534a, true);
  glb.set(json, 20);
  const binaryHeaderOffset = 20 + json.byteLength;
  header.setUint32(binaryHeaderOffset, binary.byteLength, true);
  header.setUint32(binaryHeaderOffset + 4, 0x004e4942, true);
  glb.set(binary, binaryHeaderOffset + 8);
  return glb;
}

/**
 * Pure, board-neutral fallback builder. It never consults network resources or a
 * converter and emits no geometry measurement that is absent from eligible evidence.
 */
export class PartialGeometryBuilder {
  build(request: PartialGeometryBuildRequest): PartialGeometryBuildResult {
    const geometryRecordId = cleanId(request.geometryRecordId, "geometryRecordId");
    const analysisVersionId = cleanId(request.analysisVersionId, "analysisVersionId");
    if (!Number.isSafeInteger(request.version) || request.version <= 0) {
      throw new PartialGeometryBuildError("invalid_input", "version must be a positive integer");
    }
    if (request.cadStatus === "usable") {
      throw new PartialGeometryBuildError("invalid_input", "Fallback geometry cannot replace usable CAD");
    }

    const eligible = attributeMap(request.evidence.geometryEligibleAttributes);
    const active = new Map(
      request.evidence.activeAttributes.map((attribute) => [key(attribute.entity_id, attribute.path), attribute]),
    );
    const entityKeys = new Set<string>();
    const entities = request.entities.map((entity) => {
      const entityId = cleanId(entity.entityId, "entityId");
      if ((entity.entityKind === "accessory") !== (entity.face === null)) {
        throw new PartialGeometryBuildError(
          "invalid_input",
          "Only accessories may omit a board face, and accessories must omit it",
        );
      }
      const entityKey = `${entity.face ?? "accessory"}\u0000${entity.entityKind}\u0000${entityId}`;
      if (entityKeys.has(entityKey)) {
        throw new PartialGeometryBuildError("invalid_input", `Duplicate geometry entity ${entityKey}`);
      }
      entityKeys.add(entityKey);
      return { ...entity, entityId };
    }).sort(compareEntities);

    const planned = entities.map((entity) => planEntity(entity, eligible, active));
    const parts = planned.map((item) => item.part);
    const availableParts = planned.filter((item) => item.part.representation !== "unavailable");
    const facePlans = (face: BoardFace) => planned.filter((item) => item.input.face === face);
    const faceGeometry = (face: BoardFace) => {
      const candidates = facePlans(face);
      const available = candidates.filter((item) => item.part.representation !== "unavailable");
      const unavailable = candidates.filter((item) => item.part.representation === "unavailable");
      const state = coverageState(available.length, unavailable.length);
      return {
        face,
        coverage_state: state,
        root_node_name: state === "unavailable" ? null : faceRoot(face),
        part_ids: available.map((item) => item.part.id),
        evidence_ids: sortedUnique(available.flatMap((item) => item.part.evidence_ids)),
        unsupported_region_ids: unavailable.map((item) => item.regionId).sort(),
      };
    };
    const front = faceGeometry("front");
    const rear = faceGeometry("rear");
    const accessoryPlans = planned.filter((item) => item.input.entityKind === "accessory");
    const accessories = accessoryPlans.map((item) => ({
      schema_version: GEOMETRY_SCHEMA_VERSION,
      entity_id: item.input.entityId,
      entity_kind: "accessory" as const,
      label: cleanId(item.input.label ?? item.input.entityId, "accessory label"),
      root_node_name: item.part.representation === "unavailable"
        ? null
        : accessoryRoot(item.input.entityId),
      part_ids: item.part.representation === "unavailable" ? [] : [item.part.id],
      evidence_ids: item.part.evidence_ids,
    }));
    const entries: PartialGeometryManifestEntry[] = availableParts.map((item) => ({
      geometry_part_id: item.part.id,
      entity_id: item.input.entityId,
      entity_kind: item.input.entityKind,
      face: item.input.face,
      representation: item.part.representation as FallbackRepresentation,
      node_name: item.part.node_name!,
      root_node_name: item.input.entityKind === "accessory"
        ? accessoryRoot(item.input.entityId)
        : faceRoot(item.input.face!),
      evidence_ids: item.part.evidence_ids,
      selectable: item.input.entityKind === "component",
    }));
    const manifest: PartialGeometryManifest = {
      schema_version: GEOMETRY_SCHEMA_VERSION,
      geometry_record_id: geometryRecordId,
      rule_version: PARTIAL_GEOMETRY_RULE_VERSION,
      face_roots: {
        front: front.root_node_name,
        rear: rear.root_node_name,
      },
      accessory_roots: accessories
        .filter((accessory) => accessory.root_node_name !== null)
        .map((accessory) => ({
          accessory_entity_id: accessory.entity_id,
          root_node_name: accessory.root_node_name!,
        })),
      entries,
    };

    const componentIds = request.componentManifest?.componentIds
      ?? sortedUnique(entities
        .filter((entity) => entity.entityKind === "component")
        .map((entity) => entity.entityId));
    const supportedComponents = sortedUnique(entries
      .filter((entry) => entry.entity_kind === "component")
      .map((entry) => entry.entity_id));
    const contradictedComponents = new Set(planned
      .filter((item) => item.input.entityKind === "component" && item.exclusionReason === "contradicted")
      .map((item) => item.input.entityId));
    const unknownComponents = componentIds.filter((id) => (
      !supportedComponents.includes(id) && !contradictedComponents.has(id)
    ));
    const omittedComponents = componentIds.filter((id) => contradictedComponents.has(id));
    const exclusions = planned
      .filter((item) => item.exclusionReason !== null)
      .map((item) => ({
        entity_id: item.input.entityId,
        geometry_part_id: item.part.id,
        reason: item.exclusionReason!,
        evidence_ids: [...item.exclusionEvidenceIds],
        detail: item.exclusionDetail!,
      }));
    const overallCoverage = availableParts.length === 0
      ? "unavailable" as const
      : front.coverage_state === "complete"
        && rear.coverage_state === "complete"
        && exclusions.length === 0
        ? "complete" as const
        : "partial" as const;

    const geometryRecord = GeometryRecordSchema.parse({
      schema_version: GEOMETRY_SCHEMA_VERSION,
      id: geometryRecordId,
      analysis_version_id: analysisVersionId,
      version: request.version,
      cad_status: request.cadStatus,
      source_kind: availableParts.length === 0 ? "none" : "evidence_fallback",
      coverage_state: overallCoverage,
      active_glb_artifact: null,
      faces: { front, rear },
      accessories,
      parts,
      coverage: {
        schema_version: GEOMETRY_SCHEMA_VERSION,
        faces: {
          front: {
            face: "front",
            state: front.coverage_state,
            supported_region_ids: facePlans("front")
              .filter((item) => item.part.representation !== "unavailable")
              .map((item) => item.regionId)
              .sort(),
            unknown_region_ids: [...front.unsupported_region_ids],
            evidence_ids: [...front.evidence_ids],
          },
          rear: {
            face: "rear",
            state: rear.coverage_state,
            supported_region_ids: facePlans("rear")
              .filter((item) => item.part.representation !== "unavailable")
              .map((item) => item.regionId)
              .sort(),
            unknown_region_ids: [...rear.unsupported_region_ids],
            evidence_ids: [...rear.evidence_ids],
          },
        },
        components: {
          manifest_id: request.componentManifest?.id ?? null,
          manifest_component_count: request.componentManifest === undefined ? null : componentIds.length,
          supported_component_ids: supportedComponents,
          omitted_component_ids: omittedComponents,
          unknown_component_ids: unknownComponents,
        },
      },
      exclusions,
    });
    const glbCandidate = entries.length === 0
      ? null
      : {
          media_type: "model/gltf-binary" as const,
          bytes: buildGlb(geometryRecord.parts, manifest),
          manifest,
        };
    return { geometryRecord, manifest, glbCandidate };
  }
}
