import { useEffect, useRef, useState } from "react";
import {
  ViewerProjectionSchema,
  GLTF_SCENE_ROOT_SENTINEL,
  gltfNodeIndexReference,
  type BoardFace,
  type ComponentMeshMapping,
  type ViewerPresentation,
  type ViewerProjection,
} from "@btc/shared";
import {
  ACESFilmicToneMapping,
  AmbientLight,
  Box3,
  Box3Helper,
  Color,
  DirectionalLight,
  DoubleSide,
  Group,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  Scene,
  SRGBColorSpace,
  Sphere,
  Texture,
  Vector2,
  Vector3,
  WebGLRenderer,
  type Camera,
  type Material,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  applyManifestMaterials,
  applyPresentationFinishes,
  createStudioEnvironment,
  fitDepthRange,
  fitDistance,
  GLTF_NODE_INDEX_KEY,
  loadPresentationLayers,
  MATERIAL_POLICY,
  metalEnvironmentProfile,
  type PresentationLayersHandle,
} from "./appearance";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

const OPAQUE_ARTIFACT_ID = /^[A-Za-z0-9._~-]{1,200}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const FACES: readonly BoardFace[] = ["front", "rear"];

export type ThreeJSViewerState = "loading" | "validating" | "ready" | "unavailable" | "error";

export interface EvidenceBackedFallbackComponent {
  readonly componentId: string;
  readonly xMm: number;
  readonly yMm: number;
  readonly widthMm: number;
  readonly heightMm: number;
  readonly evidenceIds: readonly string[];
}

export interface EvidenceBackedFallbackFace {
  readonly widthMm: number;
  readonly heightMm: number;
  readonly evidenceIds: readonly string[];
  readonly components: readonly EvidenceBackedFallbackComponent[];
}

/** Fallback dimensions must already be evidence-filtered by the backend. */
export interface EvidenceBackedFallbackProjection {
  readonly faces: Partial<Record<BoardFace, EvidenceBackedFallbackFace>>;
}

export interface ViewerRenderer {
  readonly domElement: HTMLCanvasElement;
  readonly info?: { readonly render: { readonly calls: number; readonly triangles?: number } };
  outputColorSpace?: string;
  toneMapping?: number;
  toneMappingExposure?: number;
  setPixelRatio(value: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: Scene, camera: Camera): void;
  dispose(): void;
}

export interface ViewerControls {
  readonly target: { copy(value: { x: number; y: number; z: number }): unknown };
  enableDamping: boolean;
  minDistance: number;
  maxDistance: number;
  addEventListener?(type: "change", listener: () => void): void;
  removeEventListener?(type: "change", listener: () => void): void;
  update(): void;
  dispose(): void;
}

export interface ThreeJSViewerRuntime {
  createRenderer(): ViewerRenderer;
  createControls(camera: PerspectiveCamera, canvas: HTMLCanvasElement): ViewerControls;
  parseGlb(bytes: ArrayBuffer): Promise<Object3D>;
  requestFrame(callback: FrameRequestCallback): number;
  cancelFrame(id: number): void;
  observeSize(element: HTMLElement, resize: (width: number, height: number) => void): () => void;
  pixelRatio(): number;
}

export interface ThreeJSViewerProps {
  readonly projection: ViewerProjection;
  readonly face: BoardFace;
  readonly selectedComponentId: string | null;
  readonly onSelectComponent?: (componentId: string) => void;
  readonly fallbackGeometry?: EvidenceBackedFallbackProjection | null;
  readonly locale?: "es" | "en";
  /** Deterministic test seam. Production always uses same-origin browser fetch. */
  readonly fetcher?: typeof fetch;
  /** Deterministic WebGL/loader test seam. */
  readonly runtime?: ThreeJSViewerRuntime;
  readonly crypto?: Crypto;
  readonly className?: string;
  /** Shows render metrics and error codes. Off by default; enabled by `?debug=1`. */
  readonly debug?: boolean;
}

export class ViewerValidationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ViewerValidationError";
  }
}

export function artifactEndpointFor(artifactId: string): string {
  if (!OPAQUE_ARTIFACT_ID.test(artifactId)) {
    throw new ViewerValidationError("invalid_artifact_id", "Artifact identifier is not allowed");
  }
  return `/api/artifacts/${encodeURIComponent(artifactId)}`;
}

export async function sha256Hex(bytes: BufferSource, cryptoImpl: Crypto = globalThis.crypto): Promise<string> {
  if (cryptoImpl?.subtle === undefined) {
    throw new ViewerValidationError("checksum_unavailable", "SHA-256 validation is unavailable");
  }
  const digest = await cryptoImpl.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function fetchControlledArtifact(
  artifactId: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await fetcher(artifactEndpointFor(artifactId), {
    method: "GET",
    headers: { accept: "model/gltf-binary" },
    credentials: "same-origin",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal,
  });
  if (!response.ok) {
    throw new ViewerValidationError("artifact_unavailable", `Artifact endpoint returned ${response.status}`);
  }
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "model/gltf-binary") {
    throw new ViewerValidationError("invalid_artifact_media", "Artifact response is not a GLB");
  }
  return response.arrayBuffer();
}

