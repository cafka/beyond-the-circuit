import { z } from "zod";
import {
  ApplicabilityScopeSchema,
  CATALOG_SCHEMA_VERSION,
  CatalogSchemaVersionSchema,
} from "./evidence";
import { CadStatusSchema } from "./operations";
import { ViewerPresentationSchema } from "./presentation";

/** Schema version for geometry, education, and viewer contracts. */
export const GEOMETRY_SCHEMA_VERSION = CATALOG_SCHEMA_VERSION;

const SchemaVersionSchema = CatalogSchemaVersionSchema;
const IdSchema = z.string().trim().min(1);
const LabelSchema = z.string().trim().min(1);

/** Stable viewer-only root for a loaded glTF scene without one named CAD ancestor. */
export const GLTF_SCENE_ROOT_SENTINEL = "__btc_gltf_scene_root__" as const;

/**
 * A mapping may name a glTF node by index (`gltf-node:<n>`) when CAD exports reuse the same node name for many
 * parts (e.g. every "0402" resistor). The GLB itself is never renamed.
 */
export const GLTF_NODE_INDEX_PREFIX = "gltf-node:" as const;
export function gltfNodeIndexReference(index: number): string {
  return `${GLTF_NODE_INDEX_PREFIX}${index}`;
}
/** Node index of a `gltf-node:<n>` reference, or null for an ordinary node name. */
export function parseGltfNodeIndexReference(name: string): number | null {
  if (!name.startsWith(GLTF_NODE_INDEX_PREFIX)) return null;
  const value = name.slice(GLTF_NODE_INDEX_PREFIX.length);
  return /^(?:0|[1-9]\d{0,8})$/u.test(value) ? Number(value) : null;
}
const IdListSchema = z.array(IdSchema).refine(
  (values) => new Set(values).size === values.length,
  "Identifiers must be unique",
);
const EvidenceIdListSchema = IdListSchema;
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i, "Expected a SHA-256 checksum");

export const BOARD_FACES = ["front", "rear"] as const;
export const BoardFaceSchema = z.enum(BOARD_FACES);
export type BoardFace = z.infer<typeof BoardFaceSchema>;

export const GEOMETRY_REPRESENTATIONS = [
  "cad_mesh",
  "flat",
  "outline",
  "unavailable",
] as const;
export const GeometryRepresentationSchema = z.enum(GEOMETRY_REPRESENTATIONS);
export type GeometryRepresentation = z.infer<typeof GeometryRepresentationSchema>;

export const GEOMETRY_COVERAGE_STATES = ["complete", "partial", "unavailable"] as const;
export const GeometryCoverageStateSchema = z.enum(GEOMETRY_COVERAGE_STATES);
export type GeometryCoverageState = z.infer<typeof GeometryCoverageStateSchema>;

export const GEOMETRY_SOURCE_KINDS = [
  "official_cad",
  "alternative_cad",
  "evidence_fallback",
  "none",
] as const;
export const GeometrySourceKindSchema = z.enum(GEOMETRY_SOURCE_KINDS);
export type GeometrySourceKind = z.infer<typeof GeometrySourceKindSchema>;

export const GEOMETRY_ENTITY_KINDS = [
  "board",
  "accessory",
  "component",
  "connector",
  "label",
] as const;
export const GeometryEntityKindSchema = z.enum(GEOMETRY_ENTITY_KINDS);
export type GeometryEntityKind = z.infer<typeof GeometryEntityKindSchema>;

export const DimensionsMmSchema = z.strictObject({
  x: z.number().finite().nonnegative().nullable(),
  y: z.number().finite().nonnegative().nullable(),
  z: z.number().finite().nonnegative().nullable(),
});
export type DimensionsMm = z.infer<typeof DimensionsMmSchema>;

export const TransformMatrixSchema = z.array(z.number().finite()).length(16);
export type TransformMatrix = z.infer<typeof TransformMatrixSchema>;

