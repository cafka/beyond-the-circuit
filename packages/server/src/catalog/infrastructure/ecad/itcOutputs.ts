import { z } from "zod";
import { gltfNodeIndexReference } from "@btc/shared";
import {
  ECAD_MODEL_SCHEMA_VERSION,
  EcadModelSchema,
  type EcadComponent,
  type EcadModel,
  type EcadRegistration,
} from "./ecadModel";

/**
 * Typed readers for the JSON files the vendored Inside the Circuit scripts write, and the mapping from those files
 * to the normalized ECAD model. Pure functions: no process, file or network access. The schemas accept extra fields
 * because the ITC outputs carry large native records that this server does not use.
 */

const point = z.array(z.number().finite()).min(2);
const nullableString = z.string().nullable().optional();

export const ItcGeometrySchema = z.object({
  sourceFormat: z.enum(["eagle_xml", "kicad_pcb", "altium_pcbdoc", "gerber_excellon"]),
  outline: z.array(point).min(3),
  cutouts: z.array(z.array(point)).default([]),
  drillSlots: z.array(z.unknown()).default([]),
  components: z.array(z.object({
    index: z.number().int().nonnegative(),
    designator: nullableString,
    description: nullableString,
    value: nullableString,
    footprint: nullableString,
    side: nullableString,
    center: point,
    rotation: z.number().finite().nullable().optional(),
  }).passthrough()).default([]),
  pads: z.array(z.object({
    component: z.number().int().nullable().optional(),
    center: point,
    size: z.array(z.number().finite()).optional(),
    rotation: z.number().finite().nullable().optional(),
    hole: z.number().finite().nullable().optional(),
  }).passthrough()).default([]),
  thicknessMm: z.number().finite().nullable().optional(),
  thicknessBasis: nullableString,
  omissions: z.array(z.string()).default([]),
}).passthrough();
export type ItcGeometry = z.infer<typeof ItcGeometrySchema>;

export const ItcReaderReportSchema = z.object({
  reader: z.string(),
  format: z.string(),
  counts: z.record(z.string(), z.number().int().nonnegative()),
  omissions: z.array(z.string()).default([]),
}).passthrough();
export type ItcReaderReport = z.infer<typeof ItcReaderReportSchema>;

export const ItcBaseReportSchema = z.object({
  dimensionEvidence: z.object({
    displayThicknessMm: z.number().finite().positive(),
    measuredThicknessMm: z.number().finite().positive().nullable(),
    status: z.string(),
    policy: z.string().optional(),
  }).passthrough(),
  sourceArtwork: z.object({ status: z.string() }).passthrough().optional(),
  limitations: z.array(z.string()).default([]),
}).passthrough();
export type ItcBaseReport = z.infer<typeof ItcBaseReportSchema>;

export const ItcRegionsSchema = z.object({
  sourceSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  outputSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  volumes: z.number().int().nonnegative(),
  flatRegions: z.number().int().nonnegative(),
  components: z.array(z.object({
    component: z.number().int().nonnegative(),
    designator: nullableString,
    status: z.string(),
    reason: z.string().optional(),
    basis: z.string().optional(),
    dimensionEvidence: z.object({ heightMm: z.number().finite().nullable().optional(), heightBasis: z.string().optional() }).passthrough().optional(),
  }).passthrough()).default([]),
}).passthrough();
export type ItcRegions = z.infer<typeof ItcRegionsSchema>;

export const ItcLocalReportSchema = z.object({
  status: z.string().optional(),
  reason: z.string().optional(),
  matched: z.number().int().nonnegative().optional(),
  components: z.array(z.object({ designator: nullableString, status: z.string() }).passthrough()).default([]),
}).passthrough();
export type ItcLocalReport = z.infer<typeof ItcLocalReportSchema>;

export const ItcAssemblySchema = z.object({
  assembled: z.number().int().nonnegative(),
  sourceSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  outputSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  outputFile: z.string(),
  components: z.array(z.object({ designator: nullableString, status: z.string(), reason: z.string().optional() }).passthrough()).default([]),
}).passthrough();
export type ItcAssembly = z.infer<typeof ItcAssemblySchema>;

