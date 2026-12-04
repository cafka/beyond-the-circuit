export { applyPresentationFinishes, PRESENTATION_MARKER, type PresentationHandle, type PresentationSummary } from "./presentationFinish";
export { classifyMaterial, MATERIAL_POLICY } from "./materialClassifier";
export { createStudioEnvironment, type StudioEnvironment } from "./environment";
export { fitDepthRange } from "./depth";
export { fitDistance, type UsableViewport } from "./framing";
export type { MaterialPolicy } from "./types";
export {
  applyManifestMaterials,
  GLTF_NODE_INDEX_KEY,
  loadPresentationLayers,
  metalEnvironmentProfile,
  type ManifestMaterialHandle,
  type PresentationLayersHandle,
} from "./presentationLayers";