/** One evidence-backed geometry entity. Unavailable parts never name a GLB node. */
export const GeometryPartSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdSchema,
    entity_id: IdSchema,
    entity_kind: GeometryEntityKindSchema,
    face: BoardFaceSchema.nullable(),
    representation: GeometryRepresentationSchema,
    node_name: IdSchema.nullable(),
    dimensions_mm: DimensionsMmSchema,
    transform: TransformMatrixSchema.nullable(),
    evidence_ids: EvidenceIdListSchema,
    unknown_fields: IdListSchema,
  })
  .superRefine((part, ctx) => {
    if (part.entity_kind !== "accessory" && part.face === null) {
      ctx.addIssue({
        code: "custom",
        path: ["face"],
        message: "Board geometry entities must identify front or rear face",
      });
    }
    if (part.representation === "unavailable" && part.node_name !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["node_name"],
        message: "Unavailable geometry cannot reference a GLB node",
      });
    }
    if (part.representation !== "unavailable" && part.node_name === null) {
      ctx.addIssue({
        code: "custom",
        path: ["node_name"],
        message: "Rendered geometry must reference a GLB node",
      });
    }
    if (part.representation !== "unavailable" && part.evidence_ids.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["evidence_ids"],
        message: "Rendered geometry must link applicable evidence",
      });
    }
    if (part.representation === "flat" && (part.dimensions_mm.z ?? 0) !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["dimensions_mm", "z"],
        message: "Flat geometry cannot imply non-zero height",
      });
    }
  });
export type GeometryPart = z.infer<typeof GeometryPartSchema>;

const makeBoardFaceGeometrySchema = <T extends BoardFace>(face: T) =>
  z
    .strictObject({
      face: z.literal(face),
      coverage_state: GeometryCoverageStateSchema,
      root_node_name: IdSchema.nullable(),
      part_ids: IdListSchema,
      evidence_ids: EvidenceIdListSchema,
      unsupported_region_ids: IdListSchema,
    })
    .superRefine((value, ctx) => {
      if (value.coverage_state === "unavailable" && value.root_node_name !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["root_node_name"],
          message: "An unavailable face cannot expose a GLB root",
        });
      }
      if (value.coverage_state !== "unavailable" && value.root_node_name === null) {
        ctx.addIssue({
          code: "custom",
          path: ["root_node_name"],
          message: "An available face must expose an independent GLB root",
        });
      }
      if (value.coverage_state === "complete" && value.unsupported_region_ids.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["unsupported_region_ids"],
          message: "Complete face geometry cannot contain unsupported regions",
        });
      }
      if (value.coverage_state === "partial" && value.unsupported_region_ids.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["unsupported_region_ids"],
          message: "Partial face geometry must identify unsupported regions",
        });
      }
    });

export const FrontFaceGeometrySchema = makeBoardFaceGeometrySchema("front");
export const RearFaceGeometrySchema = makeBoardFaceGeometrySchema("rear");
export const BoardFaceGeometrySchema = z.union([
  FrontFaceGeometrySchema,
  RearFaceGeometrySchema,
]);
export type BoardFaceGeometry = z.infer<typeof BoardFaceGeometrySchema>;

/** Accessories remain distinct from board identity, face roots, and onboard components. */
export const AccessoryGeometrySchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  entity_id: IdSchema,
  entity_kind: z.literal("accessory"),
  label: LabelSchema,
  root_node_name: IdSchema.nullable(),
  part_ids: IdListSchema,
  evidence_ids: EvidenceIdListSchema,
});
export type AccessoryGeometry = z.infer<typeof AccessoryGeometrySchema>;

export const GlbArtifactReferenceSchema = z.strictObject({
  id: IdSchema,
  checksum: Sha256Schema,
  media_type: z.literal("model/gltf-binary"),
});
export type GlbArtifactReference = z.infer<typeof GlbArtifactReferenceSchema>;