const FORMAT_MAP = { eagle_xml: "eagle_brd", kicad_pcb: "kicad_pcb", altium_pcbdoc: "altium_pcbdoc", gerber_excellon: "gerber_excellon" } as const;
const round = (value: number): number => Math.round(value * 1000) / 1000;

function padEnvelope(geometry: ItcGeometry, index: number): { width: number; height: number; count: number } | null {
  let count = 0;
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const pad of geometry.pads) {
    if (pad.component !== index) continue;
    count += 1;
    const [w, h] = pad.size ?? [];
    if (w === undefined || h === undefined || !(w > 0) || !(h > 0)) continue;
    const angle = ((pad.rotation ?? 0) * Math.PI) / 180;
    const cos = Math.cos(angle); const sin = Math.sin(angle);
    for (const [dx, dy] of [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]] as const) {
      const x = pad.center[0]! + dx * cos - dy * sin;
      const y = pad.center[1]! + dx * sin + dy * cos;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
  }
  if (count === 0) return null;
  return Number.isFinite(minX) ? { width: maxX - minX, height: maxY - minY, count } : { width: Number.NaN, height: Number.NaN, count };
}

export interface BuildEcadModelInput {
  readonly geometry: ItcGeometry;
  /** Null when only the design was read (registration onto an existing GLB): no substrate or counts are claimed. */
  readonly readerReport: ItcReaderReport | null;
  readonly base: ItcBaseReport | null;
  readonly regions: ItcRegions | null;
  readonly local: ItcLocalReport | null;
  readonly assembly: ItcAssembly | null;
  readonly inputs: ReadonlyArray<{ readonly name: string; readonly sha256: string; readonly bytes: number }>;
  readonly reader: { readonly id: string; readonly version: string };
  /** Unique GLB node by designator, from the wrapped GLB. */
  readonly nodeByDesignator: ReadonlyMap<string, { readonly nodeName: string; readonly face: "front" | "rear" }>;
  readonly surfaceArtwork: "applied" | "pending" | "missing";
  /** Native KiCad route: designators whose own referenced 3D model was exported. */
  readonly nativeModels?: ReadonlySet<string>;
  /** physical-recovery.py bodies (documented dimensions) and pending count. */
  readonly physical?: {
    readonly bodies: ReadonlyArray<{ readonly designator: string; readonly heightMm: number | null; readonly basis: string }>;
    readonly pending: number;
  } | null;
  readonly nativeExport?: { readonly kicadVersion: string; readonly layersExported: boolean; readonly modelsAvailable: number; readonly modelsReferenced: number } | null;
}

