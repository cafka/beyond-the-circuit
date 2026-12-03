import { z } from "zod";
import { IdentificationResultSchema, SCHEMA_VERSION as IDENTIFICATION_SCHEMA_VERSION } from "../contrato";
import {
  ApplicabilityScopeSchema,
  CatalogSchemaVersionSchema,
  ContradictionRecordSchema,
  EntityKindSchema,
  EvidenceRecordSchema,
  TechnicalAttributeSchema,
} from "./evidence";
import { RequestHeaderProfileReferenceSchema, ResourceAttemptResultSchema } from "./operations";

const idSchema = z.string().min(1);
const timestampSchema = z.string().datetime({ offset: true });
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "Expected a lowercase SHA-256 digest");

export const SUPPORTED_IDENTIFICATION_SCHEMA_VERSIONS = [IDENTIFICATION_SCHEMA_VERSION] as const;
export const SupportedIdentificationSchemaVersionSchema = z.enum(SUPPORTED_IDENTIFICATION_SCHEMA_VERSIONS);
export type SupportedIdentificationSchemaVersion = z.infer<typeof SupportedIdentificationSchemaVersionSchema>;

export const IdentityDimensionsSchema = z.strictObject({
  manufacturer: z.string().min(1).nullable(),
  family: z.string().min(1).nullable(),
  commercial_model: z.string().min(1).nullable(),
  physical_variant: z.string().min(1).nullable(),
  sku: z.string().min(1).nullable(),
  pcb_revision: z.string().min(1).nullable(),
  software_identifier: z.string().min(1).nullable(),
});
export type IdentityDimensions = z.infer<typeof IdentityDimensionsSchema>;

export const EntityRecordSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  analysis_version_id: idSchema,
  kind: EntityKindSchema,
  parent_id: idSchema.nullable(),
  stable_key: z.string().min(1),
  label: z.string().min(1).nullable(),
});
export type EntityRecord = z.infer<typeof EntityRecordSchema>;

/** Board identity only. Accessories are represented as separate accessory entities. */
export const IdentityRecordSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  board_entity_id: idSchema,
  dimensions: IdentityDimensionsSchema,
  applicability: ApplicabilityScopeSchema,
  attribute_ids: z.array(idSchema),
});
export type IdentityRecord = z.infer<typeof IdentityRecordSchema>;

/**
 * Raw snapshots accept any JSON payload so an unsupported version can still be
 * retained byte-for-byte by the persistence layer and rejected without mutation.
 */
export const IdentificationInputSnapshotSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  analysis_version_id: idSchema.nullable(),
  identification_schema_version: z.string().min(1),
  payload: z.json(),
  payload_sha256: sha256Schema,
  captured_at: timestampSchema,
});
export type IdentificationInputSnapshot = z.infer<typeof IdentificationInputSnapshotSchema>;

/** Supported snapshots additionally validate the unchanged IdentificationResult contract. */
export const SupportedIdentificationInputSnapshotSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  analysis_version_id: idSchema.nullable(),
  identification_schema_version: SupportedIdentificationSchemaVersionSchema,
  payload: IdentificationResultSchema,
  payload_sha256: sha256Schema,
  captured_at: timestampSchema,
}).superRefine((snapshot, context) => {
  if (snapshot.payload.schema_version !== snapshot.identification_schema_version) {
    context.addIssue({
      code: "custom",
      path: ["payload", "schema_version"],
      message: "Payload schema version does not match the snapshot declaration",
    });
  }
});
export type SupportedIdentificationInputSnapshot = z.infer<typeof SupportedIdentificationInputSnapshotSchema>;

export const RESOURCE_KINDS = [
  "product_page",
  "schematic",
  "pinout",
  "bom",
  "mechanical",
  "cad",
  "revision_note",
  "image",
  "other",
] as const;
export const ResourceKindSchema = z.enum(RESOURCE_KINDS);
export type ResourceKind = z.infer<typeof ResourceKindSchema>;

