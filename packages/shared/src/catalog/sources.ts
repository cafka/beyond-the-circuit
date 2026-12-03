import { z } from "zod";
import {
  AdapterReferenceSchema,
  ResourceKindSchema,
} from "./contracts";
import {
  PublicHtmlRequestHeaderProfileSchema,
} from "./operations";
import {
  ApplicabilityScopeSchema,
  CatalogSchemaVersionSchema,
  EvidencePolaritySchema,
  IdentityDimensionSchema,
  TechnicalAttributePathSchema,
  TechnicalUnitSchema,
} from "./evidence";

const idSchema = z.string().min(1);
const timestampSchema = z.string().datetime({ offset: true });
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "Expected a lowercase SHA-256 digest");

export const DISCOVERY_PHASES = ["official", "nonofficial"] as const;
export const DiscoveryPhaseSchema = z.enum(DISCOVERY_PHASES);
export type DiscoveryPhase = z.infer<typeof DiscoveryPhaseSchema>;

/**
 * An adapter discovery result. Discovery records where a resource may exist;
 * it does not establish that any technical claim is true.
 */
export const SourceCandidateSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  id: idSchema,
  publisher: z.string().min(1),
  official: z.boolean(),
  locator: z.string().min(1),
  resource_kind: ResourceKindSchema,
  publication_date: z.string().min(1).nullable(),
  applicability: ApplicabilityScopeSchema,
  discovery_basis: z.array(z.string().min(1)).min(1),
});
export type SourceCandidate = z.infer<typeof SourceCandidateSchema>;

export const SourceInspectionArtifactSchema = z.strictObject({
  id: idSchema,
  sha256: sha256Schema,
  byte_size: z.number().int().nonnegative(),
  media_type: z.string().min(1),
});
export type SourceInspectionArtifact = z.infer<typeof SourceInspectionArtifactSchema>;

/**
 * A source observation awaiting task 8.4 normalization. It deliberately has no
 * EvidenceState or quality decision: inspection is not verification.
 */
export const UnverifiedSourceFindingSchema = z.strictObject({
  id: idSchema,
  entity_id: idSchema,
  path: TechnicalAttributePathSchema,
  observed_value: z.json(),
  source_unit: z.string().min(1).nullable(),
  polarity: EvidencePolaritySchema,
  source_pointer: z.string().min(1).nullable(),
  applicability: ApplicabilityScopeSchema,
});
export type UnverifiedSourceFinding = z.infer<typeof UnverifiedSourceFindingSchema>;

export const SOURCE_INSPECTION_RESULTS = ["ok", "invalid_content", "unsupported"] as const;
export const SourceInspectionResultCodeSchema = z.enum(SOURCE_INSPECTION_RESULTS);
export type SourceInspectionResultCode = z.infer<typeof SourceInspectionResultCodeSchema>;

/**
 * Inspection output is intentionally unverified. Evidence normalization must
 * assess source authority and applicability before creating EvidenceRecords.
 */
export const SourceInspectionResultSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  source_id: idSchema,
  adapter: AdapterReferenceSchema,
  artifact: SourceInspectionArtifactSchema,
  inspected_at: timestampSchema,
  result: SourceInspectionResultCodeSchema,
  verification: z.literal("not_performed"),
  unverified_findings: z.array(UnverifiedSourceFindingSchema),
  warnings: z.array(z.string().min(1)),
}).superRefine((inspection, context) => {
  if (inspection.result !== "ok" && inspection.unverified_findings.length > 0) {
    context.addIssue({
      code: "custom",
      path: ["unverified_findings"],
      message: "Failed or unsupported inspections cannot emit findings",
    });
  }
});
export type SourceInspectionResult = z.infer<typeof SourceInspectionResultSchema>;

/** Task terminology alias: findings remain inspection observations, never verification. */
export const SourceFindingsSchema = SourceInspectionResultSchema;
export type SourceFindings = SourceInspectionResult;