const makeFaceCoverageSchema = <T extends BoardFace>(face: T) =>
  z
    .strictObject({
      face: z.literal(face),
      state: GeometryCoverageStateSchema,
      supported_region_ids: IdListSchema,
      unknown_region_ids: IdListSchema,
      evidence_ids: EvidenceIdListSchema,
    })
    .superRefine((value, ctx) => {
      const overlap = value.supported_region_ids.filter((id) =>
        value.unknown_region_ids.includes(id),
      );
      if (overlap.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["unknown_region_ids"],
          message: "Supported and unknown regions must be disjoint",
        });
      }
      if (value.state === "complete" && value.unknown_region_ids.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["unknown_region_ids"],
          message: "Complete coverage cannot contain unknown regions",
        });
      }
      if (value.state === "partial" && value.unknown_region_ids.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["unknown_region_ids"],
          message: "Partial coverage must expose unknown regions",
        });
      }
      if (value.state === "unavailable" && value.supported_region_ids.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["supported_region_ids"],
          message: "Unavailable coverage cannot expose supported regions",
        });
      }
    });

export const FrontFaceCoverageSchema = makeFaceCoverageSchema("front");
export const RearFaceCoverageSchema = makeFaceCoverageSchema("rear");

export const ComponentCoverageSchema = z
  .strictObject({
    manifest_id: IdSchema.nullable(),
    manifest_component_count: z.number().int().nonnegative().nullable(),
    supported_component_ids: IdListSchema,
    omitted_component_ids: IdListSchema,
    unknown_component_ids: IdListSchema,
  })
  .superRefine((value, ctx) => {
    const groups = [
      value.supported_component_ids,
      value.omitted_component_ids,
      value.unknown_component_ids,
    ];
    const all = groups.flat();
    if (new Set(all).size !== all.length) {
      ctx.addIssue({
        code: "custom",
        path: ["supported_component_ids"],
        message: "Supported, omitted, and unknown component groups must be disjoint",
      });
    }
    if ((value.manifest_id === null) !== (value.manifest_component_count === null)) {
      ctx.addIssue({
        code: "custom",
        path: ["manifest_id"],
        message: "Manifest identifier and component count must be provided together",
      });
    }
    if (
      value.manifest_component_count !== null &&
      value.manifest_component_count !== all.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["manifest_component_count"],
        message: "Manifest count must equal classified component coverage",
      });
    }
  });
export type ComponentCoverage = z.infer<typeof ComponentCoverageSchema>;

export const CoverageSummarySchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  faces: z.strictObject({
    front: FrontFaceCoverageSchema,
    rear: RearFaceCoverageSchema,
  }),
  components: ComponentCoverageSchema,
});
export type CoverageSummary = z.infer<typeof CoverageSummarySchema>;

export const GEOMETRY_EXCLUSION_REASONS = [
  "contradicted",
  "integrity_failed",
  "unsupported",
  "unknown",
] as const;
export const GeometryExclusionReasonSchema = z.enum(GEOMETRY_EXCLUSION_REASONS);

export const GeometryExclusionSchema = z.strictObject({
  entity_id: IdSchema,
  geometry_part_id: IdSchema.nullable(),
  reason: GeometryExclusionReasonSchema,
  evidence_ids: EvidenceIdListSchema,
  detail: z.string().trim().min(1),
});
export type GeometryExclusion = z.infer<typeof GeometryExclusionSchema>;

export const GeometryRecordSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdSchema,
    analysis_version_id: IdSchema,
    version: z.number().int().positive(),
    cad_status: CadStatusSchema,
    source_kind: GeometrySourceKindSchema,
    coverage_state: GeometryCoverageStateSchema,
    active_glb_artifact: GlbArtifactReferenceSchema.nullable(),
    faces: z.strictObject({
      front: FrontFaceGeometrySchema,
      rear: RearFaceGeometrySchema,
    }),
    accessories: z.array(AccessoryGeometrySchema),
    parts: z.array(GeometryPartSchema),
    coverage: CoverageSummarySchema,
    exclusions: z.array(GeometryExclusionSchema),
  })
  .superRefine((record, ctx) => {
    const partIds = record.parts.map((part) => part.id);
    if (new Set(partIds).size !== partIds.length) {
      ctx.addIssue({ code: "custom", path: ["parts"], message: "Geometry part IDs must be unique" });
    }
    const accessoryIds = record.accessories.map((accessory) => accessory.entity_id);
    if (new Set(accessoryIds).size !== accessoryIds.length) {
      ctx.addIssue({ code: "custom", path: ["accessories"], message: "Accessory entity IDs must be unique" });
    }
    if (record.cad_status === "usable" && record.active_glb_artifact === null) {
      ctx.addIssue({
        code: "custom",
        path: ["active_glb_artifact"],
        message: "Usable CAD geometry must reference an active GLB artifact",
      });
    }
  });