export function buildEcadModel(input: BuildEcadModelInput): EcadModel {
  const { geometry, base } = input;
  const warnings: Array<{ code: string; detail: string }> = [];
  const xs = geometry.outline.map((p) => p[0]!);
  const ys = geometry.outline.map((p) => p[1]!);
  const width = Math.max(...xs) - Math.min(...xs);
  const length = Math.max(...ys) - Math.min(...ys);

  const designatorCount = new Map<string, number>();
  for (const component of geometry.components) {
    if (typeof component.designator === "string" && component.designator.trim().length > 0) {
      designatorCount.set(component.designator, (designatorCount.get(component.designator) ?? 0) + 1);
    }
  }
  const regionByIndex = new Map((input.regions?.components ?? []).map((row) => [row.component, row] as const));
  const libraryDesignators = new Set((input.assembly?.components ?? []).filter((row) => row.status === "assembled").map((row) => row.designator));
  const physicalByDesignator = new Map((input.physical?.bodies ?? []).map((body) => [body.designator, body] as const));

  const components: EcadComponent[] = [];
  let withoutFace = 0;
  let duplicated = 0;
  let unnamed = 0;
  for (const source of geometry.components) {
    const designator = typeof source.designator === "string" ? source.designator.trim() : "";
    if (designator.length === 0) { unnamed += 1; continue; }
    if ((designatorCount.get(source.designator as string) ?? 0) !== 1) { duplicated += 1; continue; }
    const face = source.side === "TOP" ? "front" : source.side === "BOTTOM" ? "rear" : null;
    if (face === null) { withoutFace += 1; continue; }
    const envelope = padEnvelope(geometry, source.index);
    const region = regionByIndex.get(source.index);
    const mapped = input.nodeByDesignator.get(designator);
    const library = libraryDesignators.has(designator);
    const physical = physicalByDesignator.get(designator);
    const sourceModel = input.nativeModels?.has(designator) === true;
    // physical-recovery replaces a flat region with a documented-dimension body; it takes precedence over the region.
    const volumeHeight = physical !== undefined ? physical.heightMm
      : region?.status === "simplified_volume" ? region.dimensionEvidence?.heightMm ?? null : null;
    const representation = library ? "library_compatible_package" as const
      : physical !== undefined || region?.status === "simplified_volume" ? "documented_volume" as const
      : sourceModel ? "source_model" as const
      : region?.status === "flat_selectable_region" ? "flat_selectable_evidence" as const
      : null;
    components.push({
      designator,
      value: source.value ?? source.description ?? null,
      footprint: source.footprint ?? null,
      face,
      x_mm: source.center[0]!,
      y_mm: source.center[1]!,
      rotation_deg: source.rotation ?? 0,
      footprint_width_mm: envelope !== null && Number.isFinite(envelope.width) ? round(envelope.width) : null,
      footprint_height_mm: envelope !== null && Number.isFinite(envelope.height) ? round(envelope.height) : null,
      extent_source: envelope !== null && Number.isFinite(envelope.width) ? "pads" : null,
      pad_count: envelope?.count ?? 0,
      node_name: mapped !== undefined && mapped.face === face ? mapped.nodeName : null,
      body_height_mm: volumeHeight !== null && volumeHeight > 0 ? volumeHeight : null,
      representation,
      height_basis: library ? "library_package_representative_not_measured"
        : physical !== undefined ? physical.basis
        : region?.status === "simplified_volume" ? region.dimensionEvidence?.heightBasis ?? null
        : sourceModel ? "design_referenced_3d_model_not_measured"
        : region?.status === "flat_selectable_region" ? "unknown_flat_contour" : null,
    });
  }
  if (unnamed > 0) warnings.push({ code: "components_without_designator", detail: `${unnamed} component(s) have no designator and are not selectable.` });
  if (duplicated > 0) warnings.push({ code: "duplicate_designators_skipped", detail: `${duplicated} component(s) share a designator with another and are not mapped.` });
  if (withoutFace > 0) warnings.push({ code: "components_without_physical_side", detail: `${withoutFace} component(s) have no documented side and are not mapped.` });
  for (const text of new Set([...(input.readerReport?.omissions ?? []), ...geometry.omissions])) warnings.push({ code: "reader_omission", detail: text.slice(0, 300) });
  for (const text of base?.limitations ?? []) if (!geometry.omissions.includes(text)) warnings.push({ code: "base_limitation", detail: text.slice(0, 300) });

  const pending = (input.regions?.components ?? [])
    .filter((row) => row.status === "pending" && !physicalByDesignator.has(row.designator ?? ""))
    .slice(0, 200)
    .map((row) => ({ designator: row.designator ?? null, reason: (row.reason ?? "pending").slice(0, 120) }));
  const unsupported: string[] = [];
  if (input.surfaceArtwork !== "applied") unsupported.push("surface_artwork");
  if (input.local === null || input.local.status === "unavailable") unsupported.push("library_component_bodies");
  if (geometry.sourceFormat === "gerber_excellon") unsupported.push("component_identity");

  const drills = geometry.pads.filter((pad) => (pad.hole ?? 0) > 0).length + geometry.drillSlots.length;
  const evidence = base?.dimensionEvidence ?? null;
  return EcadModelSchema.parse({
    schema_version: ECAD_MODEL_SCHEMA_VERSION,
    format: FORMAT_MAP[geometry.sourceFormat],
    reader: input.reader,
    units: "mm",
    inputs: input.inputs,
    board: {
      outline_points: geometry.outline.length,
      cutout_count: geometry.cutouts.length,
      width_mm: round(width),
      length_mm: round(length),
      thickness_mm: evidence?.measuredThicknessMm ?? null,
      thickness_source: evidence?.measuredThicknessMm === undefined || evidence.measuredThicknessMm === null ? null : "native",
      display_thickness_mm: evidence?.displayThicknessMm ?? null,
      display_thickness_basis: evidence?.status ?? null,
    },
    counts: { ...(input.readerReport?.counts ?? { components: geometry.components.length, pads: geometry.pads.length }), drills },
    components,
    warnings: warnings.slice(0, 60),
    unsupported,
    geometry: {
      components_total: geometry.components.length,
      documented_volumes: components.filter((component) => component.representation === "documented_volume").length,
      flat_regions: components.filter((component) => component.representation === "flat_selectable_evidence").length,
      library_bodies: components.filter((component) => component.representation === "library_compatible_package").length,
      source_models: components.filter((component) => component.representation === "source_model").length,
      native_export: input.nativeExport == null ? null : {
        kicad_version: input.nativeExport.kicadVersion,
        layers_exported: input.nativeExport.layersExported,
        models_available: input.nativeExport.modelsAvailable,
        models_referenced: input.nativeExport.modelsReferenced,
        documented_volumes_from_dimensions: input.physical?.bodies.length ?? 0,
        documented_volume_pending: input.physical?.pending ?? 0,
      },
      pending,
      surface_artwork: input.surfaceArtwork,
      local_library: input.local === null ? "not_run" : `${input.local.status ?? "unknown"}${input.local.reason === undefined ? "" : `:${input.local.reason}`}`,
    },
  });
}

