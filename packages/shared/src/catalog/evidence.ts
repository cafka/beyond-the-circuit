import { z } from "zod";

/** Current persisted/public catalog schema and registry version. */
export const CATALOG_SCHEMA_VERSION = "1.0" as const;
export const CATALOG_SCHEMA_VERSIONS = [CATALOG_SCHEMA_VERSION] as const;
export const CatalogSchemaVersionSchema = z.enum(CATALOG_SCHEMA_VERSIONS);
export type CatalogSchemaVersion = z.infer<typeof CatalogSchemaVersionSchema>;

export const EVIDENCE_STATES = [
  "model_asserted",
  "officially_verified",
  "nonofficially_supported",
  "inferred",
  "unknown",
  "contradicted",
] as const;
export const EvidenceStateSchema = z.enum(EVIDENCE_STATES);
export type EvidenceState = z.infer<typeof EvidenceStateSchema>;

export const QUALITY_CLASSES = [
  "direct_exact",
  "direct_scoped",
  "derived",
  "limited",
  "unassessed",
] as const;
export const QualityClassSchema = z.enum(QUALITY_CLASSES);
export type QualityClass = z.infer<typeof QualityClassSchema>;

export const ENTITY_KINDS = [
  "board",
  "accessory",
  "component",
  "connector",
  "label",
  "file",
] as const;
export const EntityKindSchema = z.enum(ENTITY_KINDS);
export type EntityKind = z.infer<typeof EntityKindSchema>;

export const IDENTITY_DIMENSIONS = [
  "manufacturer",
  "family",
  "commercial_model",
  "physical_variant",
  "sku",
  "pcb_revision",
  "software_identifier",
] as const;
export const IdentityDimensionSchema = z.enum(IDENTITY_DIMENSIONS);
export type IdentityDimension = z.infer<typeof IdentityDimensionSchema>;

export const ApplicabilityScopeSchema = z.strictObject({
  manufacturer: z.string().min(1).nullable(),
  family: z.string().min(1).nullable(),
  commercial_model: z.string().min(1).nullable(),
  physical_variant: z.string().min(1).nullable(),
  sku: z.string().min(1).nullable(),
  pcb_revision: z.string().min(1).nullable(),
  software_identifier: z.string().min(1).nullable(),
  valid_from: z.string().min(1).nullable(),
  valid_to: z.string().min(1).nullable(),
});
export type ApplicabilityScope = z.infer<typeof ApplicabilityScopeSchema>;

export const TECHNICAL_VALUE_TYPES = ["string", "number", "boolean", "string_list"] as const;
export const TechnicalValueTypeSchema = z.enum(TECHNICAL_VALUE_TYPES);
export type TechnicalValueType = z.infer<typeof TechnicalValueTypeSchema>;

export const TECHNICAL_UNITS = [
  "mm",
  "deg",
  "g",
  "V",
  "A",
  "W",
  "Hz",
  "B",
  "bit",
  "count",
] as const;
export const TechnicalUnitSchema = z.enum(TECHNICAL_UNITS);
export type TechnicalUnit = z.infer<typeof TechnicalUnitSchema>;

type PathDefinition = Readonly<{
  value_type: TechnicalValueType;
  canonical_unit: TechnicalUnit | null;
  entity_kinds: readonly EntityKind[];
}>;

const boardOnly = ["board"] as const;
const positionedEntities = ["board", "accessory", "component", "connector", "label"] as const;

/**
 * Version 1.0 registry for active normalized attributes. Additions require a new
 * registry/schema version so persisted analysis versions keep their meaning.
 */