export type GeometryRecord = z.infer<typeof GeometryRecordSchema>;

/** A selectable mapping can only target an onboard catalog component. */
export const ComponentMeshMappingSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  id: IdSchema,
  component_id: IdSchema,
  entity_kind: z.literal("component"),
  geometry_part_id: IdSchema,
  glb_node_name: IdSchema,
  face: BoardFaceSchema,
  evidence_ids: EvidenceIdListSchema.min(1),
  selectable: z.boolean(),
});
export type ComponentMeshMapping = z.infer<typeof ComponentMeshMappingSchema>;

export const CardApplicabilityScopeSchema = ApplicabilityScopeSchema;
export type CardApplicabilityScope = z.infer<typeof CardApplicabilityScopeSchema>;

export const EDUCATIONAL_CARD_LOCALES = ["es", "en"] as const;
export const EducationalCardLocaleSchema = z.enum(EDUCATIONAL_CARD_LOCALES);
export type EducationalCardLocale = z.infer<typeof EducationalCardLocaleSchema>;

/** Persisted localized prose and references. Technical claims live in the projection below. */
export const EducationalCardSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  id: IdSchema,
  component_id: IdSchema,
  locale: EducationalCardLocaleSchema,
  title: LabelSchema,
  summary: z.string().trim().min(1),
  claim_ids: IdListSchema,
  unknown_attribute_ids: IdListSchema,
  contradiction_ids: IdListSchema,
  source_ids: IdListSchema,
});
export type EducationalCard = z.infer<typeof EducationalCardSchema>;

export const EDUCATIONAL_CLAIM_STATES = [
  "officially_verified",
  "nonofficially_supported",
  "inferred",
] as const;
export const EducationalClaimStateSchema = z.enum(EDUCATIONAL_CLAIM_STATES);
export type EducationalClaimState = z.infer<typeof EducationalClaimStateSchema>;

/** Exact evidence pointer retained by the localized card projection. */
export const EducationalEvidenceLinkSchema = z.strictObject({
  evidence_id: IdSchema,
  source_id: IdSchema.nullable(),
  artifact_id: IdSchema.nullable(),
  source_pointer: z.string().min(1).nullable(),
  applicability: CardApplicabilityScopeSchema,
});
export type EducationalEvidenceLink = z.infer<typeof EducationalEvidenceLinkSchema>;

const makeEducationalClaimSchema = <T extends EducationalClaimState>(state: T) =>
  z.strictObject({
    id: IdSchema,
    attribute_id: IdSchema,
    evidence_state: z.literal(state),
    text: z.string().trim().min(1),
    applicability: CardApplicabilityScopeSchema,
    evidence_ids: EvidenceIdListSchema.min(1),
    source_ids: IdListSchema.min(1),
    evidence_links: z.array(EducationalEvidenceLinkSchema).min(1),
  }).superRefine((claim, context) => {
    const linkedEvidence = claim.evidence_links.map((link) => link.evidence_id);
    if (new Set(linkedEvidence).size !== linkedEvidence.length
        || linkedEvidence.length !== claim.evidence_ids.length
        || linkedEvidence.some((id) => !claim.evidence_ids.includes(id))) {
      context.addIssue({
        code: "custom",
        path: ["evidence_links"],
        message: "Claim evidence links must exactly match its evidence IDs",
      });
    }
    if (claim.evidence_links.some((link) => link.source_id !== null && !claim.source_ids.includes(link.source_id))) {
      context.addIssue({
        code: "custom",
        path: ["source_ids"],
        message: "Every evidence link source must be listed by the claim",
      });
    }
  });