export interface ViewerLoadMetrics {
  readonly nodes: number;
  readonly meshes: number;
  readonly primitives: number;
  readonly triangles: number;
  readonly rendererDrawCalls: number | null;
  readonly rendererTriangles: number | null;
  readonly firstFrameLoadMs: number;
}

export function parseGlbLoadMetrics(bytes: ArrayBuffer): Omit<ViewerLoadMetrics, "rendererDrawCalls" | "rendererTriangles" | "firstFrameLoadMs"> {
  if (bytes.byteLength < 20) throw new ViewerValidationError("glb_header_invalid", "GLB header is truncated");
  const view = new DataView(bytes);
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2
      || view.getUint32(8, true) !== bytes.byteLength || view.getUint32(16, true) !== 0x4e4f534a
      || 20 + jsonLength > bytes.byteLength) {
    throw new ViewerValidationError("glb_header_invalid", "GLB container metadata is invalid");
  }
  const text = new TextDecoder().decode(new Uint8Array(bytes, 20, jsonLength)).replace(/[\u0000\u0020]+$/u, "");
  const json = JSON.parse(text) as Record<string, unknown>;
  const objects = (value: unknown): readonly Record<string, unknown>[] => Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item))
    : [];
  const accessors = objects(json.accessors);
  const meshes = objects(json.meshes);
  let primitives = 0;
  let triangles = 0;
  for (const mesh of meshes) {
    for (const primitive of objects(mesh.primitives)) {
      primitives += 1;
      const attributes = primitive.attributes;
      const position = attributes !== null && typeof attributes === "object" && !Array.isArray(attributes)
        ? (attributes as Record<string, unknown>).POSITION : undefined;
      const accessorIndex = Number.isSafeInteger(primitive.indices) ? Number(primitive.indices)
        : Number.isSafeInteger(position) ? Number(position) : -1;
      const count = accessorIndex >= 0 ? accessors[accessorIndex]?.count : undefined;
      const elements = Number.isSafeInteger(count) && Number(count) >= 0 ? Number(count) : 0;
      const mode = Number.isSafeInteger(primitive.mode) ? Number(primitive.mode) : 4;
      if (mode === 4) triangles += Math.floor(elements / 3);
      else if (mode === 5 || mode === 6) triangles += Math.max(0, elements - 2);
    }
  }
  return { nodes: objects(json.nodes).length, meshes: meshes.length, primitives, triangles };
}


export interface ResolvedProjectionNodes {
  readonly faceRoots: Partial<Record<BoardFace, Object3D>>;
  readonly componentNodes: Map<string, Partial<Record<BoardFace, Object3D>>>;
  readonly selectableNodesByFace: Record<BoardFace, Object3D[]>;
  readonly componentBySelectableNode: Map<Object3D, string>;
}

function isWithinRoot(node: Object3D, root: Object3D): boolean {
  let current: Object3D | null = node;
  while (current !== null) {
    if (current === root) return true;
    current = current.parent;
  }
  return false;
}

function uniqueNamedNode(index: Map<string, Object3D[]>, name: string, kind: string): Object3D {
  const nodes = index.get(name) ?? [];
  if (nodes.length !== 1) {
    throw new ViewerValidationError(
      nodes.length === 0 ? "missing_mapping_node" : "duplicate_mapping_node",
      `${kind} ${name} resolved to ${nodes.length} nodes`,
    );
  }
  return nodes[0]!;
}

function addComponentNode(
  resolved: ResolvedProjectionNodes,
  mapping: ComponentMeshMapping,
  node: Object3D,
): void {
  const componentFaces = resolved.componentNodes.get(mapping.component_id) ?? {};
  if (componentFaces[mapping.face] !== undefined) {
    throw new ViewerValidationError(
      "duplicate_component_mapping",
      `Component ${mapping.component_id} has duplicate ${mapping.face} mappings`,
    );
  }
  componentFaces[mapping.face] = node;
  resolved.componentNodes.set(mapping.component_id, componentFaces);
  if (mapping.selectable) {
    resolved.selectableNodesByFace[mapping.face].push(node);
    resolved.componentBySelectableNode.set(node, mapping.component_id);
  }
}

/** userData key with the original glTF node name, before GLTFLoader sanitizes it. */
export const GLTF_SOURCE_NAME_KEY = "btcGltfSourceName";

