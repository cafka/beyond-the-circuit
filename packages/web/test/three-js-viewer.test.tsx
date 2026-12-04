import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ViewerProjection } from "@btc/shared";
import {
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Raycaster,
  Texture,
  type Object3D,
  type PerspectiveCamera,
} from "three";
import {
  ThreeJSViewer,
  artifactEndpointFor,
  resolveProjectionNodes,
  sha256Hex,
  type ThreeJSViewerRuntime,
  type ViewerControls,
  type ViewerRenderer,
} from "../src/catalog/ThreeJSViewer";

function validGlbBytes(): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [] }],
  }));
  const paddedLength = Math.ceil(json.length / 4) * 4;
  const bytes = new Uint8Array(12 + 8 + paddedLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.length, true);
  view.setUint32(12, paddedLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(0x20, 20);
  bytes.set(json, 20);
  return bytes;
}

function projection(checksum: string | null): ViewerProjection {
  const hasGlb = checksum !== null;
  return {
    schema_version: "1.0",
    catalog_entry_id: "catalog-1",
    analysis_version_id: "analysis-1",
    geometry_record_id: "geometry-1",
    locale: "es",
    glb_artifact: hasGlb
      ? { id: "artifact-1", checksum, media_type: "model/gltf-binary" }
      : null,
    available_faces: hasGlb ? ["front"] : [],
    face_roots: hasGlb ? { front: "front-root" } : {},
    accessory_roots: [],
    mappings: hasGlb ? [{
      schema_version: "1.0",
      id: "mapping-1",
      component_id: "component-1",
      entity_kind: "component",
      geometry_part_id: "part-1",
      glb_node_name: "component-node",
      face: "front",
      evidence_ids: ["evidence-1"],
      selectable: true,
    }] : [],
    components: [{
      component_id: "component-1",
      entity_kind: "component",
      label: "Connector",
      accessible_label: "Connector",
      educational_card_id: null,
      faces: {
        front: hasGlb
          ? { available: true, mapping_id: "mapping-1", geometry_part_id: "part-1" }
          : { available: false, mapping_id: null, geometry_part_id: null },
        rear: { available: false, mapping_id: null, geometry_part_id: null },
      },
      evidence_ids: ["evidence-1"],
    }],
    cards: [],
    coverage: {
      schema_version: "1.0",
      faces: {
        front: {
          face: "front",
          state: hasGlb ? "complete" : "unavailable",
          supported_region_ids: hasGlb ? ["region-front"] : [],
          unknown_region_ids: [],
          evidence_ids: hasGlb ? ["evidence-1"] : [],
        },
        rear: {
          face: "rear",
          state: "unavailable",
          supported_region_ids: [],
          unknown_region_ids: [],
          evidence_ids: [],
        },
      },
      components: {
        manifest_id: null,
        manifest_component_count: null,
        supported_component_ids: hasGlb ? ["component-1"] : [],
        omitted_component_ids: hasGlb ? [] : ["component-1"],
        unknown_component_ids: [],
      },
    },
  };
}

function modelWithDisposableResources() {
  const root = new Group();
  const faceRoot = new Group();
  faceRoot.name = "front-root";
  const texture = new Texture();
  const material = new MeshBasicMaterial({ map: texture });
  const geometry = new PlaneGeometry(10, 10);
  const component = new Mesh(geometry, material);
  component.name = "component-node";
  faceRoot.add(component);
  root.add(faceRoot);
  return { root, texture, material, geometry };
}

function fakeRuntime(root: Object3D) {
  const canvas = document.createElement("canvas");
  const renderer: ViewerRenderer = {
    domElement: canvas,
    info: { render: { calls: 1, triangles: 2 } },
    setPixelRatio: vi.fn(),
    setSize: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
  };
  const controls: ViewerControls = {
    target: { copy: vi.fn() },
    enableDamping: false,
    minDistance: 0,
    maxDistance: Infinity,
    update: vi.fn(),
    dispose: vi.fn(),
  };
  const runtime: ThreeJSViewerRuntime = {
    createRenderer: vi.fn(() => renderer),
    createControls: vi.fn((_camera: PerspectiveCamera) => controls),
    parseGlb: vi.fn(async () => root),
    requestFrame: vi.fn(() => 7),
    cancelFrame: vi.fn(),
    observeSize: vi.fn((_element, resize) => {
      resize(640, 360);
      return vi.fn();
    }),
    pixelRatio: () => 1,
  };
  return { runtime, renderer, controls };
}