export const OfficialEducationalClaimSchema = makeEducationalClaimSchema("officially_verified");
export const NonOfficialEducationalClaimSchema = makeEducationalClaimSchema("nonofficially_supported");
export const InferredEducationalClaimSchema = makeEducationalClaimSchema("inferred");
export const EducationalClaimSchema = z.union([
  OfficialEducationalClaimSchema,
  NonOfficialEducationalClaimSchema,
  InferredEducationalClaimSchema,
]);
export type EducationalClaim = z.infer<typeof EducationalClaimSchema>;

export const EducationalUnknownSchema = z.strictObject({
  attribute_id: IdSchema,
  label: LabelSchema,
  description: z.string().trim().min(1),
  applicability: CardApplicabilityScopeSchema,
});
export type EducationalUnknown = z.infer<typeof EducationalUnknownSchema>;

export const EducationalContradictionSchema = z.strictObject({
  contradiction_id: IdSchema,
  attribute_id: IdSchema,
  description: z.string().trim().min(1),
  applicability: CardApplicabilityScopeSchema,
  evidence_ids: EvidenceIdListSchema,
  source_ids: IdListSchema,
  evidence_links: z.array(EducationalEvidenceLinkSchema),
}).superRefine((contradiction, context) => {
  const linkedEvidence = contradiction.evidence_links.map((link) => link.evidence_id);
  if (new Set(linkedEvidence).size !== linkedEvidence.length
      || linkedEvidence.length !== contradiction.evidence_ids.length
      || linkedEvidence.some((id) => !contradiction.evidence_ids.includes(id))) {
    context.addIssue({
      code: "custom",
      path: ["evidence_links"],
      message: "Contradiction evidence links must exactly match its evidence IDs",
    });
  }
  if (contradiction.evidence_links.some((link) => link.source_id !== null && !contradiction.source_ids.includes(link.source_id))) {
    context.addIssue({
      code: "custom",
      path: ["source_ids"],
      message: "Every evidence link source must be listed by the contradiction",
    });
  }
});
export type EducationalContradiction = z.infer<typeof EducationalContradictionSchema>;

export const EducationalSourceLinkSchema = z.strictObject({
  source_id: IdSchema,
  label: LabelSchema,
  locator: z.string().url(),
  applicability: CardApplicabilityScopeSchema,
});
export type EducationalSourceLink = z.infer<typeof EducationalSourceLinkSchema>;

/** Viewer-ready card with claims partitioned by evidence state and explicit unknowns. */
export const EducationalCardProjectionSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    card: EducationalCardSchema,
    sections: z.strictObject({
      officially_verified: z.array(OfficialEducationalClaimSchema),
      nonofficially_supported: z.array(NonOfficialEducationalClaimSchema),
      inferred: z.array(InferredEducationalClaimSchema),
      contradictions: z.array(EducationalContradictionSchema),
      unknowns: z.array(EducationalUnknownSchema),
    }),
    source_links: z.array(EducationalSourceLinkSchema),
  })
  .superRefine((projection, ctx) => {
    const claims = [
      ...projection.sections.officially_verified,
      ...projection.sections.nonofficially_supported,
      ...projection.sections.inferred,
    ];
    const claimIds = claims.map((claim) => claim.id);
    if (new Set(claimIds).size !== claimIds.length) {
      ctx.addIssue({ code: "custom", path: ["sections"], message: "Claim sections must be disjoint" });
    }
    if (
      claimIds.length !== projection.card.claim_ids.length ||
      claimIds.some((id) => !projection.card.claim_ids.includes(id))
    ) {
      ctx.addIssue({ code: "custom", path: ["card", "claim_ids"], message: "Card claim IDs must match projected claims" });
    }
    const unknownIds = projection.sections.unknowns.map((item) => item.attribute_id);
    if (
      unknownIds.length !== projection.card.unknown_attribute_ids.length ||
      unknownIds.some((id) => !projection.card.unknown_attribute_ids.includes(id))
    ) {
      ctx.addIssue({ code: "custom", path: ["card", "unknown_attribute_ids"], message: "Card unknown IDs must match the unknown section" });
    }
    const contradictionIds = projection.sections.contradictions.map((item) => item.contradiction_id);
    if (
      contradictionIds.length !== projection.card.contradiction_ids.length ||
      contradictionIds.some((id) => !projection.card.contradiction_ids.includes(id))
    ) {
      ctx.addIssue({ code: "custom", path: ["card", "contradiction_ids"], message: "Card contradiction IDs must match the contradiction section" });
    }
    const linkIds = projection.source_links.map((link) => link.source_id);
    if (new Set(linkIds).size !== linkIds.length) {
      ctx.addIssue({ code: "custom", path: ["source_links"], message: "Source links must be unique" });
    }
    if (
      linkIds.length !== projection.card.source_ids.length ||
      linkIds.some((id) => !projection.card.source_ids.includes(id))
    ) {
      ctx.addIssue({ code: "custom", path: ["card", "source_ids"], message: "Card source IDs must match source links" });
    }
    for (const claim of claims) {
      for (const sourceId of claim.source_ids) {
        if (!linkIds.includes(sourceId)) {
          ctx.addIssue({
            code: "custom",
            path: ["source_links"],
            message: `Claim source ${sourceId} has no source link`,
          });
        }
      }
    }
  });