/** Original glTF node name of a loaded object, or null when the loader recorded none. */
export function sourceNodeName(node: Object3D): string | null {
  const value = node.userData[GLTF_SOURCE_NAME_KEY];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Resolve exact names only. Missing or duplicate roots/mappings reject the model.
 * Names are the original glTF node names recorded at load time, so reserved characters (":") and repeated
 * names are compared as the GLB stores them. Objects loaded without that record (other runtimes) use their name.
 */
export function resolveProjectionNodes(root: Object3D, projectionInput: ViewerProjection): ResolvedProjectionNodes {
  const projection = ViewerProjectionSchema.parse(projectionInput);
  const names = new Map<string, Object3D[]>();
  let recorded = false;
  root.traverse((node) => { if (sourceNodeName(node) !== null) recorded = true; });
  // `gltf-node:<n>` mapping references (CAD exports that reuse one name for many parts) resolve by glTF node index.
  root.traverse((node) => {
    const index = node.userData[GLTF_NODE_INDEX_KEY];
    if (typeof index !== "number") return;
    const key = gltfNodeIndexReference(index);
    if (!names.has(key)) names.set(key, [node]);
  });
  root.traverse((node) => {
    // With recorded glTF names only glTF nodes are indexed; primitive meshes inside a node are not separate names.
    const name = recorded ? sourceNodeName(node) : node.name;
    if (name === null || name.length === 0) return;
    const matches = names.get(name) ?? [];
    matches.push(node);
    names.set(name, matches);
  });

  const resolved: ResolvedProjectionNodes = {
    faceRoots: {},
    componentNodes: new Map(),
    selectableNodesByFace: { front: [], rear: [] },
    componentBySelectableNode: new Map(),
  };
  const rootNames = new Set<string>();
  for (const face of projection.available_faces) {
    const rootName = projection.face_roots[face];
    if (rootName === undefined || rootNames.has(rootName)) {
      throw new ViewerValidationError("duplicate_face_root", `Face ${face} has no unique root`);
    }
    rootNames.add(rootName);
    resolved.faceRoots[face] = rootName === GLTF_SCENE_ROOT_SENTINEL
      ? root
      : uniqueNamedNode(names, rootName, "Face root");
  }

  const mappingNames = new Set<string>();
  for (const mapping of projection.mappings) {
    if (mappingNames.has(mapping.glb_node_name)) {
      throw new ViewerValidationError("duplicate_mapping", `Mapping node ${mapping.glb_node_name} is repeated`);
    }
    mappingNames.add(mapping.glb_node_name);
    const node = uniqueNamedNode(names, mapping.glb_node_name, "Mapping node");
    const faceRoot = resolved.faceRoots[mapping.face];
    if (faceRoot === undefined || !isWithinRoot(node, faceRoot)) {
      throw new ViewerValidationError(
        "mapping_outside_face",
        `Mapping ${mapping.id} is outside the ${mapping.face} root`,
      );
    }
    addComponentNode(resolved, mapping, node);
  }
  return resolved;
}

function requirePositive(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ViewerValidationError("invalid_fallback_geometry", `${label} must be finite and positive`);
  }
}

function requireEvidence(evidenceIds: readonly string[], label: string): void {
  if (evidenceIds.length === 0 || evidenceIds.some((id) => id.trim().length === 0)) {
    throw new ViewerValidationError("unsupported_fallback_geometry", `${label} has no supporting evidence`);
  }
}

