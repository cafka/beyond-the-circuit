import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ViewerPresentationSchema, ViewerProjectionSchema, type ViewerPresentation, type ViewerProjection } from "@btc/shared";
import {
  attachPresentation,
  classifyWithItc,
  detectItcVisualRuntime,
  loadPresentationProfile,
} from "../src/catalog/application/postprocess";

// Requires the vendored ITC files: powershell -NoProfile -ExecutionPolicy Bypass -File packages\server\scripts\vendor-itc.ps1
const VENDOR_ROOT = resolve(import.meta.dirname, "../vendor/inside-the-circuit");
const runtime = () => detectItcVisualRuntime({ vendorRoot: VENDOR_ROOT, executablePath: "python", launcherArguments: [] });

/** JSON-only GLB: inspectGLB reads the node tree, primitive modes and accessor counts, not vertex data. */
function glb(nodes: Array<{ name: string; mesh?: number; children?: number[] }>, roots: number[]): Uint8Array {
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: roots }],
    nodes,
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [{ name: "grey", pbrMetallicRoughness: { baseColorFactor: [0.5, 0.5, 0.5, 1], metallicFactor: 0 } }],
    accessors: [{ count: 3, componentType: 5126, type: "VEC3" }, { count: 3, componentType: 5125, type: "SCALAR" }],
  });
  const body = Buffer.from(json, "utf8");
  const padded = Math.ceil(body.length / 4) * 4;
  const out = Buffer.alloc(20 + padded, 0x20);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(padded, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  body.copy(out, 20);
  return new Uint8Array(out);
}

function projection(checksum: string): ViewerProjection {
  return ViewerProjectionSchema.parse({
    schema_version: "1.0", catalog_entry_id: "entry-1", analysis_version_id: "analysis-1", geometry_record_id: "geometry-1", locale: "es",
    glb_artifact: { id: "artifact-1", checksum, media_type: "model/gltf-binary" },
    available_faces: ["front"], face_roots: { front: "root" }, accessory_roots: [], mappings: [], components: [], cards: [],
    coverage: {
      schema_version: "1.0",
      faces: {
        front: { face: "front", state: "partial", supported_region_ids: ["r"], unknown_region_ids: ["front-unknown"], evidence_ids: [] },
        rear: { face: "rear", state: "unavailable", supported_region_ids: [], unknown_region_ids: [], evidence_ids: [] },
      },
      components: { manifest_id: null, manifest_component_count: null, supported_component_ids: [], omitted_component_ids: [], unknown_component_ids: [] },
    },
  });
}

async function presentation(base: string): Promise<ViewerPresentation> {
  const profile = await loadPresentationProfile(await runtime());
  return ViewerPresentationSchema.parse({
    schema_version: "btc-presentation/1.0", base_glb_sha256: base,
    manifest_artifact: { id: "artifact-manifest", checksum: "b".repeat(64), media_type: "application/json" },
    provenance_id: "prov-1", profile_version: profile.version, presentation_only: true,
    finishes: { pcb_soldermask: profile.finishes.pcb_soldermask },
    materials: [{ finish: "pcb_soldermask", node_indices: [0], evidence: ["CAD assembly identifies substrate separately"] }],
    layers: [], lighting: profile.lighting, metal_environment: profile.environment, grain: null,
    verification: {
      graphics: { status: "not_available", reason: "no_additive_cad_source", method: null, source_locator: null, physical_meshes_unchanged: null },
      board_surfaces: { status: "not_available", reason: "no_design_candidate", registration: null, source_locator: null },
      materials: { status: "complete", classified: 1, unknown: 0, policy: "cad-semantic-materials/1" },
      base_glb_unchanged: true,
    },
  });
}

describe("visual post-processing (vendored ITC)", () => {
  it("merges the vendored finish profiles as appearance.mjs does, without per-board data", async () => {
    const profile = await loadPresentationProfile(await runtime());
    expect(profile.finishes.pcb_soldermask).toMatchObject({ metalness: 0, roughness: 0.42, clearcoat: 0.45, clearcoat_roughness: 0.28 });
    expect(profile.finishes.tin_satin).toMatchObject({ metalness: 1, roughness: 0.24, grain: true });
    expect(profile.finishes.source_metal?.metalness).toBeNull();
    expect(profile.metallic.has("tin_satin")).toBe(true);
    expect(profile.metallic.has("chip_package")).toBe(false);
    expect(profile.environment.panels.length).toBeGreaterThan(0);
    expect(JSON.stringify(profile)).not.toMatch(/glbSHA256|batches|partOverrides/u);
  });

  it("classifies materials by CAD hierarchy names with the verbatim ITC classifier", async () => {
    const bytes = glb([
      { name: "Assembly", children: [1, 2, 3] },
      { name: "Board", mesh: 0 },
      { name: "pins", mesh: 0 },
      { name: "mystery", mesh: 0 },
    ], [0]);
    const result = await classifyWithItc(await runtime(), bytes);
    const finish = (index: number) => result.classes.find((item) => item.nodeIndex === index)?.finish ?? null;
    expect(finish(1)).toBe("pcb_soldermask");
    expect(finish(2)).toBe("tin_satin");
    expect(finish(3)).toBeNull();
    expect(result.inventory.sourceHash).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("binds presentation only to the projected GLB checksum and rejects unverified layers", async () => {
    const glbSha = "a".repeat(64);
    const bound = attachPresentation(projection(glbSha), await presentation(glbSha));
    expect(bound.presentation?.base_glb_sha256).toBe(glbSha);
    const unchanged = attachPresentation(projection(glbSha), await presentation("c".repeat(64)));
    expect(unchanged.presentation).toBeUndefined();
    const foreignPresentation = await presentation("c".repeat(64));
    expect(() => ViewerProjectionSchema.parse({ ...projection(glbSha), presentation: { ...foreignPresentation } })).toThrow();

    const value = await presentation(glbSha);
    const layer = {
      artifact: { id: "artifact-layer", checksum: "d".repeat(64), media_type: "image/png" }, face: "front", kind: "silk",
      source_type: "step_graphics", source_locator: "https://example.org/board.step",
      corners: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], normal: [0, 1, 0], width_px: 16, height_px: 16, metalness: 0, roughness: 0.78,
    };
    expect(() => ViewerPresentationSchema.parse({ ...value, layers: [layer] })).toThrow(/verified frame/u);
    expect(ViewerPresentationSchema.parse({
      ...value, layers: [layer],
      verification: { ...value.verification, graphics: { status: "verified", reason: null, method: "additive-cad-graphics/1", source_locator: "https://example.org/board.step", physical_meshes_unchanged: 3 } },
    }).layers).toHaveLength(1);
  });
});