export type EducationalCardProjection = z.infer<typeof EducationalCardProjectionSchema>;

export const ViewerFaceComponentStateSchema = z
  .strictObject({
    available: z.boolean(),
    mapping_id: IdSchema.nullable(),
    geometry_part_id: IdSchema.nullable(),
  })
  .superRefine((state, ctx) => {
    const hasMapping = state.mapping_id !== null && state.geometry_part_id !== null;
    if (state.available !== hasMapping) {
      ctx.addIssue({
        code: "custom",
        message: "Available face state requires both mapping and geometry part references",
      });
    }
  });

export const ViewerComponentSchema = z.strictObject({
  component_id: IdSchema,
  entity_kind: z.literal("component"),
  label: LabelSchema,
  accessible_label: LabelSchema,
  educational_card_id: IdSchema.nullable(),
  faces: z.strictObject({
    front: ViewerFaceComponentStateSchema,
    rear: ViewerFaceComponentStateSchema,
  }),
  evidence_ids: EvidenceIdListSchema,
});
export type ViewerComponent = z.infer<typeof ViewerComponentSchema>;

export const ViewerAccessoryRootSchema = z.strictObject({
  accessory_entity_id: IdSchema,
  entity_kind: z.literal("accessory"),
  root_node_name: IdSchema,
  evidence_ids: EvidenceIdListSchema,
});
export type ViewerAccessoryRoot = z.infer<typeof ViewerAccessoryRootSchema>;

export const KeyComponentManifestEntrySchema = z.strictObject({
  component_id: IdSchema,
  stable_key: IdSchema,
  official_name: LabelSchema,
  required_face: z.union([BoardFaceSchema, z.literal("either")]),
  required_evidence_state: z.literal("officially_verified"),
  required_source_scope: CardApplicabilityScopeSchema,
});
export type KeyComponentManifestEntry = z.infer<typeof KeyComponentManifestEntrySchema>;

export const KeyComponentManifestSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdSchema,
    version: z.number().int().positive(),
    entries: z.array(KeyComponentManifestEntrySchema).min(1),
  })
  .superRefine((manifest, ctx) => {
    const componentIds = manifest.entries.map((entry) => entry.component_id);
    const stableKeys = manifest.entries.map((entry) => entry.stable_key);
    if (new Set(componentIds).size !== componentIds.length) {
      ctx.addIssue({ code: "custom", path: ["entries"], message: "Manifest component IDs must be unique" });
    }
    if (new Set(stableKeys).size !== stableKeys.length) {
      ctx.addIssue({ code: "custom", path: ["entries"], message: "Manifest stable keys must be unique" });
    }
  });
export type KeyComponentManifest = z.infer<typeof KeyComponentManifestSchema>;