export interface EcadBinding {
  readonly designator: string;
  readonly componentIndex: number;
  readonly nodeName: string;
  readonly errorMm: number;
  readonly basis: string;
}

export interface BindingSelection {
  readonly bound: EcadBinding[];
  readonly skipped: Array<{ readonly designator: string | null; readonly reason: string }>;
}

/**
 * Turns a verified ITC registration into component-to-node bindings on the target GLB. Only unique designators,
 * single nodes and node names that no other node shares are kept. A registration that is not `verified` binds nothing.
 */
export function selectRegistrationBindings(
  registration: EcadRegistration,
  geometry: ItcGeometry,
  targetNodeNames: ReadonlyArray<string | null>,
): BindingSelection {
  if (registration.status !== "verified") return { bound: [], skipped: [{ designator: null, reason: `registration_${registration.status}` }] };
  const designatorCount = new Map<string, number>();
  for (const component of geometry.components) {
    if (typeof component.designator === "string" && component.designator.length > 0) designatorCount.set(component.designator, (designatorCount.get(component.designator) ?? 0) + 1);
  }
  const nameCount = new Map<string, number>();
  for (const name of targetNodeNames) if (name !== null) nameCount.set(name, (nameCount.get(name) ?? 0) + 1);
  const bound: EcadBinding[] = [];
  const skipped: BindingSelection["skipped"] = [];
  const usedNodes = new Set<string>();
  for (const binding of registration.bindings) {
    const component = geometry.components.find((item) => item.index === binding.component);
    const designator = typeof component?.designator === "string" && component.designator.length > 0 ? component.designator : null;
    if (designator === null) { skipped.push({ designator, reason: "component_without_designator" }); continue; }
    if (designatorCount.get(designator) !== 1) { skipped.push({ designator, reason: "duplicate_designator" }); continue; }
    const indexes = binding.nodes ?? (binding.node === undefined ? [] : [binding.node]);
    if (indexes.length !== 1) { skipped.push({ designator, reason: "binding_spans_several_nodes" }); continue; }
    const nodeIndex = indexes[0]!;
    if (nodeIndex >= targetNodeNames.length) { skipped.push({ designator, reason: "target_node_missing" }); continue; }
    const own = targetNodeNames[nodeIndex] ?? null;
    // CAD exports often reuse one name for many parts ("0402"); the registration identifies the exact node, so a shared
    // or missing name is addressed by its glTF node index instead of being dropped.
    const name = own !== null && nameCount.get(own) === 1 ? own : gltfNodeIndexReference(nodeIndex);
    if (usedNodes.has(name)) { skipped.push({ designator, reason: "target_node_already_bound" }); continue; }
    usedNodes.add(name);
    bound.push({ designator, componentIndex: binding.component, nodeName: name, errorMm: binding.errorMm, basis: binding.basis ?? "registered_ecad_body_bounds" });
  }
  return { bound, skipped };
}
