import { z } from "zod";

/**
 * Optional presentation layer of a published viewer projection. It never replaces the validated GLB: it names
 * separate artifacts (surface textures, material manifest) bound to the GLB checksum, plus semantic finish classes.
 * Finishes are presentation classes, not measured material composition.
 */
export const PRESENTATION_SCHEMA_VERSION = "btc-presentation/1.0" as const;

const IdSchema = z.string().trim().min(1).max(200);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u, "Expected a lowercase SHA-256 checksum");
const FiniteSchema = z.number().finite();
const UnitSchema = z.number().finite().min(0).max(1);
const Vec3Schema = z.tuple([FiniteSchema, FiniteSchema, FiniteSchema]);
const FinishIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u, "Finish ids are lowercase identifiers");
const ShortTextSchema = z.string().trim().min(1).max(300);
const HttpsLocatorSchema = z.string().url().max(2_000).refine((value) => value.startsWith("https://"), "Expected an HTTPS locator");

export const PresentationFinishSchema = z.strictObject({
  /** null keeps the source metalness (finish classified from source PBR metalness). */
  metalness: UnitSchema.nullable(),
  roughness: UnitSchema,
  /** Linear RGB replacing the source colour; null keeps the source colour. */
  linear_color: z.tuple([UnitSchema, UnitSchema, UnitSchema]).nullable(),
  /** Multiplier on the source colour (ITC soldermask darkening); null leaves it. */
  color_scale: UnitSchema.nullable(),
  clearcoat: UnitSchema,
  clearcoat_roughness: UnitSchema,
  env_map_intensity: z.number().finite().min(0).max(4),
  /** Optical micro-grain (ITC metal-materials); never displaces geometry. */
  grain: z.boolean(),
});
export type PresentationFinish = z.infer<typeof PresentationFinishSchema>;

export const PresentationMaterialGroupSchema = z.strictObject({
  finish: FinishIdSchema,
  /** glTF node indices of the validated GLB (scene graph of the source file). */
  node_indices: z.array(z.number().int().nonnegative()).min(1).max(200_000),
  evidence: z.array(ShortTextSchema).max(8),
});
export type PresentationMaterialGroup = z.infer<typeof PresentationMaterialGroupSchema>;

export const PresentationImageArtifactSchema = z.strictObject({
  id: IdSchema,
  checksum: Sha256Schema,
  media_type: z.literal("image/png"),
});

export const PresentationLayerSchema = z.strictObject({
  artifact: PresentationImageArtifactSchema,
  face: z.enum(["front", "rear"]),
  kind: z.enum(["silk", "contacts"]),
  source_type: z.enum(["step_graphics", "ecad_design"]),
  source_locator: HttpsLocatorSchema,
  /** Quad corners in the world frame of the validated GLB (metres). UV (0,0),(1,0),(1,1),(0,1). */
  corners: z.tuple([Vec3Schema, Vec3Schema, Vec3Schema, Vec3Schema]),
  normal: Vec3Schema,
  width_px: z.number().int().positive().max(8_192),
  height_px: z.number().int().positive().max(8_192),
  metalness: UnitSchema,
  roughness: UnitSchema,
});
export type PresentationLayer = z.infer<typeof PresentationLayerSchema>;

export const PresentationLightingSchema = z.strictObject({
  exposure: z.number().finite().min(0.05).max(4),
  environment_intensity: z.number().finite().min(0).max(4),
  key_intensity: z.number().finite().min(0).max(10),
  key_direction: Vec3Schema,
  fill_intensity: z.number().finite().min(0).max(10),
  fill_direction: Vec3Schema,
  hemisphere_intensity: z.number().finite().min(0).max(10),
  metal_environment_intensity: z.number().finite().min(0).max(4),
});
export type PresentationLighting = z.infer<typeof PresentationLightingSchema>;

