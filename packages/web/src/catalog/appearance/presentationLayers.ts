/*
 * Ported from Inside the Circuit (MIT, Copyright (c) 2026 cafka and Inside the Circuit contributors,
 * https://github.com/cafka/inside-the-circuit-demo, commit 18c0dda52ce54ea7f2ba1950ca0b662f4d7b4a82):
 * board-library/appearance.mjs and material-library.mjs (semantic finishes, satin soldermask),
 * board-library/surface-markings.mjs (verified surface layers) and cad-viewer/metal-materials.mjs
 * (metal studio, optical micro-grain). Presentation only: no geometry, transform, name or selection change.
 * Finish parameters come from the server presentation manifest; nothing here is keyed on a board.
 */
import {
  BufferGeometry,
  DataTexture,
  Float32BufferAttribute,
  Group,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearSRGBColorSpace,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  RGBAFormat,
  RepeatWrapping,
  SRGBColorSpace,
  Texture,
  Vector3,
  type Material,
  type Object3D,
} from "three";
import type { PresentationFinish, PresentationGrain, PresentationLayer, ViewerPresentation } from "@btc/shared";
import { PRESENTATION_MARKER } from "./presentationFinish";
import type { EnvironmentProfile } from "./types";

/** glTF node index stored on loaded objects by the viewer runtime (GLTFLoader parser associations). */
export const GLTF_NODE_INDEX_KEY = "btcGltfNodeIndex";

export interface ManifestMaterialHandle {
  readonly applied: Readonly<Record<string, number>>;
  readonly missingNodes: number;
  dispose(): void;
}

export function metalEnvironmentProfile(presentation: ViewerPresentation): EnvironmentProfile {
  const environment = presentation.metal_environment;
  return {
    faceSize: environment.face_size,
    blurRadians: environment.blur_radians,
    background: environment.background,
    sceneIntensity: presentation.lighting.environment_intensity,
    exposure: presentation.lighting.exposure,
    panels: environment.panels.map((panel) => ({ position: panel.position, size: panel.size, radiance: panel.radiance })),
  };
}