export const TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1 = {
  "identity.manufacturer": { value_type: "string", canonical_unit: null, entity_kinds: boardOnly },
  "identity.family": { value_type: "string", canonical_unit: null, entity_kinds: boardOnly },
  "identity.commercial_model": { value_type: "string", canonical_unit: null, entity_kinds: boardOnly },
  "identity.physical_variant": { value_type: "string", canonical_unit: null, entity_kinds: boardOnly },
  "identity.sku": { value_type: "string", canonical_unit: null, entity_kinds: boardOnly },
  "identity.pcb_revision": { value_type: "string", canonical_unit: null, entity_kinds: boardOnly },
  "identity.software_identifier": { value_type: "string", canonical_unit: null, entity_kinds: boardOnly },
  "accessory.name": { value_type: "string", canonical_unit: null, entity_kinds: ["accessory"] },
  "dimensions.width": { value_type: "number", canonical_unit: "mm", entity_kinds: positionedEntities },
  "dimensions.height": { value_type: "number", canonical_unit: "mm", entity_kinds: positionedEntities },
  "dimensions.length": { value_type: "number", canonical_unit: "mm", entity_kinds: positionedEntities },
  "dimensions.thickness": { value_type: "number", canonical_unit: "mm", entity_kinds: positionedEntities },
  "position.x": { value_type: "number", canonical_unit: "mm", entity_kinds: positionedEntities },
  "position.y": { value_type: "number", canonical_unit: "mm", entity_kinds: positionedEntities },
  "position.z": { value_type: "number", canonical_unit: "mm", entity_kinds: positionedEntities },
  "orientation.rotation_x": { value_type: "number", canonical_unit: "deg", entity_kinds: positionedEntities },
  "orientation.rotation_y": { value_type: "number", canonical_unit: "deg", entity_kinds: positionedEntities },
  "orientation.rotation_z": { value_type: "number", canonical_unit: "deg", entity_kinds: positionedEntities },
  "material.name": { value_type: "string", canonical_unit: null, entity_kinds: positionedEntities },
  "face.name": { value_type: "string", canonical_unit: null, entity_kinds: positionedEntities },
  "connector.type": { value_type: "string", canonical_unit: null, entity_kinds: ["connector"] },
  "connector.pin_count": { value_type: "number", canonical_unit: "count", entity_kinds: ["connector"] },
  "connector.pitch": { value_type: "number", canonical_unit: "mm", entity_kinds: ["connector"] },
  "component.name": { value_type: "string", canonical_unit: null, entity_kinds: ["component"] },
  "component.part_number": { value_type: "string", canonical_unit: null, entity_kinds: ["component"] },
  "component.function": { value_type: "string", canonical_unit: null, entity_kinds: ["component"] },
  "component.onboard": { value_type: "boolean", canonical_unit: null, entity_kinds: ["component"] },
  "label.text": { value_type: "string", canonical_unit: null, entity_kinds: ["label"] },
  "file.kind": { value_type: "string", canonical_unit: null, entity_kinds: ["file"] },
  "file.media_type": { value_type: "string", canonical_unit: null, entity_kinds: ["file"] },
  "file.checksum": { value_type: "string", canonical_unit: null, entity_kinds: ["file"] },
} as const satisfies Record<string, PathDefinition>;

export const TECHNICAL_ATTRIBUTE_PATH_REGISTRIES = {
  [CATALOG_SCHEMA_VERSION]: TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1,
} as const;

export const TECHNICAL_UNIT_REGISTRIES = {
  [CATALOG_SCHEMA_VERSION]: TECHNICAL_UNITS,
} as const;

const technicalAttributePaths = Object.keys(TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1) as [
  keyof typeof TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1,
  ...(keyof typeof TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1)[],
];
export const TechnicalAttributePathSchema = z.enum(technicalAttributePaths);
export type TechnicalAttributePath = z.infer<typeof TechnicalAttributePathSchema>;

export const TechnicalAttributeValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.array(z.string()),
  z.null(),
]);
export type TechnicalAttributeValue = z.infer<typeof TechnicalAttributeValueSchema>;

export const DerivationSchema = z.strictObject({
  rule_id: z.string().min(1),
  rule_version: z.string().min(1),
  input_evidence_ids: z.array(z.string().min(1)).min(1),
});
export type Derivation = z.infer<typeof DerivationSchema>;

function valueMatchesType(value: Exclude<TechnicalAttributeValue, null>, valueType: TechnicalValueType): boolean {
  switch (valueType) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number";
    case "boolean": return typeof value === "boolean";
    case "string_list": return Array.isArray(value) && value.every((item) => typeof item === "string");
  }
}

