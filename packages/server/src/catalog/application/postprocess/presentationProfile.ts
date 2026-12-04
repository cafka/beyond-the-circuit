import { z } from "zod";
import type {
  PresentationEnvironment,
  PresentationFinish,
  PresentationGrain,
  PresentationLighting,
} from "@btc/shared";
import { readVendoredJson, type ItcVisualRuntime } from "./itcVisualRuntime";

/*
 * Finish tables, lighting and metal studio read as data from the vendored ITC profiles and merged in the order used
 * by board-library/appearance.mjs: cad-viewer metal profile, then the polished profile, then visual-profile.json,
 * with material-library.json `soldermask_satin` for the substrate. Per-board members of the metal profiles
 * (glbSHA256, batches, partOverrides, reviewedSurfaces) are not read.
 */

const Vec3 = z.tuple([z.number(), z.number(), z.number()]);
const MetalFinish = z.object({
  metalness: z.number().optional(),
  roughness: z.number().optional(),
  linearColor: Vec3.optional(),
  grain: z.boolean().optional(),
});
const Panel = z.object({ position: Vec3, size: z.tuple([z.number(), z.number()]), radiance: z.number() });
const MetalEnvironment = z.object({
  faceSize: z.number().optional(),
  blurRadians: z.number().optional(),
  intensity: z.number().optional(),
  background: z.number().optional(),
  panels: z.array(Panel).optional(),
});
const MetalGrain = z.object({
  size: z.number().optional(),
  tileMeters: z.number().optional(),
  roughnessAmplitude: z.number().optional(),
  roughnessRange: z.tuple([z.number(), z.number()]).optional(),
  toneAmplitude: z.number().optional(),
  bumpMeters: z.number().optional(),
  maxNormalSlope: z.number().optional(),
  seed: z.number().optional(),
});
const MetalProfile = z.object({
  version: z.string(),
  finishes: z.record(z.string(), MetalFinish),
  environment: MetalEnvironment.optional(),
  grain: MetalGrain.optional(),
});
const VisualFinish = z.object({
  metalness: z.number().optional(),
  roughness: z.number().optional(),
  linearColor: Vec3.optional(),
  environmentIntensity: z.number().optional(),
  clearcoat: z.number().optional(),
  clearcoatRoughness: z.number().optional(),
  colorScale: z.number().optional(),
});
const VisualProfile = z.object({
  version: z.string(),
  exposure: z.number(),
  environmentIntensity: z.number(),
  keyIntensity: z.number(),
  keyDirection: Vec3,
  fillDirection: Vec3,
  fillIntensity: z.number(),
  hemisphereIntensity: z.number(),
  metalEnvironmentIntensity: z.number(),
  metalEnvironment: MetalEnvironment,
  finishes: z.record(z.string(), VisualFinish),
});
const MaterialLibrary = z.object({
  version: z.string(),
  finishes: z.object({
    soldermask_satin: z.object({
      metalness: z.number(), roughness: z.number(), clearcoat: z.number(), clearcoatRoughness: z.number(), envMapIntensity: z.number(),
    }),
  }).passthrough(),
});

export interface PresentationProfile {
  readonly version: string;
  readonly finishes: Record<string, PresentationFinish>;
  readonly lighting: PresentationLighting;
  readonly environment: PresentationEnvironment;
  readonly grain: PresentationGrain;
  /** Finish ids that mean a metallic presentation class. */
  readonly metallic: ReadonlySet<string>;
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

export async function loadPresentationProfile(runtime: ItcVisualRuntime): Promise<PresentationProfile> {
  const base = await readVendoredJson(runtime, "cad-viewer/metal-profile.json", MetalProfile);
  const polished = await readVendoredJson(runtime, "cad-viewer/metal-polished-profile.json", MetalProfile);
  const visual = await readVendoredJson(runtime, "board-library/visual-profile.json", VisualProfile);
  const library = await readVendoredJson(runtime, "board-library/material-library.json", MaterialLibrary);

  const names = new Set([...Object.keys(base.finishes), ...Object.keys(polished.finishes), ...Object.keys(visual.finishes)]);
  const finishes: Record<string, PresentationFinish> = {};
  const metallic = new Set<string>();
  for (const name of names) {
    const metal = { ...base.finishes[name], ...polished.finishes[name] };
    const refine = visual.finishes[name] ?? {};
    // source_metal keeps the source metalness (it is classified from source PBR metalness >= 0.5).
    const metalness = refine.metalness ?? metal.metalness ?? (name === "source_metal" ? null : 0);
    const isMetal = metalness === null || metalness >= 0.5;
    if (isMetal) metallic.add(name);
    finishes[name] = {
      metalness: metalness === null ? null : clamp01(metalness),
      roughness: clamp01(refine.roughness ?? metal.roughness ?? 0.6),
      linear_color: (refine.linearColor ?? metal.linearColor ?? null) as PresentationFinish["linear_color"],
      // colorScale in visual-profile.json only applies to migrated ITC batches; never here.
      color_scale: null,
      clearcoat: clamp01(refine.clearcoat ?? 0),
      clearcoat_roughness: clamp01(refine.clearcoatRoughness ?? 0.5),
      env_map_intensity: isMetal ? (refine.environmentIntensity ?? visual.metalEnvironmentIntensity) : visual.environmentIntensity,
      grain: metal.grain === true,
    };
  }
  const mask = library.finishes.soldermask_satin;
  finishes.pcb_soldermask = {
    metalness: mask.metalness, roughness: mask.roughness, linear_color: null, color_scale: null,
    clearcoat: mask.clearcoat, clearcoat_roughness: mask.clearcoatRoughness, env_map_intensity: mask.envMapIntensity, grain: false,
  };
  metallic.delete("pcb_soldermask");

  const environment = { ...base.environment, ...polished.environment, ...visual.metalEnvironment };
  const grain = { ...base.grain, ...polished.grain };
  if (environment.panels === undefined || environment.faceSize === undefined) throw new Error("metal_environment_incomplete");
  return {
    version: `${visual.version}+${polished.version}+${library.version}`,
    finishes,
    metallic,
    lighting: {
      exposure: visual.exposure,
      environment_intensity: visual.environmentIntensity,
      key_intensity: visual.keyIntensity,
      key_direction: visual.keyDirection,
      fill_intensity: visual.fillIntensity,
      fill_direction: visual.fillDirection,
      hemisphere_intensity: visual.hemisphereIntensity,
      metal_environment_intensity: visual.metalEnvironmentIntensity,
    },
    environment: {
      background: environment.background ?? 0.26,
      blur_radians: environment.blurRadians ?? 0.025,
      face_size: environment.faceSize,
      intensity: environment.intensity ?? 1,
      panels: environment.panels.map((panel) => ({ position: panel.position, size: panel.size, radiance: panel.radiance })),
    },
    grain: {
      size: grain.size ?? 128,
      tile_meters: grain.tileMeters ?? 0.002,
      roughness_amplitude: grain.roughnessAmplitude ?? 0.015,
      roughness_range: grain.roughnessRange ?? [0.22, 0.45],
      tone_amplitude: grain.toneAmplitude ?? 0.004,
      bump_meters: grain.bumpMeters ?? 0.0000002,
      max_normal_slope: grain.maxNormalSlope ?? 0.018,
      seed: grain.seed ?? 271205,
    },
  };
}
