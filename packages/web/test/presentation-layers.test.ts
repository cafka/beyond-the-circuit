import { describe, expect, it } from "vitest";
import { BoxGeometry, Group, Mesh, MeshPhysicalMaterial, MeshStandardMaterial } from "three";
import type { ViewerPresentation } from "@btc/shared";
import { applyManifestMaterials, GLTF_NODE_INDEX_KEY, PRESENTATION_MARKER } from "../src/catalog/appearance";

function manifest(): ViewerPresentation {
  return {
    schema_version: "btc-presentation/1.0",
    base_glb_sha256: "a".repeat(64),
    manifest_artifact: { id: "artifact-manifest", checksum: "b".repeat(64), media_type: "application/json" },
    provenance_id: "prov-1",
    profile_version: "satin-studio/6",
    presentation_only: true,
    finishes: {
      tin_satin: { metalness: 1, roughness: 0.24, linear_color: [0.8, 0.81, 0.82], color_scale: null, clearcoat: 0, clearcoat_roughness: 0.5, env_map_intensity: 1.12, grain: true },
      pcb_soldermask: { metalness: 0, roughness: 0.42, linear_color: null, color_scale: null, clearcoat: 0.45, clearcoat_roughness: 0.28, env_map_intensity: 1, grain: false },
    },
    materials: [
      { finish: "tin_satin", node_indices: [1], evidence: ["CAD explicitly names a contact/lead surface"] },
      { finish: "pcb_soldermask", node_indices: [2], evidence: ["CAD assembly identifies substrate separately"] },
    ],
    layers: [],
    lighting: { exposure: 0.78, environment_intensity: 0.65, key_intensity: 1.9, key_direction: [-3, 2, 1.2], fill_intensity: 0.65, fill_direction: [2, 2, -3], hemisphere_intensity: 0.42, metal_environment_intensity: 0.9 },
    metal_environment: { background: 0.26, blur_radians: 0.025, face_size: 256, intensity: 1, panels: [{ position: [0, 5, 0], size: [6, 4], radiance: 4.5 }] },
    grain: { size: 16, tile_meters: 0.002, roughness_amplitude: 0.015, roughness_range: [0.22, 0.45], tone_amplitude: 0.004, bump_meters: 0.0000002, max_normal_slope: 0.018, seed: 271205 },
    verification: {
      graphics: { status: "not_available", reason: "no_additive_cad_source", method: null, source_locator: null, physical_meshes_unchanged: null },
      board_surfaces: { status: "not_available", reason: "no_design_candidate", registration: null, source_locator: null },
      materials: { status: "partial", classified: 2, unknown: 1, policy: "cad-semantic-materials/1" },
      base_glb_unchanged: true,
    },
  };
}

describe("manifest materials", () => {
  it("applies semantic finishes by glTF node index without touching geometry, names or unlisted nodes", () => {
    const root = new Group();
    const geometry = new BoxGeometry(1, 0.1, 1);
    const pin = new Mesh(geometry, new MeshStandardMaterial({ name: "grey", color: 0x777777 }));
    const board = new Mesh(geometry, new MeshStandardMaterial({ name: "green", color: 0x1b5e20 }));
    const other = new Mesh(geometry, new MeshStandardMaterial({ name: "other" }));
    pin.name = "pin";
    pin.userData[GLTF_NODE_INDEX_KEY] = 1;
    board.userData[GLTF_NODE_INDEX_KEY] = 2;
    other.userData[GLTF_NODE_INDEX_KEY] = 3;
    root.add(pin, board, other);
    const otherMaterial = other.material;
    const boardColour = (board.material as MeshStandardMaterial).color.clone();

    const handle = applyManifestMaterials(root, manifest(), null);

    expect(handle.applied).toEqual({ tin_satin: 1, pcb_soldermask: 1 });
    expect(handle.missingNodes).toBe(0);
    const pinMaterial = pin.material as MeshPhysicalMaterial;
    expect(pinMaterial).toBeInstanceOf(MeshPhysicalMaterial);
    expect(pinMaterial.metalness).toBe(1);
    expect(pinMaterial.roughness).toBeCloseTo(0.24);
    expect(pinMaterial.userData[PRESENTATION_MARKER]).toMatchObject({ finish: "tin_satin", presentationOnly: true });
    const boardMaterial = board.material as MeshPhysicalMaterial;
    expect(boardMaterial.clearcoat).toBeCloseTo(0.45);
    expect(boardMaterial.color.equals(boardColour)).toBe(true);
    expect(other.material).toBe(otherMaterial);
    expect(pin.geometry).toBe(geometry);
    expect(pin.name).toBe("pin");
    handle.dispose();
  });
});
