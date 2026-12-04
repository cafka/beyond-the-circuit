import { z } from "zod";
import {
  CatalogEntrySchema,
  ProvenanceKindSchema,
  ResourceKindSchema,
} from "./contracts";
import {
  ApplicabilityScopeSchema,
  CatalogSchemaVersionSchema,
  ContradictionRecordSchema,
  EvidenceRecordSchema,
  EvidenceStateSchema,
  TechnicalAttributeSchema,
} from "./evidence";
import {
  BoardFaceSchema,
  EducationalCardLocaleSchema,
  ViewerProjectionSchema,
} from "./geometry";

const IdSchema = z.string().trim().min(1);
const TimestampSchema = z.string().datetime({ offset: true });
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i, "Expected a SHA-256 checksum");

export const CATALOG_READ_ERROR_CODES = [
  "invalid_contract",
  "catalog_not_found",
  "analysis_version_not_found",
  "catalog_version_unavailable",
  "analysis_version_not_immutable",
  "viewer_projection_unavailable",
  "unsafe_presentation_data",
  "projection_conflict",
  "internal_error",
] as const;
export const CatalogReadErrorCodeSchema = z.enum(CATALOG_READ_ERROR_CODES);
export type CatalogReadErrorCode = z.infer<typeof CatalogReadErrorCodeSchema>;

export const CatalogApiErrorResponseSchema = z.strictObject({
  error: z.strictObject({
    code: CatalogReadErrorCodeSchema,
    message: z.string().min(1),
    correlation_id: IdSchema,
  }),
});
export type CatalogApiErrorResponse = z.infer<typeof CatalogApiErrorResponseSchema>;

export const CatalogEntryParamsSchema = z.strictObject({ id: IdSchema });
export const CatalogVersionQuerySchema = z.strictObject({ version: IdSchema.optional() });
export const CatalogViewerQuerySchema = z.strictObject({
  version: IdSchema.optional(),
  face: BoardFaceSchema,
  lang: EducationalCardLocaleSchema,
});

export const CatalogImmutableVersionSchema = z.strictObject({
  id: IdSchema,
  catalog_entry_id: IdSchema,
  predecessor_id: IdSchema.nullable(),
  schema_version: CatalogSchemaVersionSchema,
  rules_version: z.string().min(1),
  status: z.enum(["published", "superseded"]),
  created_at: TimestampSchema,
  published_at: TimestampSchema,
  supersede_reason: z.string().min(1).nullable(),
});
export type CatalogImmutableVersion = z.infer<typeof CatalogImmutableVersionSchema>;

export const CatalogEntryResponseSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  catalog_entry: CatalogEntrySchema,
  analysis_version: CatalogImmutableVersionSchema,
  selection: z.enum(["active", "requested"]),
  immutable_versions: z.array(CatalogImmutableVersionSchema),
});
export type CatalogEntryResponse = z.infer<typeof CatalogEntryResponseSchema>;

export const CatalogEntryListItemSchema = z.strictObject({
  catalog_entry_id: IdSchema,
  title: z.string().trim().min(1),
  active_analysis_version_id: IdSchema,
  published_at: TimestampSchema,
  has_glb: z.boolean(),
  has_geometry: z.boolean().optional(),
  component_count: z.number().int().nonnegative(),
  card_count: z.number().int().nonnegative(),
});
export type CatalogEntryListItem = z.infer<typeof CatalogEntryListItemSchema>;

export const CatalogEntryListResponseSchema = z.strictObject({
  entries: z.array(CatalogEntryListItemSchema),
});
export type CatalogEntryListResponse = z.infer<typeof CatalogEntryListResponseSchema>;

export const CatalogViewerResponseSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  catalog_entry_id: IdSchema,
  analysis_version_id: IdSchema,
  selected_face: BoardFaceSchema,
  locale: EducationalCardLocaleSchema,
  viewer: ViewerProjectionSchema,
});
export type CatalogViewerResponse = z.infer<typeof CatalogViewerResponseSchema>;

export const CatalogEvidenceClassesSchema = z.strictObject({
  model_asserted: z.array(IdSchema),
  officially_verified: z.array(IdSchema),
  nonofficially_supported: z.array(IdSchema),
  inferred: z.array(IdSchema),
  unknown: z.array(IdSchema),
  contradicted: z.array(IdSchema),
});

export const CatalogSourceLinkSchema = z.strictObject({
  source_id: IdSchema,
  publisher: z.string().min(1),
  official: z.boolean(),
  resource_kind: ResourceKindSchema,
  publication_date: z.string().min(1).nullable(),
  applicability: ApplicabilityScopeSchema,
  locator: z.string().url().nullable(),
});
export type CatalogSourceLink = z.infer<typeof CatalogSourceLinkSchema>;

export const CatalogProvenanceTransformationSchema = z.strictObject({
  id: IdSchema,
  kind: z.string().min(1),
  tool_id: z.string().min(1),
  tool_version: z.string().min(1),
  input_checksums: z.array(Sha256Schema),
  output_checksum: Sha256Schema.nullable(),
  created_at: TimestampSchema,
});

/** Presentation-safe provenance deliberately excludes locators, attempt details, and raw parameters. */
export const CatalogPresentationProvenanceSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: IdSchema,
  analysis_version_id: IdSchema,
  kind: ProvenanceKindSchema,
  source_ids: z.array(IdSchema),
  artifact_ids: z.array(IdSchema),
  artifact_checksums: z.array(Sha256Schema),
  transformations: z.array(CatalogProvenanceTransformationSchema),
  adapters: z.array(z.strictObject({ id: IdSchema, version: z.string().min(1) })),
  created_at: TimestampSchema,
});
export type CatalogPresentationProvenance = z.infer<typeof CatalogPresentationProvenanceSchema>;

export const CatalogEvidenceResponseSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  catalog_entry_id: IdSchema,
  analysis_version_id: IdSchema,
  applicability: ApplicabilityScopeSchema,
  attributes: z.array(TechnicalAttributeSchema),
  evidence_records: z.array(EvidenceRecordSchema),
  evidence_classes: CatalogEvidenceClassesSchema,
  contradictions: z.array(ContradictionRecordSchema),
  sources: z.array(CatalogSourceLinkSchema),
  provenance: z.array(CatalogPresentationProvenanceSchema),
});
export type CatalogEvidenceResponse = z.infer<typeof CatalogEvidenceResponseSchema>;

/** Keeps the state enum reachable for clients that render evidence-class labels generically. */
export const CatalogEvidenceStateSchema = EvidenceStateSchema;