export function createFallbackObject(
  fallback: EvidenceBackedFallbackProjection,
  projectionInput: ViewerProjection,
): { readonly root: Object3D; readonly resolved: ResolvedProjectionNodes } {
  const projection = ViewerProjectionSchema.parse(projectionInput);
  if (projection.glb_artifact !== null) {
    throw new ViewerValidationError("fallback_not_allowed", "Fallback cannot replace an active GLB");
  }
  const knownComponents = new Set(projection.components.map((component) => component.component_id));
  const root = new Group();
  root.name = "evidence-backed-fallback";
  const resolved: ResolvedProjectionNodes = {
    faceRoots: {},
    componentNodes: new Map(),
    selectableNodesByFace: { front: [], rear: [] },
    componentBySelectableNode: new Map(),
  };

  for (const face of FACES) {
    const fallbackFace = fallback.faces[face];
    if (fallbackFace === undefined) continue;
    requirePositive(fallbackFace.widthMm, `${face} width`);
    requirePositive(fallbackFace.heightMm, `${face} height`);
    requireEvidence(fallbackFace.evidenceIds, `${face} board outline`);

    const faceRoot = new Group();
    faceRoot.name = `fallback-${face}`;
    const board = new Mesh(
      new PlaneGeometry(fallbackFace.widthMm, fallbackFace.heightMm),
      new MeshBasicMaterial({ color: face === "front" ? 0x245c3b : 0x315044, side: DoubleSide }),
    );
    board.name = `${faceRoot.name}-outline`;
    faceRoot.add(board);
    root.add(faceRoot);
    resolved.faceRoots[face] = faceRoot;

    const componentIds = new Set<string>();
    for (const component of fallbackFace.components) {
      if (!knownComponents.has(component.componentId) || componentIds.has(component.componentId)) {
        throw new ViewerValidationError(
          "invalid_fallback_mapping",
          `Fallback component ${component.componentId} is absent or duplicated`,
        );
      }
      componentIds.add(component.componentId);
      requirePositive(component.widthMm, `${component.componentId} width`);
      requirePositive(component.heightMm, `${component.componentId} height`);
      if (!Number.isFinite(component.xMm) || !Number.isFinite(component.yMm)) {
        throw new ViewerValidationError("invalid_fallback_geometry", "Fallback positions must be finite");
      }
      requireEvidence(component.evidenceIds, component.componentId);
      const node = new Mesh(
        new PlaneGeometry(component.widthMm, component.heightMm),
        new MeshBasicMaterial({ color: 0xb8a13a, side: DoubleSide }),
      );
      node.name = `fallback-${face}-${component.componentId}`;
      node.position.set(component.xMm, component.yMm, 0.01);
      faceRoot.add(node);
      addComponentNode(resolved, {
        schema_version: projection.schema_version,
        id: node.name,
        component_id: component.componentId,
        entity_kind: "component",
        geometry_part_id: node.name,
        glb_node_name: node.name,
        face,
        evidence_ids: [...component.evidenceIds],
        selectable: true,
      }, node);
    }
  }
  if (Object.keys(resolved.faceRoots).length === 0) {
    disposeObjectGraph(root);
    throw new ViewerValidationError("fallback_unavailable", "No evidence-backed fallback face is available");
  }
  return { root, resolved };
}

function disposeTextureValues(value: unknown, textures: Set<Texture>, visited: Set<object>): void {
  if (value instanceof Texture) {
    if (!textures.has(value)) {
      textures.add(value);
      value.dispose();
    }
    return;
  }
  if (value === null || typeof value !== "object" || visited.has(value)) return;
  visited.add(value);
  for (const nested of Object.values(value)) disposeTextureValues(nested, textures, visited);
}

export function disposeObjectGraph(root: Object3D): void {
  const geometries = new Set<{ dispose(): void }>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.geometry !== undefined && typeof mesh.geometry.dispose === "function") geometries.add(mesh.geometry);
    const nodeMaterials = mesh.material === undefined
      ? []
      : Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of nodeMaterials) materials.add(material);
  });
  for (const material of materials) {
    disposeTextureValues(material, textures, new Set());
    material.dispose();
  }
  for (const geometry of geometries) geometry.dispose();
  root.removeFromParent();
  root.clear();
}

function defaultObserveSize(
  element: HTMLElement,
  resize: (width: number, height: number) => void,
): () => void {
  const measure = () => resize(
    Math.max(element.clientWidth, 320),
    Math.max(element.clientHeight, 320),
  );
  measure();
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }
  window.addEventListener("resize", measure);
  return () => window.removeEventListener("resize", measure);
}

export const browserThreeJSRuntime: ThreeJSViewerRuntime = {
  createRenderer: () => new WebGLRenderer({ antialias: true, alpha: true }),
  createControls: (camera, canvas) => new OrbitControls(camera, canvas),
  parseGlb: (bytes) => new Promise((resolve, reject) => {
    new GLTFLoader().parse(bytes, "", (gltf) => {
      // glTF node indices let the presentation manifest address nodes without relying on (non-unique) names.
      // GLTFLoader sanitizes names (PropertyBinding drops reserved characters such as ":" and adds suffixes to
      // repeated names), so the original glTF node name is kept as well; projections refer to that name.
      const jsonNodes = (gltf.parser.json as { nodes?: Array<{ name?: unknown }> }).nodes ?? [];
      for (const [object, association] of gltf.parser.associations) {
        const index = (association as { nodes?: number } | undefined)?.nodes;
        if (typeof index === "number" && (object as Object3D).isObject3D === true) {
          (object as Object3D).userData[GLTF_NODE_INDEX_KEY] = index;
          const sourceName = jsonNodes[index]?.name;
          if (typeof sourceName === "string" && sourceName.length > 0) (object as Object3D).userData[GLTF_SOURCE_NAME_KEY] = sourceName;
        }
      }
      resolve(gltf.scene);
    }, reject);
  }),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (id) => cancelAnimationFrame(id),
  observeSize: defaultObserveSize,
  pixelRatio: () => Math.min(Math.max(window.devicePixelRatio || 1, 1), 1.5),
};