export const INSPECTION_VALUE_SOURCES = [
  "text",
  "attribute",
  "media_type",
  "checksum",
  "byte_size",
] as const;
export const InspectionValueSourceSchema = z.enum(INSPECTION_VALUE_SOURCES);
export type InspectionValueSource = z.infer<typeof InspectionValueSourceSchema>;

export const InspectionSelectorSchema = z.strictObject({
  id: idSchema,
  expression: z.string().min(1),
  value_source: InspectionValueSourceSchema,
  attribute: z.string().min(1).nullable(),
  target: z.strictObject({
    entity_ref: z.enum(["board", "source"]),
    path: TechnicalAttributePathSchema,
    source_unit: TechnicalUnitSchema.nullable(),
    polarity: EvidencePolaritySchema,
  }),
}).superRefine((selector, context) => {
  if ((selector.value_source === "attribute") !== (selector.attribute !== null)) {
    context.addIssue({
      code: "custom",
      path: ["attribute"],
      message: "Only attribute selectors require an attribute name",
    });
  }
});
export type InspectionSelector = z.infer<typeof InspectionSelectorSchema>;

export const AdapterInspectionContractSchema = z.strictObject({
  parser: z.string().min(1),
  accepted_media_types: z.array(z.string().min(1)).min(1),
  selectors: z.array(InspectionSelectorSchema).min(1),
});
export type AdapterInspectionContract = z.infer<typeof AdapterInspectionContractSchema>;

export const OfficialPublisherResourceDescriptorSchema = z.strictObject({
  id: idSchema,
  resource_kind: ResourceKindSchema,
  locator: z.url(),
  publication_date: z.string().min(1).nullable(),
  discovery_basis: z.array(z.string().min(1)).min(1),
  inspection: AdapterInspectionContractSchema,
});
export type OfficialPublisherResourceDescriptor = z.infer<
  typeof OfficialPublisherResourceDescriptorSchema
>;

export const OfficialPublisherBoardScopeDescriptorSchema = z.strictObject({
  id: idSchema,
  applicability: ApplicabilityScopeSchema,
  match_dimensions: z.array(IdentityDimensionSchema).min(1),
  resources: z.array(OfficialPublisherResourceDescriptorSchema).min(1),
}).superRefine((scope, context) => {
  const dimensions = new Set<string>();
  for (const [index, dimension] of scope.match_dimensions.entries()) {
    if (dimensions.has(dimension)) {
      context.addIssue({
        code: "custom",
        path: ["match_dimensions", index],
        message: `Duplicate match dimension ${dimension}`,
      });
    }
    dimensions.add(dimension);
    if (scope.applicability[dimension] === null) {
      context.addIssue({
        code: "custom",
        path: ["applicability", dimension],
        message: `Match dimension ${dimension} requires a scoped value`,
      });
    }
  }

  const resourceIds = new Set<string>();
  for (const [index, resource] of scope.resources.entries()) {
    if (resourceIds.has(resource.id)) {
      context.addIssue({
        code: "custom",
        path: ["resources", index, "id"],
        message: `Duplicate resource descriptor id ${resource.id}`,
      });
    }
    resourceIds.add(resource.id);
  }
});
export type OfficialPublisherBoardScopeDescriptor = z.infer<
  typeof OfficialPublisherBoardScopeDescriptorSchema
>;

/**
 * Versioned, data-only description consumed by the generic official adapter.
 * Locator presence means "plan this candidate", not "this resource exists".
 */
export const OfficialPublisherDescriptorSchema = z.strictObject({
  schema_version: CatalogSchemaVersionSchema,
  descriptor_version: z.string().min(1),
  adapter: AdapterReferenceSchema,
  publisher: z.strictObject({
    name: z.string().min(1),
    domains: z.array(z.string().min(1)).min(1),
  }),
  request_header_profile: PublicHtmlRequestHeaderProfileSchema.optional(),
  board_scopes: z.array(OfficialPublisherBoardScopeDescriptorSchema).min(1),
});
export type OfficialPublisherDescriptor = z.infer<typeof OfficialPublisherDescriptorSchema>;