export const PresentationEnvironmentSchema = z.strictObject({
  background: z.number().finite().min(0).max(1),
  blur_radians: z.number().finite().min(0).max(1),
  face_size: z.number().int().min(16).max(1_024),
  intensity: z.number().finite().min(0).max(4),
  panels: z.array(z.strictObject({
    position: Vec3Schema,
    size: z.tuple([z.number().finite().positive(), z.number().finite().positive()]),
    radiance: z.number().finite().min(0).max(20),
  })).min(1).max(16),
});
export type PresentationEnvironment = z.infer<typeof PresentationEnvironmentSchema>;

export const PresentationGrainSchema = z.strictObject({
  size: z.number().int().min(8).max(512),
  tile_meters: z.number().finite().positive().max(1),
  roughness_amplitude: z.number().finite().min(0).max(0.5),
  roughness_range: z.tuple([UnitSchema, UnitSchema]),
  tone_amplitude: z.number().finite().min(0).max(0.5),
  bump_meters: z.number().finite().min(0).max(0.001),
  max_normal_slope: z.number().finite().min(0).max(1),
  seed: z.number().int().nonnegative(),
});
export type PresentationGrain = z.infer<typeof PresentationGrainSchema>;

const StepStatusSchema = z.enum(["verified", "not_needed", "not_available", "blocked"]);

export const PresentationVerificationSchema = z.strictObject({
  graphics: z.strictObject({
    status: StepStatusSchema,
    reason: ShortTextSchema.nullable(),
    method: ShortTextSchema.nullable(),
    source_locator: HttpsLocatorSchema.nullable(),
    physical_meshes_unchanged: z.number().int().nonnegative().nullable(),
  }),
  board_surfaces: z.strictObject({
    status: StepStatusSchema,
    reason: ShortTextSchema.nullable(),
    registration: ShortTextSchema.nullable(),
    source_locator: HttpsLocatorSchema.nullable(),
  }),
  materials: z.strictObject({
    status: z.enum(["complete", "partial", "none"]),
    classified: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
    policy: ShortTextSchema,
  }),
  /** The validated GLB bytes were hashed before and after the stage and did not change. */
  base_glb_unchanged: z.literal(true),
});
export type PresentationVerification = z.infer<typeof PresentationVerificationSchema>;

export const ViewerPresentationSchema = z.strictObject({
  schema_version: z.literal(PRESENTATION_SCHEMA_VERSION),
  base_glb_sha256: Sha256Schema,
  manifest_artifact: z.strictObject({ id: IdSchema, checksum: Sha256Schema, media_type: z.literal("application/json") }),
  provenance_id: IdSchema,
  profile_version: ShortTextSchema,
  presentation_only: z.literal(true),
  finishes: z.record(FinishIdSchema, PresentationFinishSchema),
  materials: z.array(PresentationMaterialGroupSchema).max(64),
  layers: z.array(PresentationLayerSchema).max(16),
  lighting: PresentationLightingSchema,
  metal_environment: PresentationEnvironmentSchema,
  grain: PresentationGrainSchema.nullable(),
  verification: PresentationVerificationSchema,
}).superRefine((presentation, ctx) => {
  const seen = new Set<number>();
  for (const group of presentation.materials) {
    if (presentation.finishes[group.finish] === undefined) {
      ctx.addIssue({ code: "custom", path: ["materials"], message: `Finish ${group.finish} is not defined` });
    }
    for (const index of group.node_indices) {
      if (seen.has(index)) ctx.addIssue({ code: "custom", path: ["materials"], message: `Node ${index} has two finishes` });
      seen.add(index);
    }
  }
  const textures = presentation.layers.map((layer) => layer.artifact.id);
  if (new Set(textures).size !== textures.length) {
    ctx.addIssue({ code: "custom", path: ["layers"], message: "Layer artifacts must be unique" });
  }
  if (presentation.layers.length > 0 && presentation.verification.graphics.status !== "verified"
      && presentation.verification.board_surfaces.status !== "verified") {
    ctx.addIssue({ code: "custom", path: ["layers"], message: "Surface layers require a verified frame" });
  }
});
export type ViewerPresentation = z.infer<typeof ViewerPresentationSchema>;