interface ActiveViewer {
  readonly root: Object3D;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly controls: ViewerControls;
  readonly renderer: ViewerRenderer;
  readonly resolved: ResolvedProjectionNodes;
  /** World bounds of the loaded model, cached for per-frame near/far fitting. */
  readonly bounds: Box3;
  invalidate(): void;
  highlight: Box3Helper | null;
}

const FIT_PADDING = 1.0;
const AXES = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)] as const;

export interface ViewAxes {
  /** Thinnest axis of the model: the normal of a flat board. */
  readonly normal: Vector3;
  /** Longest remaining axis. */
  readonly long: Vector3;
  /** Shortest remaining axis. */
  readonly short: Vector3;
}

/** Derives the viewing frame from the bounding box so any axis convention frames as a flat board. */
export function viewAxesFor(bounds: Box3): ViewAxes {
  if (bounds.isEmpty()) return { normal: AXES[1].clone(), long: AXES[0].clone(), short: AXES[2].clone() };
  const size = bounds.getSize(new Vector3());
  const [n, s, l] = ([0, 1, 2] as const).slice().sort((a, b) => size.getComponent(a) - size.getComponent(b)) as [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2];
  return { normal: AXES[n].clone(), short: AXES[s].clone(), long: AXES[l].clone() };
}

function cameraDirection(axes: ViewAxes, face: BoardFace): Vector3 {
  return new Vector3()
    .addScaledVector(axes.normal, face === "front" ? 0.8 : -0.8)
    .addScaledVector(axes.long, 0.3)
    .addScaledVector(axes.short, 0.55)
    .normalize();
}

/**
 * Frames the whole loaded scene: centered target, distance from the box corners projected through
 * the actual FOV/aspect, near/far derived from the model size so zooming never clips it.
 */
function fitCamera(viewer: ActiveViewer, face: BoardFace): void {
  const bounds = new Box3().setFromObject(viewer.root, true);
  if (bounds.isEmpty()) return;
  const sphere = bounds.getBoundingSphere(new Sphere());
  const radius = Math.max(sphere.radius, 0.000001);
  const center = bounds.getCenter(new Vector3());
  const direction = cameraDirection(viewAxesFor(bounds), face);
  const distance = Math.max(fitDistance(viewer.camera, bounds, direction) * FIT_PADDING, radius);

  viewer.camera.position.copy(center).addScaledVector(direction, distance);
  viewer.bounds.copy(bounds);
  fitDepthRange(viewer.camera, viewer.bounds);
  viewer.controls.target.copy(center);
  viewer.controls.minDistance = Math.max(radius * 0.3, 0.000001);
  viewer.controls.maxDistance = Math.max(radius * 6, distance * 1.5);
  viewer.controls.update();
}

function clearHighlight(viewer: ActiveViewer): void {
  if (viewer.highlight === null) return;
  const highlight = viewer.highlight;
  viewer.highlight = null;
  highlight.removeFromParent();
  highlight.geometry.dispose();
  const material = highlight.material;
  if (Array.isArray(material)) material.forEach((item) => item.dispose());
  else material.dispose();
}

function highlightComponent(viewer: ActiveViewer, componentId: string | null, face: BoardFace): void {
  clearHighlight(viewer);
  if (componentId === null) return;
  const node = viewer.resolved.componentNodes.get(componentId)?.[face];
  if (node === undefined || !node.visible) return;
  const bounds = new Box3().setFromObject(node);
  if (bounds.isEmpty()) return;
  const highlight = new Box3Helper(bounds, 0xffc107);
  highlight.name = "selected-component-highlight";
  viewer.scene.add(highlight);
  viewer.highlight = highlight;
}

function mappedComponentFromHit(
  node: Object3D,
  mapping: Map<Object3D, string>,
): string | null {
  let current: Object3D | null = node;
  while (current !== null) {
    const componentId = mapping.get(current);
    if (componentId !== undefined) return componentId;
    current = current.parent;
  }
  return null;
}

const LABELS = {
  es: {
    loading: "Cargando modelo 3D…",
    validating: "Preparando el modelo 3D…",
    ready: "Modelo 3D listo.",
    unavailable: "El modelo 3D no está disponible para esta cara.",
    error: "No se pudo mostrar el modelo 3D. Probá recargar la página.",
    canvas: "Vista 3D interactiva de la placa",
    resetCamera: "Restablecer vista",
  },
  en: {
    loading: "Loading 3D model…",
    validating: "Preparing the 3D model…",
    ready: "3D model ready.",
    unavailable: "The 3D model is not available for this face.",
    error: "The 3D model could not be displayed. Try reloading the page.",
    canvas: "Interactive 3D board view",
    resetCamera: "Reset view",
  },
} as const;