export const TechnicalAttributeSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: z.string().min(1),
  entity_id: z.string().min(1),
  path: TechnicalAttributePathSchema,
  value: TechnicalAttributeValueSchema,
  value_type: TechnicalValueTypeSchema,
  unit: TechnicalUnitSchema.nullable(),
  state: EvidenceStateSchema,
  quality: QualityClassSchema,
  applicability: ApplicabilityScopeSchema,
  evidence_ids: z.array(z.string().min(1)),
  derivation: DerivationSchema.nullable(),
}).superRefine((attribute, context) => {
  const definition = TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1[attribute.path];

  if (attribute.value_type !== definition.value_type) {
    context.addIssue({
      code: "custom",
      path: ["value_type"],
      message: `Expected ${definition.value_type} for ${attribute.path}`,
    });
  }

  if (attribute.unit !== definition.canonical_unit) {
    context.addIssue({
      code: "custom",
      path: ["unit"],
      message: `Expected canonical unit ${definition.canonical_unit ?? "null"} for ${attribute.path}`,
    });
  }

  const stateRequiresNull = attribute.state === "unknown" || attribute.state === "contradicted";
  if (stateRequiresNull && attribute.value !== null) {
    context.addIssue({ code: "custom", path: ["value"], message: `${attribute.state} attributes must have a null value` });
  }
  if (!stateRequiresNull && attribute.value === null) {
    context.addIssue({ code: "custom", path: ["value"], message: `${attribute.state} attributes must have a value` });
  }
  if (attribute.value !== null && !valueMatchesType(attribute.value, definition.value_type)) {
    context.addIssue({ code: "custom", path: ["value"], message: `Value does not match ${definition.value_type}` });
  }

  if (attribute.state === "inferred" && attribute.derivation === null) {
    context.addIssue({ code: "custom", path: ["derivation"], message: "Inferred attributes require a derivation" });
  }
  if (attribute.state !== "inferred" && attribute.derivation !== null) {
    context.addIssue({ code: "custom", path: ["derivation"], message: "Only inferred attributes may have a derivation" });
  }
});
export type TechnicalAttribute = z.infer<typeof TechnicalAttributeSchema>;

export const EVIDENCE_POLARITIES = ["supports", "contradicts"] as const;
export const EvidencePolaritySchema = z.enum(EVIDENCE_POLARITIES);
export type EvidencePolarity = z.infer<typeof EvidencePolaritySchema>;

export const EVIDENCE_ORIGINS = ["model_assertion", "source"] as const;
export const EvidenceOriginSchema = z.enum(EVIDENCE_ORIGINS);
export type EvidenceOrigin = z.infer<typeof EvidenceOriginSchema>;

export const EvidenceRecordSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: z.string().min(1),
  attribute_id: z.string().min(1),
  origin: EvidenceOriginSchema,
  source_id: z.string().min(1).nullable(),
  artifact_id: z.string().min(1).nullable(),
  polarity: EvidencePolaritySchema,
  source_pointer: z.string().min(1).nullable(),
  applicability: ApplicabilityScopeSchema,
  observed_value: z.json(),
}).superRefine((evidence, context) => {
  if (evidence.origin === "source" && evidence.source_id === null) {
    context.addIssue({ code: "custom", path: ["source_id"], message: "Source evidence requires source_id" });
  }
  if (evidence.origin === "model_assertion" && evidence.source_id !== null) {
    context.addIssue({ code: "custom", path: ["source_id"], message: "Model assertions must not claim a documentation source" });
  }
});
export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;

export const CONTRADICTION_STATUSES = ["unresolved", "resolved"] as const;
export const ContradictionStatusSchema = z.enum(CONTRADICTION_STATUSES);
export type ContradictionStatus = z.infer<typeof ContradictionStatusSchema>;

export const ContradictionResolutionSchema = z.strictObject({
  rationale: z.string().min(1),
  resolving_evidence_id: z.string().min(1),
  resolver: z.string().min(1),
  resolved_at: z.string().datetime({ offset: true }),
});
export type ContradictionResolution = z.infer<typeof ContradictionResolutionSchema>;

export const ContradictionRecordSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: z.string().min(1),
  analysis_version_id: z.string().min(1),
  status: ContradictionStatusSchema,
  affected_path: TechnicalAttributePathSchema,
  affected_attribute_ids: z.array(z.string().min(1)).min(1),
  claim_evidence_ids: z.array(z.string().min(1)).min(2),
  applicability: ApplicabilityScopeSchema,
  created_at: z.string().datetime({ offset: true }),
  resolution_history: z.array(ContradictionResolutionSchema),
}).superRefine((contradiction, context) => {
  if (contradiction.status === "unresolved" && contradiction.resolution_history.length > 0) {
    context.addIssue({ code: "custom", path: ["resolution_history"], message: "Unresolved contradictions cannot have resolutions" });
  }
  if (contradiction.status === "resolved" && contradiction.resolution_history.length === 0) {
    context.addIssue({ code: "custom", path: ["resolution_history"], message: "Resolved contradictions require resolution history" });
  }
});
export type ContradictionRecord = z.infer<typeof ContradictionRecordSchema>;