/** metal-materials.mjs microGrain: bounded deterministic neutral micro-variation. */
function microGrain(grain: PresentationGrain): DataTexture {
  const size = grain.size;
  const data = new Uint8Array(size * size * 4);
  let seed = grain.seed;
  for (let i = 0; i < size * size; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const value = 128 + (seed >>> 25);
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = value;
    data[i * 4 + 3] = 255;
  }
  const texture = new DataTexture(data, size, size, RGBAFormat);
  texture.name = "Shared neutral metal grain";
  texture.colorSpace = NoColorSpace;
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

/** metal-materials.mjs addGrain: triplanar roughness/tone and a tiny fragment-normal bump; no displacement. */
function addGrain(material: MeshPhysicalMaterial, texture: Texture, grain: PresentationGrain, version: string): void {
  const [roughnessMin, roughnessMax] = grain.roughness_range;
  material.onBeforeCompile = (shader: Parameters<Material["onBeforeCompile"]>[0]) => {
    shader.uniforms.itcGrain = { value: texture };
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vCadPosition;\nvarying vec3 vCadNormal;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvCadPosition = position;\nvCadNormal = normal;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>
      uniform sampler2D itcGrain;
      varying vec3 vCadPosition;
      varying vec3 vCadNormal;
      float cadGrain() {
        vec3 w = abs(normalize(vCadNormal)); w *= w; w /= max(w.x + w.y + w.z, 0.0001);
        vec3 p = vCadPosition / ${grain.tile_meters.toFixed(6)};
        float n = dot(w, vec3(texture2D(itcGrain,p.yz).r,texture2D(itcGrain,p.zx).r,texture2D(itcGrain,p.xy).r));
        return (n - 0.75) * 4.0;
      }`)
      .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>
        float fineGrain = clamp(cadGrain(), -1.0, 1.0);
        roughnessFactor = clamp(roughnessFactor + fineGrain * ${grain.roughness_amplitude.toFixed(6)}, ${roughnessMin.toFixed(4)}, ${roughnessMax.toFixed(4)});
        diffuseColor.rgb *= 1.0 + fineGrain * ${grain.tone_amplitude.toFixed(6)};`)
      .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
        vec3 dx = dFdx(-vViewPosition), dy = dFdy(-vViewPosition);
        vec3 r1 = cross(dy,normal), r2 = cross(normal,dx);
        float determinant = dot(dx,r1);
        float opticalHeight = fineGrain * ${grain.bump_meters.toFixed(9)};
        vec3 slope = sign(determinant) * (dFdx(opticalHeight)*r1 + dFdy(opticalHeight)*r2) / max(abs(determinant),1e-12);
        slope *= min(1.0, ${grain.max_normal_slope.toFixed(6)} / max(length(slope),1e-6));
        normal = normalize(normal-slope);`);
  };
  material.customProgramCacheKey = () => `${version}/grain`;
}

function finishMaterial(
  source: MeshStandardMaterial,
  name: string,
  finish: PresentationFinish,
  envMap: Texture | null,
  grain: { texture: Texture; profile: PresentationGrain } | null,
  version: string,
): MeshPhysicalMaterial {
  const material = new MeshPhysicalMaterial();
  MeshStandardMaterial.prototype.copy.call(material, source);
  material.defines = { STANDARD: "", PHYSICAL: "" };
  material.name = `${name} · ${source.name}`;
  if (finish.metalness !== null) material.metalness = finish.metalness;
  material.roughness = finish.roughness;
  if (finish.linear_color !== null) material.color.setRGB(finish.linear_color[0], finish.linear_color[1], finish.linear_color[2], LinearSRGBColorSpace);
  if (finish.color_scale !== null) material.color.multiplyScalar(finish.color_scale);
  material.clearcoat = finish.clearcoat;
  material.clearcoatRoughness = finish.clearcoat_roughness;
  if (envMap !== null && material.metalness >= 0.5) material.envMap = envMap;
  material.envMapIntensity = finish.env_map_intensity;
  if (finish.grain && grain !== null && material.metalness >= 0.5) addGrain(material, grain.texture, grain.profile, version);
  material.userData = { ...source.userData, [PRESENTATION_MARKER]: { finish: name, version, presentationOnly: true, source: "manifest" } };
  material.needsUpdate = true;
  return material;
}

/** Meshes owned by one glTF node: the node itself and its primitive children, never a nested glTF node. */
function ownedMeshes(node: Object3D): Mesh[] {
  const meshes: Mesh[] = [];
  const visit = (object: Object3D, root: boolean): void => {
    if (!root && object.userData[GLTF_NODE_INDEX_KEY] !== undefined) return;
    if ((object as Mesh).isMesh === true) meshes.push(object as Mesh);
    for (const child of object.children) visit(child, false);
  };
  visit(node, true);
  return meshes;
}

/**
 * Applies the manifest's semantic finishes by glTF node index. Nodes the manifest does not list keep their material
 * (the generic fallback finishing may still apply to them). Materials are cloned once per (source, finish).
 */
export function applyManifestMaterials(root: Object3D, presentation: ViewerPresentation, envMap: Texture | null): ManifestMaterialHandle {
  const byIndex = new Map<number, Object3D>();
  root.traverse((object) => {
    const index = object.userData[GLTF_NODE_INDEX_KEY];
    if (typeof index === "number" && !byIndex.has(index)) byIndex.set(index, object);
  });
  const needsGrain = presentation.grain !== null && presentation.materials.some((group) => presentation.finishes[group.finish]?.grain === true);
  const grain = needsGrain && presentation.grain !== null ? { texture: microGrain(presentation.grain), profile: presentation.grain } : null;
  const cache = new Map<string, Material>();
  const ids = new Map<Material, number>();
  const replaced = new Set<Material>();
  const applied: Record<string, number> = {};
  let missingNodes = 0;
  for (const group of presentation.materials) {
    const finish = presentation.finishes[group.finish];
    if (finish === undefined) continue;
    for (const index of group.node_indices) {
      const node = byIndex.get(index);
      if (node === undefined) { missingNodes += 1; continue; }
      for (const mesh of ownedMeshes(node)) {
        const convert = (source: Material): Material => {
          if (!(source instanceof MeshStandardMaterial) || source.userData[PRESENTATION_MARKER] !== undefined) return source;
          if (!ids.has(source)) ids.set(source, ids.size);
          const key = `${ids.get(source)}:${group.finish}`;
          let result = cache.get(key);
          if (result === undefined) {
            result = finishMaterial(source, group.finish, finish, envMap, grain, presentation.profile_version);
            cache.set(key, result);
            replaced.add(source);
          }
          return result;
        };
        mesh.material = Array.isArray(mesh.material) ? mesh.material.map(convert) : convert(mesh.material);
        if (group.finish === "pcb_soldermask") mesh.receiveShadow = true;
      }
      applied[group.finish] = (applied[group.finish] ?? 0) + 1;
    }
  }
  return {
    applied,
    missingNodes,
    dispose() {
      grain?.texture.dispose();
      // Sources that are still used by unlisted meshes stay alive until the scene graph is disposed.
      const inUse = new Set<Material>();
      root.traverse((object) => {
        const material = (object as Mesh).material;
        if (material === undefined) return;
        for (const item of Array.isArray(material) ? material : [material]) inUse.add(item);
      });
      for (const material of replaced) if (!inUse.has(material)) material.dispose();
      replaced.clear();
    },
  };
}

export interface PresentationLayersHandle {
  readonly object: Group;
  readonly layers: number;
  dispose(): void;
}

async function fetchLayer(layer: PresentationLayer, fetcher: typeof fetch, signal: AbortSignal, digest: (bytes: ArrayBuffer) => Promise<string>): Promise<ArrayBuffer> {
  if (!/^[A-Za-z0-9._~-]{1,200}$/u.test(layer.artifact.id)) throw new Error("invalid_layer_artifact_id");
  const response = await fetcher(`/api/artifacts/${encodeURIComponent(layer.artifact.id)}`, {
    method: "GET", headers: { accept: "image/png" }, credentials: "same-origin", mode: "same-origin",
    redirect: "error", referrerPolicy: "no-referrer", signal,
  });
  if (!response.ok) throw new Error("layer_unavailable");
  if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "image/png") throw new Error("layer_media_invalid");
  const bytes = await response.arrayBuffer();
  if (await digest(bytes) !== layer.artifact.checksum) throw new Error("layer_checksum_mismatch");
  return bytes;
}

/**
 * surface-markings.mjs: each verified layer is a textured quad in the GLB world frame (corners from the manifest),
 * drawn over the board with a polygon offset. Layers are not raycast targets, so selection is unchanged.
 * Any failure rejects every layer (the caller keeps the model without them).
 */
export async function loadPresentationLayers(
  presentation: ViewerPresentation,
  options: { fetcher: typeof fetch; signal: AbortSignal; digest: (bytes: ArrayBuffer) => Promise<string>; maxAnisotropy: number },
): Promise<PresentationLayersHandle | null> {
  if (presentation.layers.length === 0) return null;
  if (typeof createImageBitmap !== "function") throw new Error("image_decoding_unavailable");
  const object = new Group();
  object.name = "btc-presentation-layers";
  const resources: Array<{ texture: Texture; bitmap: ImageBitmap; geometry: BufferGeometry; material: Material }> = [];
  const release = (): void => {
    for (const item of resources) { item.texture.dispose(); item.bitmap.close(); item.geometry.dispose(); item.material.dispose(); }
    resources.length = 0;
  };
  try {
    for (const layer of presentation.layers) {
      const bytes = await fetchLayer(layer, options.fetcher, options.signal, options.digest);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }), { imageOrientation: "flipY", premultiplyAlpha: "none" });
      const texture = new Texture(bitmap);
      texture.colorSpace = SRGBColorSpace;
      texture.flipY = false;
      texture.generateMipmaps = true;
      texture.minFilter = LinearMipmapLinearFilter;
      texture.anisotropy = Math.max(1, Math.min(4, options.maxAnisotropy));
      texture.needsUpdate = true;
      const geometry = new BufferGeometry();
      const points = layer.corners.map((corner) => new Vector3(corner[0], corner[1], corner[2]));
      const normal = new Vector3(layer.normal[0], layer.normal[1], layer.normal[2]);
      geometry.setAttribute("position", new Float32BufferAttribute(layer.corners.flat(), 3));
      geometry.setAttribute("uv", new Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
      const facing = points[1]!.clone().sub(points[0]!).cross(points[2]!.clone().sub(points[0]!)).dot(normal);
      geometry.setIndex(facing > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]);
      geometry.computeVertexNormals();
      const material = new MeshStandardMaterial({
        map: texture, metalness: layer.metalness, roughness: layer.roughness, transparent: false,
        alphaTest: 0.2, alphaToCoverage: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      });
      material.userData = { [PRESENTATION_MARKER]: { finish: `layer_${layer.kind}`, presentationOnly: true, source: "manifest" } };
      const mesh = new Mesh(geometry, material);
      mesh.name = `presentation-${layer.face}-${layer.kind}`;
      mesh.raycast = () => {};
      mesh.renderOrder = 1;
      object.add(mesh);
      resources.push({ texture, bitmap, geometry, material });
    }
  } catch (error) {
    release();
    throw error;
  }
  return {
    object,
    layers: resources.length,
    dispose() {
      object.removeFromParent();
      release();
    },
  };
}