export const SourceRecordSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  analysis_version_id: idSchema,
  publisher: z.string().min(1),
  official: z.boolean(),
  locator: z.string().min(1),
  resource_kind: ResourceKindSchema,
  publication_date: z.string().min(1).nullable(),
  applicability: ApplicabilityScopeSchema,
  created_at: timestampSchema,
  accessed_at: timestampSchema.nullable(),
  retrieval_result: ResourceAttemptResultSchema.nullable(),
}).superRefine((source, context) => {
  if ((source.accessed_at === null) !== (source.retrieval_result === null)) {
    context.addIssue({
      code: "custom",
      path: source.accessed_at === null ? ["accessed_at"] : ["retrieval_result"],
      message: "Access time and retrieval result must both be present or both be null",
    });
  }
});
export type SourceRecord = z.infer<typeof SourceRecordSchema>;

export const ResourceFailureSchema = z.strictObject({
  category: ResourceAttemptResultSchema.exclude(["ok"]),
  http_status: z.number().int().min(100).max(599).nullable(),
  code: z.string().min(1).nullable(),
  message: z.string().min(1),
  retryable: z.boolean(),
});
export type ResourceFailure = z.infer<typeof ResourceFailureSchema>;

export const ResourceAttemptSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  source_id: idSchema,
  operation_id: idSchema,
  started_at: timestampSchema,
  duration_ms: z.number().int().nonnegative(),
  result: ResourceAttemptResultSchema,
  request_header_profile: RequestHeaderProfileReferenceSchema.nullable().optional(),
  failure: ResourceFailureSchema.nullable(),
  artifact_id: idSchema.nullable(),
}).superRefine((attempt, context) => {
  if (attempt.result === "ok" && attempt.failure !== null) {
    context.addIssue({ code: "custom", path: ["failure"], message: "Successful attempts cannot contain a failure" });
  }
  if (attempt.result !== "ok" && attempt.failure?.category !== attempt.result) {
    context.addIssue({ code: "custom", path: ["failure"], message: "Failed attempts require matching failure details" });
  }
});
export type ResourceAttempt = z.infer<typeof ResourceAttemptSchema>;

export const ARTIFACT_STATES = ["pending", "active", "quarantined", "failed"] as const;
export const ArtifactStateSchema = z.enum(ARTIFACT_STATES);
export type ArtifactState = z.infer<typeof ArtifactStateSchema>;

export const ArtifactRecordSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  sha256: sha256Schema,
  byte_size: z.number().int().nonnegative(),
  media_type: z.string().min(1),
  store_key: z.string().min(1),
  state: ArtifactStateSchema,
  created_at: timestampSchema,
  quarantine_reason: z.string().min(1).nullable(),
}).superRefine((artifact, context) => {
  if (artifact.state === "quarantined" && artifact.quarantine_reason === null) {
    context.addIssue({ code: "custom", path: ["quarantine_reason"], message: "Quarantined artifacts require a reason" });
  }
  if (artifact.state !== "quarantined" && artifact.quarantine_reason !== null) {
    context.addIssue({ code: "custom", path: ["quarantine_reason"], message: "Only quarantined artifacts may have a quarantine reason" });
  }
});
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

export const ARTIFACT_LINK_ROLES = [
  "identification_input",
  "source_resource",
  "cad_input",
  "geometry_output",
  "photograph",
  "supporting_document",
] as const;
export const ArtifactLinkRoleSchema = z.enum(ARTIFACT_LINK_ROLES);
export type ArtifactLinkRole = z.infer<typeof ArtifactLinkRoleSchema>;

export const ArtifactLinkSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  artifact_id: idSchema,
  analysis_version_id: idSchema,
  role: ArtifactLinkRoleSchema,
  provenance_id: idSchema,
});
export type ArtifactLink = z.infer<typeof ArtifactLinkSchema>;