describe("ThreeJSViewer", () => {
  it("constructs only the controlled artifact endpoint and rejects unsafe identifiers", () => {
    expect(artifactEndpointFor("artifact_1.glb")).toBe("/api/artifacts/artifact_1.glb");
    expect(() => artifactEndpointFor("https://example.test/model.glb")).toThrow("not allowed");
  });

  it("rejects missing and duplicate GLB mapping nodes", () => {
    const validProjection = projection("0".repeat(64));
    const missingRoot = new Group();
    const face = new Group();
    face.name = "front-root";
    missingRoot.add(face);
    expect(() => resolveProjectionNodes(missingRoot, validProjection)).toThrow("resolved to 0 nodes");

    const duplicateRoot = new Group();
    const duplicateFace = new Group();
    duplicateFace.name = "front-root";
    for (let index = 0; index < 2; index += 1) {
      const node = new Group();
      node.name = "component-node";
      duplicateFace.add(node);
    }
    duplicateRoot.add(duplicateFace);
    expect(() => resolveProjectionNodes(duplicateRoot, validProjection)).toThrow("resolved to 2 nodes");

    const sceneRoot = modelWithDisposableResources().root;
    const sceneProjection = { ...validProjection, face_roots: { front: "__btc_gltf_scene_root__" } };
    const resolvedScene = resolveProjectionNodes(sceneRoot, sceneProjection);
    expect(resolvedScene.faceRoots.front).toBe(sceneRoot);
  });

  it("verifies local GLB bytes before parsing and disposes the complete viewer lifecycle", async () => {
    const bytes = validGlbBytes();
    const checksum = await sha256Hex(bytes);
    const resources = modelWithDisposableResources();
    const geometryDispose = vi.spyOn(resources.geometry, "dispose");
    const materialDispose = vi.spyOn(resources.material, "dispose");
    const textureDispose = vi.spyOn(resources.texture, "dispose");
    const { runtime, renderer, controls } = fakeRuntime(resources.root);
    const fetcher = vi.fn(async () => new Response(bytes, {
      status: 200,
      headers: { "content-type": "model/gltf-binary" },
    }));

    const view = render(
      <ThreeJSViewer
        projection={projection(checksum)}
        face="front"
        selectedComponentId="component-1"
        fetcher={fetcher as typeof fetch}
        runtime={runtime}
      />,
    );

    expect(await screen.findByText("Geometría 3D lista.")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Vista 3D interactiva de la placa" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Vista 3D interactiva de la placa" })).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledWith("/api/artifacts/artifact-1", expect.objectContaining({
      credentials: "same-origin",
      mode: "same-origin",
      redirect: "error",
    }));
    expect(runtime.parseGlb).toHaveBeenCalledWith(bytes.buffer);

    view.unmount();
    expect(runtime.cancelFrame).toHaveBeenCalledWith(7);
    expect(controls.dispose).toHaveBeenCalledOnce();
    expect(renderer.dispose).toHaveBeenCalledOnce();
    expect(geometryDispose).toHaveBeenCalledOnce();
    expect(materialDispose).toHaveBeenCalledOnce();
    expect(textureDispose).toHaveBeenCalledOnce();
  });

  it("renders on demand and never schedules an idle animation loop", async () => {
    const bytes = validGlbBytes();
    const checksum = await sha256Hex(bytes);
    const resources = modelWithDisposableResources();
    const { runtime, renderer, controls } = fakeRuntime(resources.root);
    let scheduled: FrameRequestCallback | null = null;
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      scheduled = callback;
      return 11;
    });
    runtime.requestFrame = requestFrame;
    let controlsChange = null as (() => void) | null;
    controls.addEventListener = vi.fn((_type, listener) => { controlsChange = listener; });
    controls.removeEventListener = vi.fn();

    render(
      <ThreeJSViewer
        projection={projection(checksum)}
        face="front"
        selectedComponentId={null}
        fetcher={vi.fn(async () => new Response(bytes, {
          status: 200,
          headers: { "content-type": "model/gltf-binary" },
        })) as typeof fetch}
        runtime={runtime}
      />,
    );

    expect(await screen.findByText("Geometría 3D lista.")).toBeInTheDocument();
    expect(requestFrame).toHaveBeenCalledOnce();
    expect(controls.enableDamping).toBe(false);
    expect(scheduled).not.toBeNull();
    scheduled!(0);
    expect(renderer.render).toHaveBeenCalledOnce();
    expect(requestFrame).toHaveBeenCalledOnce();
    expect(await screen.findByLabelText("3D load metrics")).toHaveTextContent("drawCalls=1");
    expect(screen.getByLabelText("3D load metrics")).toHaveTextContent("rendererTriangles=2");

    controlsChange?.();
    expect(requestFrame).toHaveBeenCalledTimes(2);
    scheduled!(16);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(requestFrame).toHaveBeenCalledTimes(2);
  });

  it("ignores pointer hits from an unmapped mesh", async () => {
    const bytes = validGlbBytes();
    const checksum = await sha256Hex(bytes);
    const resources = modelWithDisposableResources();
    const faceRoot = resources.root.getObjectByName("front-root")!;
    const mapped = resources.root.getObjectByName("component-node")!;
    const unmapped = new Mesh(new PlaneGeometry(2, 2), new MeshBasicMaterial());
    unmapped.name = "unmapped-decoration";
    faceRoot.add(unmapped);
    const { runtime } = fakeRuntime(resources.root);
    const onSelectComponent = vi.fn();
    const intersectObjects = vi.spyOn(Raycaster.prototype, "intersectObjects")
      .mockImplementation((objects) => {
        expect(objects).toEqual([mapped]);
        return [{ object: unmapped } as never];
      });

    try {
      render(
        <ThreeJSViewer
          projection={projection(checksum)}
          face="front"
          selectedComponentId={null}
          onSelectComponent={onSelectComponent}
          fetcher={vi.fn(async () => new Response(bytes, {
            status: 200,
            headers: { "content-type": "model/gltf-binary" },
          })) as typeof fetch}
          runtime={runtime}
        />,
      );

      const canvas = await screen.findByRole("img", { name: "Vista 3D interactiva de la placa" });
      vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
        x: 0,
        y: 0,
        top: 0,
        right: 100,
        bottom: 100,
        left: 0,
        width: 100,
        height: 100,
        toJSON: () => ({}),
      });
      fireEvent.pointerDown(canvas, { clientX: 50, clientY: 50 });

      expect(intersectObjects).toHaveBeenCalledOnce();
      expect(onSelectComponent).not.toHaveBeenCalled();
    } finally {
      intersectObjects.mockRestore();
    }
  });

  it("blocks parsing on checksum mismatch and renders evidence-backed fallback without fetching", async () => {
    const first = modelWithDisposableResources();
    const mismatch = fakeRuntime(first.root);
    const fetcher = vi.fn(async () => new Response(validGlbBytes(), {
      status: 200,
      headers: { "content-type": "model/gltf-binary" },
    }));
    const mismatchView = render(
      <ThreeJSViewer
        projection={projection("0".repeat(64))}
        face="front"
        selectedComponentId={null}
        fetcher={fetcher as typeof fetch}
        runtime={mismatch.runtime}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("checksum_mismatch");
    expect(mismatch.runtime.parseGlb).not.toHaveBeenCalled();
    mismatchView.unmount();

    const fallbackRuntime = fakeRuntime(new Group());
    const noFetch = vi.fn();
    render(
      <ThreeJSViewer
        projection={projection(null)}
        face="front"
        selectedComponentId="component-1"
        fetcher={noFetch as typeof fetch}
        runtime={fallbackRuntime.runtime}
        fallbackGeometry={{
          faces: {
            front: {
              widthMm: 85,
              heightMm: 56,
              evidenceIds: ["board-dimensions"],
              components: [{
                componentId: "component-1",
                xMm: 10,
                yMm: 4,
                widthMm: 8,
                heightMm: 6,
                evidenceIds: ["component-position"],
              }],
            },
          },
        }}
      />,
    );
    await waitFor(() => expect(screen.getByText("Geometría 3D lista.")).toBeInTheDocument());
    expect(noFetch).not.toHaveBeenCalled();
    expect(fallbackRuntime.runtime.parseGlb).not.toHaveBeenCalled();
  });
});
