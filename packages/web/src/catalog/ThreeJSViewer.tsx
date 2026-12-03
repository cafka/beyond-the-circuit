import { useEffect, useRef, useState } from "react";
import {
  ViewerProjectionSchema,
  type BoardFace,
  type ComponentMeshMapping,
  type ViewerProjection,
} from "@btc/shared";
import {
  AmbientLight,
  Box3,
  Box3Helper,
  DirectionalLight,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  Scene,
  Texture,
  Vector2,
  WebGLRenderer,
  type Camera,
  type Material,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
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
  setPixelRatio(value: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: Scene, camera: Camera): void;
  dispose(): void;
}

export interface ViewerControls {
  readonly target: { copy(value: { x: number; y: number; z: number }): unknown };
  enableDamping: boolean;
  update(): void;
  dispose(): void;
}

export interface ThreeJSViewerRuntime {
  createRenderer(): ViewerRenderer;
  createControls(camera: PerspectiveCamera, canvas: HTMLCanvasElement): ViewerControls;
  parseGlb(bytes: Uint8Array): Promise<Object3D>;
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

export async function sha256Hex(bytes: Uint8Array, cryptoImpl: Crypto = globalThis.crypto): Promise<string> {
  if (cryptoImpl?.subtle === undefined) {
    throw new ViewerValidationError("checksum_unavailable", "SHA-256 validation is unavailable");
  }
  const digest = await cryptoImpl.subtle.digest("SHA-256", Uint8Array.from(bytes));
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function fetchControlledArtifact(
  artifactId: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<Uint8Array> {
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
  return new Uint8Array(await response.arrayBuffer());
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

/** Resolve exact names only. Missing or duplicate roots/mappings reject the model. */
export function resolveProjectionNodes(root: Object3D, projectionInput: ViewerProjection): ResolvedProjectionNodes {
  const projection = ViewerProjectionSchema.parse(projectionInput);
  const names = new Map<string, Object3D[]>();
  root.traverse((node) => {
    if (node.name.length === 0) return;
    const matches = names.get(node.name) ?? [];
    matches.push(node);
    names.set(node.name, matches);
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
    resolved.faceRoots[face] = uniqueNamedNode(names, rootName, "Face root");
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
    const copy = Uint8Array.from(bytes);
    new GLTFLoader().parse(copy.buffer, "", (gltf) => resolve(gltf.scene), reject);
  }),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (id) => cancelAnimationFrame(id),
  observeSize: defaultObserveSize,
  pixelRatio: () => Math.min(window.devicePixelRatio || 1, 2),
};

interface ActiveViewer {
  readonly root: Object3D;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly controls: ViewerControls;
  readonly renderer: ViewerRenderer;
  readonly resolved: ResolvedProjectionNodes;
  highlight: Box3Helper | null;
}

function setFaceVisibility(viewer: ActiveViewer, face: BoardFace): void {
  for (const currentFace of FACES) {
    const root = viewer.resolved.faceRoots[currentFace];
    if (root !== undefined) root.visible = currentFace === face;
  }
}

function fitCamera(viewer: ActiveViewer, face: BoardFace): void {
  const visibleRoot = viewer.resolved.faceRoots[face];
  if (visibleRoot === undefined) return;
  const bounds = new Box3().setFromObject(visibleRoot);
  if (bounds.isEmpty()) return;
  const center = bounds.getCenter(viewer.camera.position.clone());
  const size = bounds.getSize(viewer.camera.position.clone());
  const distance = Math.max(size.x, size.y, size.z, 1) * 1.5;
  viewer.camera.position.set(center.x, center.y, center.z + distance);
  viewer.camera.near = Math.max(distance / 1000, 0.01);
  viewer.camera.far = distance * 100;
  viewer.camera.updateProjectionMatrix();
  viewer.controls.target.copy(center);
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
    loading: "Cargando geometría 3D.",
    validating: "Validando la integridad de la geometría.",
    ready: "Geometría 3D lista.",
    unavailable: "La geometría no está disponible para esta cara.",
    error: "No se pudo mostrar la geometría validada.",
    canvas: "Vista 3D interactiva de la placa",
  },
  en: {
    loading: "Loading 3D geometry.",
    validating: "Validating geometry integrity.",
    ready: "3D geometry ready.",
    unavailable: "Geometry is unavailable for this face.",
    error: "Validated geometry could not be displayed.",
    canvas: "Interactive 3D board view",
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
  const labels = LABELS[locale];
  onSelectRef.current = onSelectComponent;
  faceRef.current = face;
  selectedComponentRef.current = selectedComponentId;

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    let frameId: number | null = null;
    let stopResize = () => {};
    let active: ActiveViewer | null = null;

    const dispose = () => {
      controller.abort();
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
        let loaded: { readonly root: Object3D; readonly resolved: ResolvedProjectionNodes };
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
          const root = await runtime.parseGlb(bytes);
          if (disposed) {
            disposeObjectGraph(root);
            return;
          }
          loaded = { root, resolved: resolveProjectionNodes(root, projection) };
        } else if (fallbackGeometry !== null) {
          setState("validating");
          setErrorCode(null);
          loaded = createFallbackObject(fallbackGeometry, projection);
        } else {
          setState("unavailable");
          setErrorCode(null);
          return;
        }

        const container = containerRef.current;
        if (disposed || container === null) {
          disposeObjectGraph(loaded.root);
          return;
        }
        const scene = new Scene();
        scene.add(loaded.root);
        scene.add(new AmbientLight(0xffffff, 1.4));
        const directional = new DirectionalLight(0xffffff, 1.8);
        directional.position.set(0, 0, 100);
        scene.add(directional);
        const camera = new PerspectiveCamera(45, 1, 0.01, 10_000);
        const renderer = runtime.createRenderer();
        renderer.setPixelRatio(runtime.pixelRatio());
        renderer.domElement.setAttribute("aria-label", labels.canvas);
        renderer.domElement.setAttribute("role", "img");
        container.append(renderer.domElement);
        const controls = runtime.createControls(camera, renderer.domElement);
        controls.enableDamping = true;
        active = {
          root: loaded.root,
          scene,
          camera,
          controls,
          renderer,
          resolved: loaded.resolved,
          highlight: null,
        };
        activeRef.current = active;
        const activeFace = faceRef.current;
        setFaceVisibility(active, activeFace);
        fitCamera(active, activeFace);
        highlightComponent(active, selectedComponentRef.current, activeFace);

        stopResize = runtime.observeSize(container, (width, height) => {
          if (active === null) return;
          active.camera.aspect = width / height;
          active.camera.updateProjectionMatrix();
          active.renderer.setSize(width, height, false);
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
          renderer.domElement.removeEventListener("pointerdown", onPointerDown);
          priorStopResize();
        };

        const animate = () => {
          if (disposed || active === null) return;
          active.controls.update();
          active.renderer.render(active.scene, active.camera);
          frameId = runtime.requestFrame(animate);
        };
        frameId = runtime.requestFrame(animate);
        setState(loaded.resolved.faceRoots[activeFace] === undefined ? "unavailable" : "ready");
      } catch (error) {
        if (controller.signal.aborted || disposed) return;
        setErrorCode(error instanceof ViewerValidationError ? error.code : "viewer_load_failed");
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
    setFaceVisibility(active, face);
    fitCamera(active, face);
    highlightComponent(active, selectedComponentId, face);
    setState(active.resolved.faceRoots[face] === undefined ? "unavailable" : "ready");
  }, [face, selectedComponentId]);

  const message = labels[state];
  return (
    <section className={className} aria-label={labels.canvas} data-viewer-state={state}>
      <p role={state === "error" ? "alert" : "status"} aria-live="polite">
        {message}
        {state === "error" && errorCode !== null ? ` (${errorCode})` : ""}
      </p>
      <div ref={containerRef} style={{ minHeight: 320, width: "100%" }} />
    </section>
  );
}
