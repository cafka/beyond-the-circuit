import type { EcadDesignPlan } from "./ecadFormats";

/**
 * Geometry routes in priority order. The first available route wins; unavailable routes keep a reason so a run that
 * ends without geometry can say why. No route is ever fabricated to avoid ending as `no_geometry_available`.
 * An official STEP always stays the base model: native ECAD only replaces it when no STEP converts.
 */
export const GEOMETRY_ROUTES = [
  "official_glb",
  "official_step",
  "native_ecad",
  "documented_partial_substrate",
  "photo_registered_flat",
] as const;
export type GeometryRoute = (typeof GEOMETRY_ROUTES)[number];

export interface RouteInputs {
  /** An official GLB was retrieved. */
  readonly officialGlb: boolean;
  /** An official STEP/IGES was retrieved and can be converted. */
  readonly officialStep: boolean;
  /** Native ECAD designs found in retrieved official archives or files, in format priority order. */
  readonly ecadPlans: readonly EcadDesignPlan[];
  /** True when the Python ECAD runtime with its pinned packages is available. */
  readonly ecadRuntime: boolean;
  /** Documented outline size (and thickness when documented) from active evidence. */
  readonly documentedSubstrate: { readonly widthMm: number; readonly lengthMm: number; readonly thicknessMm: number | null } | null;
  /** Photo registration and a documented scale are both required for a flat reconstruction. */
  readonly photo: { readonly registered: boolean; readonly documentedScale: boolean } | null;
}

export interface RouteDecision {
  readonly route: GeometryRoute | null;
  readonly ecadPlan: EcadDesignPlan | null;
  readonly skipped: readonly { readonly route: GeometryRoute; readonly reason: string }[];
}

export function selectGeometryRoute(input: RouteInputs): RouteDecision {
  const skipped: { route: GeometryRoute; reason: string }[] = [];
  const decide = (route: GeometryRoute, ecadPlan: EcadDesignPlan | null = null): RouteDecision => ({ route, ecadPlan, skipped });

  if (input.officialGlb) return decide("official_glb");
  skipped.push({ route: "official_glb", reason: "no_official_glb_retrieved" });
  if (input.officialStep) return decide("official_step");
  skipped.push({ route: "official_step", reason: "no_official_step_retrieved" });

  // KiCad, EAGLE, Gerber/Excellon and Altium are all read by the vendored Inside the Circuit readers.
  if (input.ecadPlans.length > 0 && input.ecadRuntime) return decide("native_ecad", input.ecadPlans[0]!);
  skipped.push({
    route: "native_ecad",
    reason: input.ecadPlans.length === 0 ? "no_native_ecad_retrieved" : "ecad_python_runtime_unavailable",
  });

  if (input.documentedSubstrate !== null) return decide("documented_partial_substrate");
  skipped.push({ route: "documented_partial_substrate", reason: "no_documented_outline_dimensions" });

  if (input.photo !== null && input.photo.registered && input.photo.documentedScale) return decide("photo_registered_flat");
  skipped.push({
    route: "photo_registered_flat",
    reason: input.photo === null ? "photo_registration_unavailable" : !input.photo.registered ? "photo_not_registered" : "no_documented_scale",
  });
  return { route: null, ecadPlan: null, skipped };
}
