import { z } from "zod";

export const ECAD_MODEL_SCHEMA_VERSION = "btc-ecad-model/2.0" as const;

const nullableNumber = z.number().finite().nullable();

export const EcadComponentSchema = z.object({
  designator: z.string().min(1),
  value: z.string().nullable(),
  footprint: z.string().nullable(),
  face: z.enum(["front", "rear"]),
  x_mm: z.number().finite(),
  y_mm: z.number().finite(),
  rotation_deg: z.number().finite(),
  /** Axis-aligned envelope of the component's documented terminal lands. It is not a package body size. */
  footprint_width_mm: nullableNumber,
  footprint_height_mm: nullableNumber,
  extent_source: z.enum(["pads"]).nullable(),
  pad_count: z.number().int().nonnegative(),
  /** GLB node that carries this component, when the reconstruction produced a unique one. */
  node_name: z.string().nullable(),
  /** Set only when the source ECAD documents an extruded body; never inferred. */
  body_height_mm: nullableNumber,
  /** `source_model`: 3D model referenced by the design itself (archive or KiCad library), exported natively by KiCad. */
  representation: z.enum(["documented_volume", "flat_selectable_evidence", "library_compatible_package", "source_model"]).nullable(),
  height_basis: z.string().nullable(),
});
export type EcadComponent = z.infer<typeof EcadComponentSchema>;

/** Compact normalized design derived from the Inside the Circuit reader outputs. Units are millimetres, Y up. */
export const EcadModelSchema = z.object({
  schema_version: z.literal(ECAD_MODEL_SCHEMA_VERSION),
  format: z.enum(["kicad_pcb", "eagle_brd", "gerber_excellon", "altium_pcbdoc"]),
  reader: z.object({ id: z.string().min(1), version: z.string().min(1) }),
  units: z.literal("mm"),
  inputs: z.array(z.object({ name: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/u), bytes: z.number().int().nonnegative() })).min(1),
  board: z.object({
    outline_points: z.number().int().nonnegative(),
    cutout_count: z.number().int().nonnegative(),
    width_mm: nullableNumber,
    length_mm: nullableNumber,
    /** Documented thickness only. Null when the design does not state one. */
    thickness_mm: nullableNumber,
    thickness_source: z.enum(["native", "gbrjob"]).nullable(),
    /** Thickness used to draw the substrate and its basis ("illustrative" when no thickness is documented). */
    display_thickness_mm: nullableNumber,
    display_thickness_basis: z.string().nullable(),
  }),
  counts: z.record(z.string(), z.number().int().nonnegative()),
  components: z.array(EcadComponentSchema),
  warnings: z.array(z.object({ code: z.string(), detail: z.string() })),
  unsupported: z.array(z.string()),
  geometry: z.object({
    components_total: z.number().int().nonnegative(),
    documented_volumes: z.number().int().nonnegative(),
    flat_regions: z.number().int().nonnegative(),
    library_bodies: z.number().int().nonnegative(),
    /** Components whose own referenced 3D model was exported by KiCad. */
    source_models: z.number().int().nonnegative().default(0),
    /** Native KiCad export outcome; null on the ITC reader route. */
    native_export: z.object({
      kicad_version: z.string(),
      layers_exported: z.boolean(),
      models_available: z.number().int().nonnegative(),
      models_referenced: z.number().int().nonnegative(),
      documented_volumes_from_dimensions: z.number().int().nonnegative(),
      documented_volume_pending: z.number().int().nonnegative(),
    }).nullable().default(null),
    pending: z.array(z.object({ designator: z.string().nullable(), reason: z.string() })).max(200),
    surface_artwork: z.enum(["applied", "pending", "missing"]),
    local_library: z.string(),
  }),
});
export type EcadModel = z.infer<typeof EcadModelSchema>;

export const EcadReceiptSchema = z.object({
  schema_version: z.literal("btc-ecad-receipt/2.0"),
  reader: z.object({ id: z.string(), suite_version: z.string(), vendor_commit: z.string() }),
  input_format: z.string(),
  output: z.object({ glb_sha256: z.string().regex(/^[0-9a-f]{64}$/u), glb_bytes: z.number().int().positive() }),
  steps: z.array(z.object({ script: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/u), duration_ms: z.number() })),
  duration_ms: z.number(),
});
export type EcadReceipt = z.infer<typeof EcadReceiptSchema>;

/** Result of ITC `register-ecad.py`: a rigid registration of the ECAD design onto an existing GLB, or why none exists. */
export const EcadRegistrationSchema = z.object({
  status: z.enum(["verified", "ambiguous", "blocked"]),
  reason: z.string().nullable().optional(),
  policy: z.string().nullable().optional(),
  thickness: z.number().finite().nullable().optional(),
  fit: z.number().int().nonnegative().optional(),
  heldout: z.number().int().nonnegative().optional(),
  maxHeldoutErrorMm: z.number().finite().nullable().optional(),
  bindings: z.array(z.object({
    component: z.number().int().nonnegative(),
    node: z.number().int().nonnegative().optional(),
    nodes: z.array(z.number().int().nonnegative()).optional(),
    errorMm: z.number().finite(),
    independent: z.boolean().optional(),
    basis: z.string().optional(),
  }).passthrough()).default([]),
}).passthrough();
export type EcadRegistration = z.infer<typeof EcadRegistrationSchema>;