export const ViewerProjectionSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    catalog_entry_id: IdSchema,
    analysis_version_id: IdSchema,
    geometry_record_id: IdSchema,
    locale: EducationalCardLocaleSchema,
    glb_artifact: GlbArtifactReferenceSchema.nullable(),
    available_faces: z.array(BoardFaceSchema).refine(
      (faces) => new Set(faces).size === faces.length,
      "Available faces must be unique",
    ),
    face_roots: z.strictObject({
      front: IdSchema.optional(),
      rear: IdSchema.optional(),
    }),
    accessory_roots: z.array(ViewerAccessoryRootSchema),
    mappings: z.array(ComponentMeshMappingSchema),
    components: z.array(ViewerComponentSchema),
    cards: z.array(EducationalCardProjectionSchema),
    coverage: CoverageSummarySchema,
    /** Optional presentation layers bound to the GLB checksum. Absent on projections published before it existed. */
    presentation: ViewerPresentationSchema.optional(),
  })
  .superRefine((projection, ctx) => {
    if (projection.presentation !== undefined && projection.glb_artifact !== null
        && projection.presentation.base_glb_sha256 !== projection.glb_artifact.checksum.toLowerCase()) {
      ctx.addIssue({
        code: "custom",
        path: ["presentation", "base_glb_sha256"],
        message: "Presentation layers must be bound to the projected GLB checksum",
      });
    }
    if (projection.available_faces.length > 0 && projection.glb_artifact === null) {
      ctx.addIssue({
        code: "custom",
        path: ["glb_artifact"],
        message: "Available faces require an active GLB artifact",
      });
    }
    for (const face of projection.available_faces) {
      if (projection.face_roots[face] === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["face_roots", face],
          message: "Every available face requires its own root",
        });
      }
    }
    for (const face of BOARD_FACES) {
      if (projection.face_roots[face] !== undefined && !projection.available_faces.includes(face)) {
        ctx.addIssue({
          code: "custom",
          path: ["face_roots", face],
          message: "A face root cannot be exposed for an unavailable face",
        });
      }
    }
    const faceRootNames = Object.values(projection.face_roots);
    const accessoryRootNames = projection.accessory_roots.map((root) => root.root_node_name);
    if (accessoryRootNames.some((root) => faceRootNames.includes(root))) {
      ctx.addIssue({
        code: "custom",
        path: ["accessory_roots"],
        message: "Accessory roots must be separate from board face roots",
      });
    }
    const componentIds = projection.components.map((component) => component.component_id);
    if (new Set(componentIds).size !== componentIds.length) {
      ctx.addIssue({ code: "custom", path: ["components"], message: "Viewer component IDs must be unique" });
    }
    const mappingIds = projection.mappings.map((mapping) => mapping.id);
    const selectableNodes = projection.mappings
      .filter((mapping) => mapping.selectable)
      .map((mapping) => mapping.glb_node_name);
    if (new Set(mappingIds).size !== mappingIds.length) {
      ctx.addIssue({ code: "custom", path: ["mappings"], message: "Mapping IDs must be unique" });
    }
    if (new Set(selectableNodes).size !== selectableNodes.length) {
      ctx.addIssue({
        code: "custom",
        path: ["mappings"],
        message: "Selectable mappings must resolve to unique GLB nodes",
      });
    }
    for (const mapping of projection.mappings) {
      if (!componentIds.includes(mapping.component_id)) {
        ctx.addIssue({
          code: "custom",
          path: ["mappings"],
          message: `Mapping component ${mapping.component_id} is absent from viewer components`,
        });
      }
    }
    const cardIds = projection.cards.map((projectionCard) => projectionCard.card.id);
    if (new Set(cardIds).size !== cardIds.length) {
      ctx.addIssue({ code: "custom", path: ["cards"], message: "Viewer card IDs must be unique" });
    }
    for (const projectionCard of projection.cards) {
      if (projectionCard.card.locale !== projection.locale) {
        ctx.addIssue({
          code: "custom",
          path: ["cards"],
          message: "Every viewer card must use the requested locale",
        });
      }
      if (!componentIds.includes(projectionCard.card.component_id)) {
        ctx.addIssue({
          code: "custom",
          path: ["cards"],
          message: `Card component ${projectionCard.card.component_id} is absent from viewer components`,
        });
      }
    }
  });
export type ViewerProjection = z.infer<typeof ViewerProjectionSchema>;
