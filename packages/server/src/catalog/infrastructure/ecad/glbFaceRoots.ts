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

type Mat4 = number[];

const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Column-major product a * b. */
function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row]! * b[column * 4 + k]!;
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

/** Local matrix of a glTF node: `matrix`, or T * R * S. */
function localMatrix(node: GltfNode): Mat4 {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return (node.matrix as number[]).map(Number);
  const [tx, ty, tz] = Array.isArray(node.translation) ? (node.translation as number[]) : [0, 0, 0];
  const [x, y, z, w] = Array.isArray(node.rotation) ? (node.rotation as number[]) : [0, 0, 0, 1];
  const [sx, sy, sz] = Array.isArray(node.scale) ? (node.scale as number[]) : [1, 1, 1];
  return [
    (1 - 2 * (y! * y! + z! * z!)) * sx!, (2 * (x! * y! + z! * w!)) * sx!, (2 * (x! * z! - y! * w!)) * sx!, 0,
    (2 * (x! * y! - z! * w!)) * sy!, (1 - 2 * (x! * x! + z! * z!)) * sy!, (2 * (y! * z! + x! * w!)) * sy!, 0,
    (2 * (x! * z! + y! * w!)) * sz!, (2 * (y! * z! - x! * w!)) * sz!, (1 - 2 * (x! * x! + y! * y!)) * sz!, 0,
    tx!, ty!, tz!, 1,
  ];
}

/**
 * Native KiCad GLB exports name each footprint node with its reference designator, nested under the board node.
 * This lifts every node whose name is a known, unique designator to a scene root, with its world transform as its
 * matrix (so nothing moves), and tags it with `extras.designator` so `addFaceRoots` can group it. Only the JSON
 * chunk changes; meshes, accessors and the binary chunk are untouched.
 */
export function hoistNamedComponents(bytes: Uint8Array, designators: ReadonlySet<string>): { glb: Uint8Array; hoisted: string[] } {
  const parsed = parseGlb(bytes);
  const json = parsed.json;
  const nodes = json.nodes ?? [];
  const scene = json.scenes?.[typeof json.scene === "number" ? json.scene : 0];
  if (scene === undefined || !Array.isArray(scene.nodes)) return { glb: bytes, hoisted: [] };
  const parent = new Map<number, number>();
  const visit = (index: number, seen: Set<number>): void => {
    if (seen.has(index)) return;
    seen.add(index);
    for (const child of nodes[index]?.children ?? []) { parent.set(child, index); visit(child, seen); }
  };
  const seen = new Set<number>();
  for (const root of scene.nodes) visit(root, seen);
  const byName = new Map<string, number[]>();
  nodes.forEach((node, index) => { if (typeof node.name === "string" && seen.has(index)) byName.set(node.name, [...(byName.get(node.name) ?? []), index]); });
  const world = (index: number): Mat4 => {
    const chain: number[] = [];
    for (let current: number | undefined = index; current !== undefined; current = parent.get(current)) chain.unshift(current);
    return chain.reduce((matrix, item) => multiply(matrix, localMatrix(nodes[item]!)), IDENTITY);
  };
  const hoisted: string[] = [];
  const targets: number[] = [];
  let tagged = false;
  for (const designator of designators) {
    const found = byName.get(designator) ?? [];
    if (found.length !== 1) continue;
    const index = found[0]!;
    if (nodes[index]!.extras?.designator !== undefined) continue;
    // A component that already is a scene root keeps its place and transform; it only gets its designator tag.
    if (!parent.has(index)) {
      nodes[index]!.extras = { ...(nodes[index]!.extras ?? {}), designator };
      hoisted.push(designator);
      tagged = true;
      continue;
    }
    let nested = false;
    for (let up = parent.get(index); up !== undefined; up = parent.get(up)) if (typeof nodes[up]?.name === "string" && designators.has(nodes[up]!.name!)) nested = true;
    if (!nested) targets.push(index);
  }
  for (const index of targets) {
    const matrix = world(index);
    const owner = parent.get(index)!;
    const siblings = (nodes[owner]!.children ?? []).filter((child) => child !== index);
    if (siblings.length > 0) nodes[owner]!.children = siblings; else delete nodes[owner]!.children;
    const node = nodes[index]!;
    delete node.translation; delete node.rotation; delete node.scale;
    node.matrix = matrix;
    node.extras = { ...(node.extras ?? {}), designator: node.name! };
    scene.nodes.push(index);
    hoisted.push(node.name!);
  }
  if (targets.length === 0 && !tagged) return { glb: bytes, hoisted };
  return { glb: serializeGlb(parsed), hoisted };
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