export function ThreeJSViewer({
  projection: projectionInput,
  face,
  selectedComponentId,
  onSelectComponent,
  fallbackGeometry = null,
  locale = "es",
  fetcher = globalThis.fetch,
  runtime = browserThreeJSRuntime,
  crypto: cryptoImpl = globalThis.crypto,
  className,
  debug = false,
}: ThreeJSViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<ActiveViewer | null>(null);
  const onSelectRef = useRef(onSelectComponent);
  const faceRef = useRef(face);
  const selectedComponentRef = useRef(selectedComponentId);
  const [state, setState] = useState<ThreeJSViewerState>(
    projectionInput.glb_artifact === null && fallbackGeometry === null ? "unavailable" : "loading",
  );
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [loadMetrics, setLoadMetrics] = useState<ViewerLoadMetrics | null>(null);
  const labels = LABELS[locale];
  onSelectRef.current = onSelectComponent;
  faceRef.current = face;
  selectedComponentRef.current = selectedComponentId;

  useEffect(() => {
    const controller = new AbortController();
    const loadStartedAt = performance.now();
    let disposed = false;
    let frameId: number | null = null;
    let stopResize = () => {};
    let active: ActiveViewer | null = null;
    let disposeEnvironment = () => {};
    let disposePresentation = () => {};

    const dispose = () => {
      controller.abort();
      disposePresentation();
      disposeEnvironment();
      if (frameId !== null) runtime.cancelFrame(frameId);
      stopResize();
      if (active !== null) {
        clearHighlight(active);
        active.controls.dispose();
        disposeObjectGraph(active.scene);
        active.renderer.dispose();
        active.renderer.domElement.remove();
      }
      if (activeRef.current === active) activeRef.current = null;
    };

    const start = async () => {
      try {
        const projection = ViewerProjectionSchema.parse(projectionInput);
        let presentation: ViewerPresentation | null = null;
        let layers: PresentationLayersHandle | null = null;
        let loaded: {
          readonly root: Object3D;
          readonly resolved: ResolvedProjectionNodes;
          readonly metrics: Omit<ViewerLoadMetrics, "rendererDrawCalls" | "rendererTriangles" | "firstFrameLoadMs"> | null;
        };
        setLoadMetrics(null);
        if (projection.glb_artifact !== null) {
          setState("loading");
          setErrorCode(null);
          const artifact = projection.glb_artifact;
          if (!SHA256.test(artifact.checksum)) {
            throw new ViewerValidationError("invalid_expected_checksum", "Expected checksum is invalid");
          }
          const bytes = await fetchControlledArtifact(artifact.id, fetcher, controller.signal);
          if (disposed) return;
          setState("validating");
          const actualChecksum = await sha256Hex(bytes, cryptoImpl);
          if (actualChecksum !== artifact.checksum) {
            throw new ViewerValidationError("checksum_mismatch", "Artifact checksum does not match the projection");
          }
          const metrics = parseGlbLoadMetrics(bytes);
          const root = await runtime.parseGlb(bytes);
          if (disposed) {
            disposeObjectGraph(root);
            return;
          }
          loaded = { root, resolved: resolveProjectionNodes(root, projection), metrics };
          // Optional presentation layers bound to this exact GLB. Any failure keeps the model without them.
          const bound = projection.presentation;
          if (bound !== undefined && bound.base_glb_sha256 === artifact.checksum.toLowerCase()) {
            presentation = bound;
            try {
              layers = await loadPresentationLayers(bound, {
                fetcher, signal: controller.signal, digest: (layerBytes) => sha256Hex(layerBytes, cryptoImpl), maxAnisotropy: 4,
              });
            } catch (error) {
              layers = null;
              if (debug) console.info(`[viewer] presentation layers skipped: ${error instanceof Error ? error.message : "error"}`);
            }
            if (disposed) {
              layers?.dispose();
              disposeObjectGraph(root);
              return;
            }
          }
        } else if (fallbackGeometry !== null) {
          setState("validating");
          setErrorCode(null);
          loaded = { ...createFallbackObject(fallbackGeometry, projection), metrics: null };
        } else {
          setState("unavailable");
          setErrorCode(null);
          return;
        }

        const container = containerRef.current;
        if (disposed || container === null) {
          layers?.dispose();
          disposeObjectGraph(loaded.root);
          return;
        }
        const scene = new Scene();
        scene.background = new Color("#1F2937");
        scene.add(loaded.root);
        const layerHandle = layers;
        if (layerHandle !== null) loaded.root.add(layerHandle.object);
        const axes = viewAxesFor(new Box3().setFromObject(loaded.root, true));
        const lightAt = (intensity: number, normal: number, long: number, short: number) => {
          const light = new DirectionalLight(0xffffff, intensity);
          light.position
            .addScaledVector(axes.normal, normal)
            .addScaledVector(axes.long, long)
            .addScaledVector(axes.short, short)
            .multiplyScalar(100);
          scene.add(light);
        };
        const lighting = presentation?.lighting ?? null;
        if (lighting === null) {
          scene.add(new HemisphereLight(0xffffff, 0x6b7280, 0.4));
          scene.add(new AmbientLight(0xffffff, 0.1));
          lightAt(1.2, 1.4, 1.0, 0.6); // key: upper side
          lightAt(0.7, -1.4, 0, 0); // bottom light so the underside is not black
          lightAt(0.6, 0.4, -1.0, -0.6); // fill: opposite side
          lightAt(0.5, 0.2, 0, -2); // rim
        } else {
          // ITC visual-profile.json lights (directions are Y-up: y -> board normal, x -> long, z -> short axis).
          scene.add(new HemisphereLight(0xffffff, 0x6b7280, lighting.hemisphere_intensity));
          lightAt(lighting.key_intensity, lighting.key_direction[1], lighting.key_direction[0], lighting.key_direction[2]);
          lightAt(lighting.fill_intensity, lighting.fill_direction[1], lighting.fill_direction[0], lighting.fill_direction[2]);
          lightAt(lighting.fill_intensity * 0.6, -1.4, 0, 0); // underside stays readable on the rear face
        }
        const camera = new PerspectiveCamera(40, 1, 0.01, 10_000);
        camera.up.copy(axes.normal);
        const renderer = runtime.createRenderer();
        renderer.outputColorSpace = SRGBColorSpace;
        renderer.toneMapping = ACESFilmicToneMapping;
        renderer.toneMappingExposure = lighting?.exposure ?? MATERIAL_POLICY.environment.exposure;
        let environmentTexture: Texture | null = null;
        let metalTexture: Texture | null = null;
        if (renderer instanceof WebGLRenderer) {
          const studio = createStudioEnvironment(renderer, MATERIAL_POLICY.environment);
          const metalStudio = presentation !== null ? createStudioEnvironment(renderer, metalEnvironmentProfile(presentation)) : null;
          environmentTexture = studio.texture;
          metalTexture = metalStudio?.texture ?? null;
          scene.environment = studio.texture;
          scene.environmentIntensity = lighting?.environment_intensity ?? MATERIAL_POLICY.environment.sceneIntensity;
          disposeEnvironment = () => {
            scene.environment = null;
            studio.dispose();
            metalStudio?.dispose();
          };
        }
        // Presentation-only finishes apply to real GLBs, never to the evidence fallback planes.
        if (loaded.metrics !== null) {
          // Manifest finishes first (semantic, by glTF node); the generic finishing then covers unlisted materials.
          const manifest = presentation !== null ? applyManifestMaterials(loaded.root, presentation, metalTexture ?? environmentTexture) : null;
          const finishes = applyPresentationFinishes(loaded.root, environmentTexture);
          disposePresentation = () => {
            finishes.dispose();
            manifest?.dispose();
            layerHandle?.dispose();
          };
          if (debug) {
            console.info(
              `[viewer] finishes ${finishes.summary.version} env=${environmentTexture !== null ? "studio" : "none"} `
              + `${JSON.stringify(finishes.summary.classified)} unclassified=${finishes.summary.unclassified}`
              + (manifest !== null ? ` manifest=${JSON.stringify(manifest.applied)} missingNodes=${manifest.missingNodes} layers=${layerHandle?.layers ?? 0}` : ""),
            );
          }
        }
        renderer.setPixelRatio(runtime.pixelRatio());
        renderer.domElement.setAttribute("aria-label", labels.canvas);
        renderer.domElement.setAttribute("role", "img");
        renderer.domElement.style.cssText = "display:block;position:absolute;inset:0;width:100%;height:100%;";
        container.append(renderer.domElement);
        const controls = runtime.createControls(camera, renderer.domElement);
        controls.enableDamping = false;
        let metricsReported = false;
        const invalidate = () => {
          if (disposed || active === null || frameId !== null) return;
          frameId = runtime.requestFrame(() => {
            frameId = null;
            if (disposed || active === null) return;
            active.controls.update();
            active.renderer.render(active.scene, active.camera);
            if (!metricsReported && loaded.metrics !== null) {
              metricsReported = true;
              const reported: ViewerLoadMetrics = {
                ...loaded.metrics,
                rendererDrawCalls: active.renderer.info?.render.calls ?? null,
                rendererTriangles: active.renderer.info?.render.triangles ?? null,
                firstFrameLoadMs: Math.max(0, performance.now() - loadStartedAt),
              };
              console.debug("[viewer] load metrics", reported);
              setLoadMetrics(reported);
            }
          });
        };
        active = {
          root: loaded.root,
          scene,
          camera,
          controls,
          renderer,
          resolved: loaded.resolved,
          bounds: new Box3().setFromObject(loaded.root, true),
          invalidate,
          highlight: null,
        };
        activeRef.current = active;
        const onControlsChange = () => {
          if (active === null) return;
          fitDepthRange(active.camera, active.bounds);
          active.invalidate();
        };
        controls.addEventListener?.("change", onControlsChange);
        const activeFace = faceRef.current;
        highlightComponent(active, selectedComponentRef.current, activeFace);

        stopResize = runtime.observeSize(container, (width, height) => {
          if (active === null) return;
          active.camera.aspect = width / height;
          active.renderer.setSize(width, height, false);
          fitCamera(active, faceRef.current);
          active.invalidate();
        });

        const raycaster = new Raycaster();
        const pointer = new Vector2();
        const onPointerDown = (event: PointerEvent) => {
          if (active === null) return;
          const bounds = active.renderer.domElement.getBoundingClientRect();
          if (bounds.width <= 0 || bounds.height <= 0) return;
          pointer.set(
            ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
            -((event.clientY - bounds.top) / bounds.height) * 2 + 1,
          );
          raycaster.setFromCamera(pointer, active.camera);
          const hits = raycaster.intersectObjects(
            active.resolved.selectableNodesByFace[faceRef.current],
            true,
          );
          for (const hit of hits) {
            const componentId = mappedComponentFromHit(hit.object, active.resolved.componentBySelectableNode);
            if (componentId !== null) {
              onSelectRef.current?.(componentId);
              break;
            }
          }
        };
        renderer.domElement.addEventListener("pointerdown", onPointerDown);
        const priorStopResize = stopResize;
        stopResize = () => {
          controls.removeEventListener?.("change", onControlsChange);
          renderer.domElement.removeEventListener("pointerdown", onPointerDown);
          priorStopResize();
        };

        active.invalidate();
        const resolvedFaces = Object.keys(loaded.resolved.faceRoots);
        if (resolvedFaces.length === 0) {
          // The model loaded but no declared face root was found in it: shown as "unavailable", not as an error.
          console.warn("[viewer] no face root resolved; the model is not shown", {
            glbArtifact: projection.glb_artifact?.id ?? null,
            declaredFaceRoots: projection.face_roots,
            availableFaces: projection.available_faces,
          });
        }
        setState(resolvedFaces.length === 0 ? "unavailable" : "ready");
      } catch (error) {
        if (controller.signal.aborted || disposed) return;
        const code = error instanceof ViewerValidationError ? error.code : "viewer_load_failed";
        console.error("[viewer] 3D model load failed", {
          code,
          glbArtifact: projectionInput.glb_artifact?.id ?? null,
          name: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
          cause: error instanceof Error ? error.cause : undefined,
        }, error);
        setErrorCode(code);
        setState("error");
      }
    };

    void start();
    return () => {
      disposed = true;
      dispose();
    };
  }, [projectionInput, fallbackGeometry, fetcher, runtime, cryptoImpl]);

  useEffect(() => {
    const active = activeRef.current;
    if (active === null) return;
    highlightComponent(active, selectedComponentId, face);
    active.invalidate();
    setState(Object.keys(active.resolved.faceRoots).length === 0 ? "unavailable" : "ready");
  }, [face, selectedComponentId]);

  const message = labels[state];
  const busy = state === "loading" || state === "validating";
  return (
    <section className={["bc-viewer", className].filter(Boolean).join(" ")} aria-label={labels.canvas} data-viewer-state={state}>
      <p
        role={state === "error" ? "alert" : "status"}
        aria-live="polite"
        className={state === "ready" ? "sr-only" : "bc-viewer-status"}
      >
        {busy ? <span className="bc-spinner" aria-hidden="true" /> : null}
        {message}
        {debug && state === "error" && errorCode !== null ? ` (${errorCode})` : ""}
      </p>
      {debug && loadMetrics !== null ? (
        <output data-viewer-metrics aria-label="3D load metrics">
          {`nodes=${loadMetrics.nodes} meshes=${loadMetrics.meshes} primitives=${loadMetrics.primitives} triangles=${loadMetrics.triangles} drawCalls=${loadMetrics.rendererDrawCalls ?? "unknown"} rendererTriangles=${loadMetrics.rendererTriangles ?? "unknown"} firstFrameMs=${loadMetrics.firstFrameLoadMs.toFixed(1)}`}
        </output>
      ) : null}
      <div ref={containerRef} className="bc-viewer-stage" />
      {state === "ready" ? (
        <button
          type="button"
          className="bc-reset-camera"
          onClick={() => {
            const active = activeRef.current;
            if (active === null) return;
            fitCamera(active, faceRef.current);
            active.invalidate();
          }}
        >
          {labels.resetCamera}
        </button>
      ) : null}
    </section>
  );
}
