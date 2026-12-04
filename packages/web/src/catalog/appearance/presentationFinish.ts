/*
 * Adapted from Inside the Circuit (MIT, https://github.com/cafka/inside-the-circuit-demo):
 * board-library/appearance.mjs, material-library.mjs and surface-finishes.mjs.
 * Presentation-only PBR finishes; the source hue is preserved and nothing here is evidence.
 */
import {
  Box3,
  Vector3,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  SRGBColorSpace,
  type Material,
  type Object3D,
  type Texture,
} from "three";
import { classifyMaterial, MATERIAL_POLICY } from "./materialClassifier";
import type { FinishParameters, MaterialPolicy } from "./types";

export const PRESENTATION_MARKER = "btcPresentation";

export interface PresentationSummary {
  readonly version: string;
  readonly classified: Readonly<Record<string, number>>;
  readonly unclassified: number;
}

export interface PresentationHandle {
  readonly summary: PresentationSummary;
  /** Disposes the replaced source materials. Cloned materials are disposed with the scene graph. */
  dispose(): void;
}

function clamp(value: number, min: number | undefined, max: number | undefined): number {
  return Math.min(max ?? 1, Math.max(min ?? 0, value));
}

function finish(source: MeshStandardMaterial, name: string, p: FinishParameters, envMap: Texture | null, version: string): MeshPhysicalMaterial {
  const material = new MeshPhysicalMaterial();
  MeshStandardMaterial.prototype.copy.call(material, source);
  material.defines = { STANDARD: "", PHYSICAL: "" };
  material.onBeforeCompile = source.onBeforeCompile;
  material.customProgramCacheKey = source.customProgramCacheKey;
  material.metalness = p.metalness;
  material.roughness = p.roughness;
  material.clearcoat = p.clearcoat;
  material.clearcoatRoughness = p.clearcoatRoughness;
  // Hue is kept; only lightness/saturation are bounded so black/white extremes read as materials.
  const hsl = { h: 0, s: 0, l: 0 };
  material.color.getHSL(hsl, SRGBColorSpace);
  const saturation = p.saturationMax === undefined ? hsl.s : Math.min(hsl.s, p.saturationMax);
  material.color.setHSL(hsl.h, saturation, clamp(hsl.l, p.lightness?.min, p.lightness?.max), SRGBColorSpace);
  if (envMap !== null) {
    material.envMap = envMap;
    material.envMapIntensity = p.envMapIntensity;
  }
  material.userData = { ...source.userData, [PRESENTATION_MARKER]: { finish: name, version, presentationOnly: true } };
  material.needsUpdate = true;
  return material;
}

/**
 * Geometric cue for the PCB substrate: materials owning the largest thin slab meshes. Uses only
 * mesh bounding boxes, so it works for any axis convention and any board.
 */
function findSlabMaterials(root: Object3D): Set<Material> {
  root.updateWorldMatrix(true, true);
  const box = new Box3();
  const size = new Vector3();
  const best = new Map<Material, number>();
  let top = 0;
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.isMesh !== true || Array.isArray(mesh.material)) return;
    box.setFromObject(mesh, false);
    if (box.isEmpty()) return;
    box.getSize(size);
    const dims = [size.x, size.y, size.z].sort((a, b) => a - b) as [number, number, number];
    if (dims[2] <= 0 || dims[0] / dims[2] > 0.1) return;
    const footprint = dims[1] * dims[2];
    if (footprint > (best.get(mesh.material) ?? 0)) best.set(mesh.material, footprint);
    if (footprint > top) top = footprint;
  });
  const slabs = new Set<Material>();
  for (const [material, footprint] of best) if (footprint >= top * 0.5) slabs.add(material);
  return slabs;
}

/**
 * Replaces classified MeshStandardMaterials of a loaded scene by presentation clones.
 * O(materials): each source material is classified and cloned once. Idempotent: clones carry a
 * marker and are skipped on later calls. Geometry, names and node identity are untouched.
 */
export function applyPresentationFinishes(
  root: Object3D,
  envMap: Texture | null,
  policy: MaterialPolicy = MATERIAL_POLICY,
): PresentationHandle {
  const cache = new Map<Material, Material>();
  const replaced = new Set<Material>();
  const classified: Record<string, number> = {};
  let unclassified = 0;
  const slabs = findSlabMaterials(root);

  const convert = (source: Material): Material => {
    const hit = cache.get(source);
    if (hit !== undefined) return hit;
    let result = source;
    if (source instanceof MeshStandardMaterial && source.userData[PRESENTATION_MARKER] === undefined) {
      const name = classifyMaterial(source, policy, { slab: slabs.has(source) });
      const parameters = name === null ? undefined : policy.finishes[name];
      if (name !== null && parameters !== undefined) {
        result = finish(source, name, parameters, envMap, policy.version);
        replaced.add(source);
        classified[name] = (classified[name] ?? 0) + 1;
      } else {
        unclassified += 1;
      }
    }
    cache.set(source, result);
    return result;
  };

  root.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.isMesh !== true) return;
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(convert) : convert(mesh.material);
  });

  return {
    summary: { version: policy.version, classified, unclassified },
    dispose() {
      // Textures stay alive: the clones still reference them and are disposed with the scene.
      for (const material of replaced) material.dispose();
      replaced.clear();
    },
  };
}
