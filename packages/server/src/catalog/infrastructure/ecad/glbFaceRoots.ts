/**
 * Structural wrapper for GLBs produced by the vendored ITC scripts. It never touches vertex, material or image data:
 * only the JSON chunk changes (two face-root nodes are added and the scene root list is reordered). The binary chunk
 * is carried over byte for byte.
 */

const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;

export const ECAD_FACE_ROOT_NAMES = { front: "ecad:face:front", rear: "ecad:face:rear" } as const;

interface GltfNode { name?: string; children?: number[]; extras?: Record<string, unknown>; [key: string]: unknown }
export interface GltfJson {
  nodes?: GltfNode[];
  scene?: number;
  scenes?: Array<{ nodes?: number[]; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface ParsedGlb {
  readonly json: GltfJson;
  readonly bin: Uint8Array | null;
}

export function parseGlb(bytes: Uint8Array): ParsedGlb {
  if (bytes.byteLength < 20) throw new Error("GLB is too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== bytes.byteLength) {
    throw new Error("GLB header is invalid");
  }
  let offset = 12;
  let json: GltfJson | null = null;
  let bin: Uint8Array | null = null;
  while (offset + 8 <= bytes.byteLength) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > bytes.byteLength) throw new Error("GLB chunk is out of bounds");
    if (type === JSON_CHUNK && json === null) json = JSON.parse(new TextDecoder().decode(bytes.subarray(start, start + length)).trim()) as GltfJson;
    else if (type === BIN_CHUNK && bin === null) bin = bytes.subarray(start, start + length);
    offset = start + length;
  }
  if (json === null) throw new Error("GLB has no JSON chunk");
  return { json, bin };
}

export function serializeGlb(parsed: ParsedGlb): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(parsed.json));
  const jsonLength = text.byteLength + ((4 - (text.byteLength % 4)) % 4);
  const binLength = parsed.bin === null ? 0 : parsed.bin.byteLength;
  const total = 12 + 8 + jsonLength + (parsed.bin === null ? 0 : 8 + binLength);
  const output = new Uint8Array(total);
  const view = new DataView(output.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, JSON_CHUNK, true);
  output.set(text, 20);
  output.fill(0x20, 20 + text.byteLength, 20 + jsonLength);
  if (parsed.bin !== null) {
    const at = 20 + jsonLength;
    view.setUint32(at, binLength, true);
    view.setUint32(at + 4, BIN_CHUNK, true);
    output.set(parsed.bin, at + 8);
  }
  return output;
}

export function glbNodeNameList(bytes: Uint8Array): Array<string | null> {
  return (parseGlb(bytes).json.nodes ?? []).map((node) => (typeof node.name === "string" ? node.name : null));
}

export interface ComponentNode {
  readonly designator: string;
  /** Unique GLB node name that carries the component. */
  readonly nodeName: string;
  readonly face: "front" | "rear";
}

export interface FaceRootResult {
  readonly glb: Uint8Array;
  readonly components: ComponentNode[];
  readonly skipped: Array<{ readonly designator: string | null; readonly reason: string }>;
}

/**
 * Groups the scene roots that the ITC scripts tag with `extras.designator` under one root node per board face.
 * Substrate, terminals and anything untagged stay outside both roots. A component is mapped only when exactly one
 * scene root carries its designator, that root has a name no other node shares, and its face is known.
 */
export function addFaceRoots(bytes: Uint8Array, faceOf: (designator: string) => "front" | "rear" | null): FaceRootResult {
  const parsed = parseGlb(bytes);
  const json = parsed.json;
  const nodes = json.nodes ?? [];
  const sceneIndex = typeof json.scene === "number" ? json.scene : 0;
  const scene = json.scenes?.[sceneIndex];
  if (scene === undefined || !Array.isArray(scene.nodes) || scene.nodes.length === 0) throw new Error("GLB scene has no roots");
  if (nodes.some((node) => node.name === ECAD_FACE_ROOT_NAMES.front || node.name === ECAD_FACE_ROOT_NAMES.rear)) throw new Error("GLB already declares face roots");

  const nameCount = new Map<string, number>();
  for (const node of nodes) if (typeof node.name === "string") nameCount.set(node.name, (nameCount.get(node.name) ?? 0) + 1);

  const byDesignator = new Map<string, number[]>();
  const base: number[] = [];
  for (const root of scene.nodes) {
    const designator = nodes[root]?.extras?.designator;
    if (typeof designator === "string" && designator.length > 0) byDesignator.set(designator, [...(byDesignator.get(designator) ?? []), root]);
    else base.push(root);
  }

  const skipped: Array<{ designator: string | null; reason: string }> = [];
  const grouped: Record<"front" | "rear", number[]> = { front: [], rear: [] };
  const components: ComponentNode[] = [];
  for (const [designator, roots] of byDesignator) {
    const keepOutside = (reason: string): void => { skipped.push({ designator, reason }); base.push(...roots); };
    if (roots.length !== 1) { keepOutside("designator_carried_by_several_scene_roots"); continue; }
    const root = roots[0]!;
    const name = nodes[root]?.name;
    if (typeof name !== "string" || nameCount.get(name) !== 1) { keepOutside("node_name_missing_or_shared"); continue; }
    const face = faceOf(designator);
    if (face === null) { keepOutside("component_face_unknown"); continue; }
    grouped[face].push(root);
    components.push({ designator, nodeName: name, face });
  }

  const created: number[] = [];
  for (const face of ["front", "rear"] as const) {
    // glTF requires `children` to be non-empty when present.
    nodes.push(grouped[face].length > 0 ? { name: ECAD_FACE_ROOT_NAMES[face], children: grouped[face] } : { name: ECAD_FACE_ROOT_NAMES[face] });
    created.push(nodes.length - 1);
  }
  json.nodes = nodes;
  scene.nodes = [...base, ...created];
  return { glb: serializeGlb(parsed), components, skipped };
}