export const PROVENANCE_KINDS = ["retrieval", "model_assertion", "normalization", "derivation", "conversion", "generation"] as const;
export const ProvenanceKindSchema = z.enum(PROVENANCE_KINDS);
export type ProvenanceKind = z.infer<typeof ProvenanceKindSchema>;

export const TransformationRecordSchema = z.strictObject({
  id: idSchema,
  kind: z.string().min(1),
  tool_id: z.string().min(1),
  tool_version: z.string().min(1),
  parameters: z.record(z.string(), z.json()),
  input_checksums: z.array(sha256Schema),
  output_checksum: sha256Schema.nullable(),
  created_at: timestampSchema,
});
export type TransformationRecord = z.infer<typeof TransformationRecordSchema>;

export const AdapterReferenceSchema = z.strictObject({
  id: idSchema,
  version: z.string().min(1),
});
export type AdapterReference = z.infer<typeof AdapterReferenceSchema>;

export const ProvenanceRecordSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  analysis_version_id: idSchema,
  kind: ProvenanceKindSchema,
  source_ids: z.array(idSchema),
  source_locators: z.array(z.string().min(1)),
  resource_attempt_ids: z.array(idSchema),
  artifact_ids: z.array(idSchema),
  artifact_checksums: z.array(sha256Schema),
  transformations: z.array(TransformationRecordSchema),
  adapters: z.array(AdapterReferenceSchema),
  created_at: timestampSchema,
});
export type ProvenanceRecord = z.infer<typeof ProvenanceRecordSchema>;

export const ANALYSIS_STATUSES = [
  "draft",
  "processing",
  "blocked",
  "partial",
  "failed",
  "published",
  "superseded",
] as const;
export const AnalysisStatusSchema = z.enum(ANALYSIS_STATUSES);
export type AnalysisStatus = z.infer<typeof AnalysisStatusSchema>;

export const AnalysisVersionSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  catalog_entry_id: idSchema.nullable(),
  predecessor_id: idSchema.nullable(),
  rules_version: z.string().min(1),
  status: AnalysisStatusSchema,
  identification_snapshot_id: idSchema,
  created_at: timestampSchema,
  published_at: timestampSchema.nullable(),
  supersede_reason: z.string().min(1).nullable(),
}).superRefine((analysis, context) => {
  if (analysis.status === "published" && analysis.published_at === null) {
    context.addIssue({ code: "custom", path: ["published_at"], message: "Published analyses require published_at" });
  }
  if (analysis.status !== "published" && analysis.published_at !== null) {
    context.addIssue({ code: "custom", path: ["published_at"], message: "Only published analyses may set published_at" });
  }
  if (analysis.status === "superseded" && analysis.supersede_reason === null) {
    context.addIssue({ code: "custom", path: ["supersede_reason"], message: "Superseded analyses require a reason" });
  }
});
export type AnalysisVersion = z.infer<typeof AnalysisVersionSchema>;

export const CatalogEntrySchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  applicability: ApplicabilityScopeSchema,
  active_analysis_version_id: idSchema.nullable(),
  created_at: timestampSchema,
});
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

/** Complete structured Module C-D snapshot; artifact bytes remain in ArtifactStore. */
export const AnalysisSnapshotSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  analysis: AnalysisVersionSchema,
  identification_input: IdentificationInputSnapshotSchema,
  entities: z.array(EntityRecordSchema),
  identities: z.array(IdentityRecordSchema),
  sources: z.array(SourceRecordSchema),
  resource_attempts: z.array(ResourceAttemptSchema),
  artifacts: z.array(ArtifactRecordSchema),
  artifact_links: z.array(ArtifactLinkSchema),
  provenance: z.array(ProvenanceRecordSchema),
  technical_attributes: z.array(TechnicalAttributeSchema),
  evidence_records: z.array(EvidenceRecordSchema),
  contradictions: z.array(ContradictionRecordSchema),
});
export type AnalysisSnapshot = z.infer<typeof AnalysisSnapshotSchema>;
