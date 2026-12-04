import { ViewerProjectionSchema, type ViewerPresentation, type ViewerProjection } from "@btc/shared";

export * from "./itcVisualRuntime";
export * from "./presentationProfile";
export * from "./presentationPostprocess";

/**
 * Adds presentation layers to a projection only when they are bound to the same GLB checksum. Any other case
 * returns the projection unchanged, so the previous appearance is kept.
 */
export function attachPresentation(view: ViewerProjection, presentation: ViewerPresentation | null): ViewerProjection {
  if (presentation === null || view.glb_artifact === null
      || view.glb_artifact.checksum.toLowerCase() !== presentation.base_glb_sha256) return view;
  return ViewerProjectionSchema.parse({ ...view, presentation });
}
