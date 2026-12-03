import { z } from "zod";
import { IdentificationResultSchema } from "../contrato";

/** Version for the Modules C-G operation, authorization, and HTTP contracts. */
export const CATALOG_OPERATIONS_SCHEMA_VERSION = "1.0" as const;

const SchemaVersionSchema = z.literal(CATALOG_OPERATIONS_SCHEMA_VERSION);
const IdentifierSchema = z.string().trim().min(1).max(200);
const SafeTextSchema = z.string().trim().min(1).max(1_000);
const NullableSafeTextSchema = z.string().trim().min(1).max(1_000).nullable();
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i, "Expected a SHA-256 digest");
const DateTimeSchema = z.string().datetime({ offset: true });
const NonNegativeIntegerSchema = z.number().int().nonnegative();
const PositiveIntegerSchema = z.number().int().positive();
const NonNegativeAmountSchema = z.number().finite().nonnegative();
const ExactResourceSchema = z
  .string()
  .trim()
  .min(1)
  .max(2_048)
  .refine((value) => !value.includes("*"), "Exact resources cannot contain wildcards");

function validInterval(value: { valid_from: string; valid_until: string }): boolean {
  return Date.parse(value.valid_from) < Date.parse(value.valid_until);
}

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

function dateWithinInterval(value: string, interval: { valid_from: string; valid_until: string }): boolean {
  const timestamp = Date.parse(value);
  return timestamp >= Date.parse(interval.valid_from) && timestamp < Date.parse(interval.valid_until);
}

export const RESOURCE_ATTEMPT_RESULTS = [
  "ok",
  "http_error",
  "timeout",
  "access_denied",
  "invalid_content",
  "interrupted",
  "size_exceeded",
  "blocked_security",
  "authorization_rejected",
] as const;
export const ResourceAttemptResultSchema = z.enum(RESOURCE_ATTEMPT_RESULTS);
export type ResourceAttemptResult = z.infer<typeof ResourceAttemptResultSchema>;

export const CAD_STATUSES = [
  "not_searched",
  "candidate_found",
  "retrieved",
  "retrieval_failed",
  "conversion_failed",
  "usable",
  "no_official_resource_found",
] as const;
export const CadStatusSchema = z.enum(CAD_STATUSES);
export type CadStatus = z.infer<typeof CadStatusSchema>;

export const OPERATION_KINDS = [
  "documentation_discovery",
  "source_inspection",
  "resource_retrieval",
  "cad_conversion",
  "geometry_build",
  "geometry_validation",
  "catalog_match",
  "catalog_reanalysis",
  "catalog_publication",
  "budget_reservation",
  "budget_settlement",
  "hook",
  "validation",
  "real_e2e",
] as const;
export const OperationKindSchema = z.enum(OPERATION_KINDS);
export type OperationKind = z.infer<typeof OperationKindSchema>;

export const OPERATION_RESULTS = ["succeeded", "failed", "blocked", "partial", "skipped", "cancelled"] as const;
export const OperationResultSchema = z.enum(OPERATION_RESULTS);
export type OperationResult = z.infer<typeof OperationResultSchema>;

export const FAILURE_CATEGORIES = [
  "http_error",
  "timeout",
  "access_denied",
  "invalid_content",
  "interrupted",
  "size_exceeded",
  "blocked_security",
  "authorization_rejected",
  "authorization_required",
  "budget_exceeded",
  "integrity_failed",
  "conversion_failed",
  "validation_failed",
  "unsupported_version",
  "not_found",
  "conflict",
  "lease_expired",
  "internal_error",
] as const;
export const FailureCategorySchema = z.enum(FAILURE_CATEGORIES);
export type FailureCategory = z.infer<typeof FailureCategorySchema>;

export const OperationWarningSchema = z.strictObject({
  code: IdentifierSchema,
  message: SafeTextSchema,
});
export type OperationWarning = z.infer<typeof OperationWarningSchema>;

const SanitizedScalarSchema = z.union([z.string().max(1_000), z.number().finite(), z.boolean(), z.null()]);

export const OperationFailureSchema = z.strictObject({
  category: FailureCategorySchema,
  code: IdentifierSchema,
  message: SafeTextSchema,
  retryable: z.boolean(),
  sanitized_context: z.record(z.string().max(100), SanitizedScalarSchema),
});
export type OperationFailure = z.infer<typeof OperationFailureSchema>;

export const ResourceAttemptOutcomeSchema = z
  .strictObject({
    result: ResourceAttemptResultSchema,
    failure: OperationFailureSchema.nullable(),
  })
  .superRefine((value, ctx) => {
    if ((value.result === "ok") !== (value.failure === null)) {
      ctx.addIssue({ code: "custom", message: "Successful attempts require null failure; failed attempts require failure details" });
    }
    if (value.result === "authorization_rejected" && value.failure?.category !== "authorization_rejected") {
      ctx.addIssue({ code: "custom", message: "Authorization rejection must retain its exact failure category" });
    }
  });
export type ResourceAttemptOutcome = z.infer<typeof ResourceAttemptOutcomeSchema>;

export const OfficialCadSearchReportSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    status: CadStatusSchema,
    searched_source_ids: z.array(IdentifierSchema),
    search_completed_at: DateTimeSchema.nullable(),
    attempt_results: z.array(ResourceAttemptResultSchema),
  })
  .superRefine((value, ctx) => {
    if (value.status === "no_official_resource_found") {
      if (value.search_completed_at === null || value.searched_source_ids.length === 0) {
        ctx.addIssue({ code: "custom", message: "Official CAD absence requires a completed, non-empty official search" });
      }
      if (value.attempt_results.some((result) => result !== "ok")) {
        ctx.addIssue({ code: "custom", message: "Retrieval failures cannot be represented as CAD absence" });
      }
    }
  });
export type OfficialCadSearchReport = z.infer<typeof OfficialCadSearchReportSchema>;

export const OperationalRecordSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    analysis_version_id: IdentifierSchema.nullable(),
    kind: OperationKindSchema,
    input_fingerprint: Sha256Schema,
    correlation_id: IdentifierSchema,
    started_at: DateTimeSchema,
    duration_ms: NonNegativeIntegerSchema,
    result: OperationResultSchema,
    warnings: z.array(OperationWarningSchema).max(100),
    failure: OperationFailureSchema.nullable(),
    related_version_ids: z.array(IdentifierSchema).max(100),
    sanitized_metadata: z.record(z.string().max(100), SanitizedScalarSchema),
  })
  .superRefine((value, ctx) => {
    if (value.result === "succeeded" && value.failure !== null) {
      ctx.addIssue({ code: "custom", message: "Successful operations cannot contain failure details" });
    }
    if ((value.result === "failed" || value.result === "blocked") && value.failure === null) {
      ctx.addIssue({ code: "custom", message: "Failed and blocked operations require failure details" });
    }
  });
export type OperationalRecord = z.infer<typeof OperationalRecordSchema>;

export const HOOK_TRIGGERS = [
  "pre_tool_use",
  "post_tool_use",
  "session_start",
  "stop",
  "user_prompt_submit",
  "pre_task_exec",
  "post_task_exec",
  "post_file_create",
  "post_file_save",
  "post_file_delete",
] as const;
export const HookTriggerSchema = z.enum(HOOK_TRIGGERS);

export const HookRecordSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  operational_record_id: IdentifierSchema,
  trigger: HookTriggerSchema,
  action: SafeTextSchema,
  result: OperationResultSchema,
  duration_ms: NonNegativeIntegerSchema,
});
export type HookRecord = z.infer<typeof HookRecordSchema>;

export const IDEMPOTENCY_STATES = ["in_progress", "completed", "failed"] as const;
export const IdempotencyStateSchema = z.enum(IDEMPOTENCY_STATES);

export const IdempotencyPayloadSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  scope: IdentifierSchema,
  key_hash: Sha256Schema,
  request_hash: Sha256Schema,
});
export type IdempotencyPayload = z.infer<typeof IdempotencyPayloadSchema>;

export const IdempotencyRecordSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    scope: IdentifierSchema,
    key_hash: Sha256Schema,
    request_hash: Sha256Schema,
    state: IdempotencyStateSchema,
    response_status: z.number().int().min(100).max(599).nullable(),
    response_body: z.json().nullable(),
    created_at: DateTimeSchema,
    expires_at: DateTimeSchema,
  })
  .superRefine((value, ctx) => {
    if (Date.parse(value.created_at) >= Date.parse(value.expires_at)) {
      ctx.addIssue({ code: "custom", message: "Idempotency expiry must follow creation" });
    }
    if (value.state === "completed" && (value.response_status === null || value.response_body === null)) {
      ctx.addIssue({ code: "custom", message: "Completed idempotency records require the stored response" });
    }
    if (value.state === "in_progress" && (value.response_status !== null || value.response_body !== null)) {
      ctx.addIssue({ code: "custom", message: "In-progress idempotency records cannot contain a response" });
    }
  });
export type IdempotencyRecord = z.infer<typeof IdempotencyRecordSchema>;

export const PREFLIGHT_RESOURCE_OPERATION_KINDS = ["discover", "inspect", "download"] as const;
export const PreflightResourceOperationKindSchema = z.enum(PREFLIGHT_RESOURCE_OPERATION_KINDS);

export const PreflightArtifactReferenceSchema = z.strictObject({
  artifact_id: IdentifierSchema,
  sha256: Sha256Schema,
});

export const PreflightIdentificationReferenceSchema = z.strictObject({
  artifact_id: IdentifierSchema,
  sha256: Sha256Schema,
  schema_version: IdentifierSchema,
});

export const PreflightPhotographSchema = z.strictObject({
  artifact_id: IdentifierSchema,
  sha256: Sha256Schema,
  label: IdentifierSchema,
});

export const RequestHeaderProfileReferenceSchema = z.strictObject({
  id: IdentifierSchema,
  version: IdentifierSchema,
  sha256: Sha256Schema,
});
export type RequestHeaderProfileReference = z.infer<typeof RequestHeaderProfileReferenceSchema>;

/**
 * Static, reviewable request headers for one publisher's public HTML resources.
 * The strict shape intentionally excludes cookies, credentials, Referer, client hints,
 * forwarding headers, and challenge-response values.
 */
export const PublicHtmlRequestHeaderProfileSchema = z.strictObject({
  schema_version: z.literal("btc-request-header-profile/1.0"),
  id: IdentifierSchema,
  version: IdentifierSchema,
  profile_sha256: Sha256Schema,
  publisher: IdentifierSchema,
  purpose: z.literal("public_html_discovery"),
  approval: z.strictObject({
    status: z.literal("project_owner_approved"),
    approved_for: IdentifierSchema,
  }),
  headers: z.strictObject({
    "user-agent": z.string().trim().min(1).max(300),
    accept: z.string().trim().min(1).max(300),
    "accept-language": z.string().trim().min(1).max(200),
    "accept-encoding": z.string().trim().min(1).max(100),
  }),
});
export type PublicHtmlRequestHeaderProfile = z.infer<typeof PublicHtmlRequestHeaderProfileSchema>;

export const PreflightResourceSchema = z.strictObject({
  operation_kind: PreflightResourceOperationKindSchema,
  resource_kind: IdentifierSchema,
  exact_locator: ExactResourceSchema,
  source_adapter_id: IdentifierSchema,
  source_adapter_version: IdentifierSchema,
  publisher: IdentifierSchema,
  official_only: z.literal(true),
  accepted_media_types: z.array(IdentifierSchema).min(1),
  request_header_profile: RequestHeaderProfileReferenceSchema.optional(),
});

export const ConverterIdentitySchema = z.strictObject({
  id: IdentifierSchema,
  version: IdentifierSchema,
  executable_id: IdentifierSchema,
  executable_version: IdentifierSchema,
  executable_path: z.string().trim().min(1).max(1_000),
  fixed_arguments: z.array(z.string().trim().min(1).max(500)).min(1),
  shell: z.literal(false),
  allowed_input_formats: z.array(IdentifierSchema).min(1),
  output_format: z.literal("glb"),
});

export const PreflightStorageRequirementsSchema = z.strictObject({
  catalog_database_path: z.string().trim().min(1).max(1_000),
  artifact_root: z.string().trim().min(1).max(1_000),
  private_working_root: z.string().trim().min(1).max(1_000),
});
export type PreflightStorageRequirements = z.infer<typeof PreflightStorageRequirementsSchema>;

export const GlbValidationLimitsSchema = z.strictObject({
  max_bytes: PositiveIntegerSchema,
  max_nodes: PositiveIntegerSchema,
  max_meshes: PositiveIntegerSchema,
  max_materials: PositiveIntegerSchema,
  max_buffers: PositiveIntegerSchema,
  max_buffer_views: PositiveIntegerSchema,
  max_accessors: PositiveIntegerSchema,
  max_primitives: PositiveIntegerSchema,
  max_triangles: PositiveIntegerSchema,
  max_textures: PositiveIntegerSchema,
  max_images: PositiveIntegerSchema,
  max_dimension_mm: PositiveIntegerSchema,
  allowed_extensions: z.array(IdentifierSchema),
});
export type GlbValidationLimits = z.infer<typeof GlbValidationLimitsSchema>;

export const PreflightRequiredOutcomeCoverageSchema = z.strictObject({
  outcome: z.enum(["resolve_exact_downstream_official_locators", "first_acceptance_gate"]),
  acceptance_gate_eligible: z.boolean(),
  required_official_resource_kinds: z.array(IdentifierSchema).min(1),
  required_board_faces: z.array(z.enum(["front", "rear"])),
  required_component_ids: z.array(IdentifierSchema),
  requires_official_component_evidence: z.boolean(),
  requires_selectable_component_mappings: z.boolean(),
  requires_educational_cards: z.boolean(),
  requires_immutable_catalog_publication: z.boolean(),
});
export type PreflightRequiredOutcomeCoverage = z.infer<typeof PreflightRequiredOutcomeCoverageSchema>;

export const IsolationControlsSchema = z.strictObject({
  workspace_policy: IdentifierSchema,
  process_policy: IdentifierSchema,
  network_egress_policy: IdentifierSchema,
  credential_policy: IdentifierSchema,
});
export type IsolationControls = z.infer<typeof IsolationControlsSchema>;

export const OperationLimitsSchema = z.strictObject({
  network_attempts: NonNegativeIntegerSchema,
  conversion_attempts: NonNegativeIntegerSchema,
  concurrent_operations: PositiveIntegerSchema,
  redirects: NonNegativeIntegerSchema,
  response_bytes: PositiveIntegerSchema,
  decompressed_bytes: PositiveIntegerSchema,
  operation_timeout_ms: PositiveIntegerSchema,
  converter_cpu_ms: PositiveIntegerSchema,
  converter_output_bytes: PositiveIntegerSchema,
});
export type OperationLimits = z.infer<typeof OperationLimitsSchema>;

export const PreflightOperationLimitsSchema = z
  .strictObject({
    network_attempts: NonNegativeIntegerSchema,
    conversion_attempts: NonNegativeIntegerSchema,
    concurrent_operations: PositiveIntegerSchema,
    redirects: NonNegativeIntegerSchema,
    response_bytes: PositiveIntegerSchema,
    decompressed_bytes: PositiveIntegerSchema,
    operation_timeout_ms: PositiveIntegerSchema,
    converter_cpu_ms: PositiveIntegerSchema.optional(),
    converter_output_bytes: PositiveIntegerSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const converterLimitsPresent = value.converter_cpu_ms !== undefined || value.converter_output_bytes !== undefined;
    if (value.conversion_attempts === 0 && converterLimitsPresent) {
      ctx.addIssue({ code: "custom", message: "Discovery-only limits omit converter CPU and output fields" });
    }
    if (value.conversion_attempts > 0 && (value.converter_cpu_ms === undefined || value.converter_output_bytes === undefined)) {
      ctx.addIssue({ code: "custom", message: "Conversion attempts require converter CPU and output limits" });
    }
  });
export type PreflightOperationLimits = z.infer<typeof PreflightOperationLimitsSchema>;

export const PlannedOperationSchema = z.strictObject({
  operation_kind: OperationKindSchema,
  method: z.literal("GET").nullable(),
  exact_resource: ExactResourceSchema,
  required_attempts: PositiveIntegerSchema,
  conservative_amount: NonNegativeAmountSchema,
  currency_or_credit: IdentifierSchema,
});

export const MonetaryAmountSchema = z.strictObject({
  amount: NonNegativeAmountSchema,
  currency_or_credit: IdentifierSchema,
});
export type MonetaryAmount = z.infer<typeof MonetaryAmountSchema>;

export const PREFLIGHT_MANIFEST_STATES = ["ready", "blocked", "expired"] as const;
export const PreflightManifestStateSchema = z.enum(PREFLIGHT_MANIFEST_STATES);

export const PREFLIGHT_MANIFEST_CONTRACT_VERSION = "2.0" as const;
export const PREFLIGHT_STAGES = ["discovery_only", "full_real_e2e"] as const;
export const PreflightStageSchema = z.enum(PREFLIGHT_STAGES);

export const PreflightManifestSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    preflight_contract_version: z.literal(PREFLIGHT_MANIFEST_CONTRACT_VERSION),
    id: IdentifierSchema,
    version: PositiveIntegerSchema,
    manifest_sha256: Sha256Schema,
    stage: PreflightStageSchema,
    state: PreflightManifestStateSchema,
    created_at: DateTimeSchema,
    valid_from: DateTimeSchema,
    valid_until: DateTimeSchema,
    identification_result: PreflightIdentificationReferenceSchema,
    photographs: z.array(PreflightPhotographSchema).min(1),
    resources: z.array(PreflightResourceSchema).min(1),
    storage: PreflightStorageRequirementsSchema,
    converter: ConverterIdentitySchema.optional(),
    glb_validation_limits: GlbValidationLimitsSchema.optional(),
    isolation: IsolationControlsSchema,
    limits: PreflightOperationLimitsSchema,
    operations: z.array(PlannedOperationSchema).min(1),
    conservative_totals: z.array(MonetaryAmountSchema).min(1),
    required_attempt_count: PositiveIntegerSchema,
    rate_basis_version: IdentifierSchema,
    deterministic_prerequisite_record_id: IdentifierSchema,
    required_outcome_coverage: PreflightRequiredOutcomeCoverageSchema,
    blocking_conditions: z.array(SafeTextSchema),
    known_downstream_blocking_conditions: z.array(SafeTextSchema),
  })
  .superRefine((value, ctx) => {
    if (!validInterval(value)) {
      ctx.addIssue({ code: "custom", path: ["valid_until"], message: "Manifest validity must be a positive interval" });
    }
    if (Date.parse(value.created_at) >= Date.parse(value.valid_until)) {
      ctx.addIssue({ code: "custom", path: ["created_at"], message: "A manifest cannot be created after its validity has ended" });
    }
    if (hasDuplicates(value.photographs.map((photograph) => photograph.artifact_id))) {
      ctx.addIssue({ code: "custom", path: ["photographs"], message: "Photograph artifact identifiers must be unique" });
    }
    if (hasDuplicates(value.resources.map((resource) => `${resource.operation_kind}:${resource.exact_locator}`))) {
      ctx.addIssue({ code: "custom", path: ["resources"], message: "Preflight resources must be unique by operation and exact locator" });
    }
    const expectedOperationKind = {
      discover: "documentation_discovery",
      inspect: "source_inspection",
      download: "resource_retrieval",
    } as const;
    for (const resource of value.resources) {
      const linked = value.operations.some(
        (operation) =>
          operation.operation_kind === expectedOperationKind[resource.operation_kind] &&
          operation.exact_resource === resource.exact_locator,
      );
      if (!linked) {
        ctx.addIssue({ code: "custom", path: ["resources"], message: "Every real resource must have a matching planned operation" });
      }
    }
    const conversionPlanned = value.operations.some((operation) => operation.operation_kind === "cad_conversion");
    if (value.stage === "discovery_only") {
      if (conversionPlanned || value.converter !== undefined || value.glb_validation_limits !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["stage"],
          message: "Discovery-only manifests cannot authorize conversion or include converter/GLB output configuration",
        });
      }
      if (
        value.required_outcome_coverage.outcome !== "resolve_exact_downstream_official_locators"
        || value.required_outcome_coverage.acceptance_gate_eligible
        || value.required_outcome_coverage.required_board_faces.length > 0
        || value.required_outcome_coverage.required_component_ids.length > 0
        || value.required_outcome_coverage.requires_official_component_evidence
        || value.required_outcome_coverage.requires_selectable_component_mappings
        || value.required_outcome_coverage.requires_educational_cards
        || value.required_outcome_coverage.requires_immutable_catalog_publication
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["required_outcome_coverage"],
          message: "Discovery-only manifests must explicitly limit their outcome to exact downstream official locators, not acceptance",
        });
      }
    } else {
      if (!conversionPlanned || value.converter === undefined || value.glb_validation_limits === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["converter"],
          message: "Full real-E2E manifests require a planned conversion, exact converter execution configuration, and GLB limits",
        });
      }
      if (
        value.required_outcome_coverage.outcome !== "first_acceptance_gate"
        || !value.required_outcome_coverage.acceptance_gate_eligible
        || !value.required_outcome_coverage.required_board_faces.includes("front")
        || !value.required_outcome_coverage.required_board_faces.includes("rear")
        || !value.required_outcome_coverage.requires_official_component_evidence
        || !value.required_outcome_coverage.requires_selectable_component_mappings
        || !value.required_outcome_coverage.requires_educational_cards
        || !value.required_outcome_coverage.requires_immutable_catalog_publication
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["required_outcome_coverage"],
          message: "Full real-E2E manifests require complete first-acceptance outcome coverage",
        });
      }
    }
    for (const operation of value.operations) {
      const isNetwork = ["documentation_discovery", "source_inspection", "resource_retrieval"].includes(operation.operation_kind);
      if ((isNetwork && operation.method !== "GET") || (!isNetwork && operation.method !== null)) {
        ctx.addIssue({ code: "custom", path: ["operations"], message: "Network operations require exact GET and non-network operations require null method" });
      }
    }
    const attempts = value.operations.reduce((sum, operation) => sum + operation.required_attempts, 0);
    if (attempts !== value.required_attempt_count) {
      ctx.addIssue({ code: "custom", path: ["required_attempt_count"], message: "Required attempt count must equal planned attempts" });
    }
    const plannedTotals = new Map<string, number>();
    for (const operation of value.operations) {
      plannedTotals.set(
        operation.currency_or_credit,
        (plannedTotals.get(operation.currency_or_credit) ?? 0) + operation.conservative_amount * operation.required_attempts,
      );
    }
    const declaredTotals = new Map<string, number>();
    for (const total of value.conservative_totals) {
      if (declaredTotals.has(total.currency_or_credit)) {
        ctx.addIssue({ code: "custom", path: ["conservative_totals"], message: "Totals must contain one entry per currency or credit" });
      }
      declaredTotals.set(total.currency_or_credit, total.amount);
    }
    if (
      plannedTotals.size !== declaredTotals.size ||
      [...plannedTotals].some(([unit, amount]) => Math.abs((declaredTotals.get(unit) ?? Number.NaN) - amount) > 1e-9)
    ) {
      ctx.addIssue({ code: "custom", path: ["conservative_totals"], message: "Conservative totals must equal all planned attempt reservations" });
    }
    if ((value.state === "blocked") !== (value.blocking_conditions.length > 0)) {
      ctx.addIssue({ code: "custom", path: ["blocking_conditions"], message: "Only blocked manifests may contain unresolved blockers" });
    }
    const plannedNetworkAttempts = value.operations
      .filter((operation) => ["documentation_discovery", "source_inspection", "resource_retrieval"].includes(operation.operation_kind))
      .reduce((sum, operation) => sum + operation.required_attempts, 0);
    const plannedConversionAttempts = value.operations
      .filter((operation) => operation.operation_kind === "cad_conversion")
      .reduce((sum, operation) => sum + operation.required_attempts, 0);
    if (plannedNetworkAttempts > value.limits.network_attempts || plannedConversionAttempts > value.limits.conversion_attempts) {
      ctx.addIssue({ code: "custom", path: ["limits"], message: "Operation limits must cover all planned attempts" });
    }
  })
  .readonly();
export type PreflightManifest = z.infer<typeof PreflightManifestSchema>;

export const PREFLIGHT_REVIEW_DECISIONS = ["approved", "rejected"] as const;
export const PreflightReviewDecisionSchema = z.enum(PREFLIGHT_REVIEW_DECISIONS);

/** Append-only, checksum-bound review. Updating a manifest requires a new review record. */
export const PreflightReviewSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    manifest_id: IdentifierSchema,
    manifest_version: PositiveIntegerSchema,
    manifest_sha256: Sha256Schema,
    decision: PreflightReviewDecisionSchema,
    reviewed_by: IdentifierSchema,
    reviewed_at: DateTimeSchema,
  })
  .readonly();
export type PreflightReview = z.infer<typeof PreflightReviewSchema>;

/** Machine-readable request for an owner decision. It is not an approval record. */
export const PreflightReviewRequestSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    manifest_id: IdentifierSchema,
    manifest_version: PositiveIntegerSchema,
    manifest_sha256: Sha256Schema,
    status: z.literal("pending_user_approval"),
    decision: z.null(),
    requested_at: DateTimeSchema,
    authorization_fields_to_approve: z.strictObject({
      stage: PreflightStageSchema,
      outcome: z.literal("resolve_exact_downstream_official_locators"),
      operation_kinds: z.array(OperationKindSchema).min(1),
      methods: z.array(z.literal("GET")).min(1),
      exact_resources: z.array(ExactResourceSchema).min(1),
      adapter_ids_and_versions: z.array(IdentifierSchema).min(1),
      request_header_profiles: z.array(RequestHeaderProfileReferenceSchema).optional(),
      official_publishers: z.array(IdentifierSchema).min(1),
      official_only: z.literal(true),
      accepted_media_types: z.array(IdentifierSchema).min(1),
      isolation: IsolationControlsSchema,
      limits: PreflightOperationLimitsSchema,
      max_attempts: PositiveIntegerSchema,
      max_amounts: z.array(MonetaryAmountSchema).min(1),
      valid_from: DateTimeSchema,
      valid_until: DateTimeSchema,
    }),
  })
  .readonly();
export type PreflightReviewRequest = z.infer<typeof PreflightReviewRequestSchema>;

export const AUTHORIZATION_KINDS = ["real_network", "paid_external", "real_e2e", "forced_validation"] as const;
export const AuthorizationKindSchema = z.enum(AUTHORIZATION_KINDS);
export const AUTHORIZATION_STATES = ["active", "revoked", "exhausted", "expired"] as const;
export const AuthorizationStateSchema = z.enum(AUTHORIZATION_STATES);

const BudgetScopeShape = {
  operation_kinds: z.array(OperationKindSchema).min(1),
  exact_resources: z.array(ExactResourceSchema).min(1),
  adapter_ids_and_versions: z.array(IdentifierSchema),
  request_header_profiles: z.array(RequestHeaderProfileReferenceSchema).optional(),
  official_publishers: z.array(IdentifierSchema).optional(),
  official_only: z.boolean().optional(),
  converter_id_and_version: IdentifierSchema.nullable(),
  allowed_formats: z.array(IdentifierSchema),
  isolation: IsolationControlsSchema,
  limits: PreflightOperationLimitsSchema,
} as const;

export const BudgetScopeSchema = z.strictObject(BudgetScopeShape).superRefine((value, ctx) => {
  if (
    hasDuplicates(value.operation_kinds) ||
    hasDuplicates(value.exact_resources) ||
    hasDuplicates(value.adapter_ids_and_versions) ||
    hasDuplicates((value.request_header_profiles ?? []).map((profile) => `${profile.id}@${profile.version}:${profile.sha256}`)) ||
    hasDuplicates(value.allowed_formats)
  ) {
    ctx.addIssue({ code: "custom", message: "Budget scope entries must be unique" });
  }
});
export type BudgetScope = z.infer<typeof BudgetScopeSchema>;

export const BudgetAuthorizationSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    kind: AuthorizationKindSchema,
    state: AuthorizationStateSchema,
    preflight_manifest_id: IdentifierSchema.nullable(),
    preflight_manifest_version: PositiveIntegerSchema.nullable(),
    preflight_manifest_sha256: Sha256Schema.nullable(),
    reviewed_by_review_id: IdentifierSchema.nullable(),
    ...BudgetScopeShape,
    max_attempts: PositiveIntegerSchema,
    max_amounts: z.array(MonetaryAmountSchema).min(1),
    valid_from: DateTimeSchema,
    valid_until: DateTimeSchema,
    authorized_by: IdentifierSchema,
    created_at: DateTimeSchema,
  })
  .superRefine((value, ctx) => {
    if (!validInterval(value)) {
      ctx.addIssue({ code: "custom", path: ["valid_until"], message: "Authorization validity must be a positive interval" });
    }
    if (
      hasDuplicates(value.operation_kinds) ||
      hasDuplicates(value.exact_resources) ||
      hasDuplicates(value.adapter_ids_and_versions) ||
      hasDuplicates((value.request_header_profiles ?? []).map((profile) => `${profile.id}@${profile.version}:${profile.sha256}`)) ||
      hasDuplicates(value.official_publishers ?? []) ||
      hasDuplicates(value.allowed_formats) ||
      hasDuplicates(value.max_amounts.map((amount) => amount.currency_or_credit))
    ) {
      ctx.addIssue({ code: "custom", message: "Authorization scope and amount entries must be unique" });
    }
    const preflightReferences = [
      value.preflight_manifest_id,
      value.preflight_manifest_version,
      value.preflight_manifest_sha256,
      value.reviewed_by_review_id,
    ];
    const hasAnyPreflightReference = preflightReferences.some((field) => field !== null);
    const hasAllPreflightReferences = preflightReferences.every((field) => field !== null);
    if (hasAnyPreflightReference && !hasAllPreflightReferences) {
      ctx.addIssue({ code: "custom", message: "Preflight-bound authorization references must be all present or all absent" });
    }
    if (value.kind === "real_e2e" && !hasAllPreflightReferences) {
      for (const field of ["preflight_manifest_id", "preflight_manifest_version", "preflight_manifest_sha256", "reviewed_by_review_id"] as const) {
        if (value[field] === null) {
          ctx.addIssue({ code: "custom", path: [field], message: "Real E2E authorization must reference the approved manifest and review" });
        }
      }
    }
  })
  .readonly();
export type BudgetAuthorization = z.infer<typeof BudgetAuthorizationSchema>;

export const REAL_E2E_ADMISSION_BLOCKERS = [
  "manifest_not_ready",
  "manifest_expired",
  "review_missing_or_rejected",
  "manifest_review_mismatch",
  "authorization_inactive",
  "authorization_expired",
  "authorization_manifest_mismatch",
  "authorization_scope_broadened",
  "authorization_budget_broadened",
  "authorization_limits_weakened",
] as const;
export const RealE2EAdmissionBlockerSchema = z.enum(REAL_E2E_ADMISSION_BLOCKERS);

/**
 * Offline admission record binding an immutable manifest, its review, and a
 * subsequent authorization. Parsing this contract performs no external work.
 */
export const RealE2EAdmissionSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    manifest: PreflightManifestSchema,
    review: PreflightReviewSchema,
    authorization: BudgetAuthorizationSchema,
    requested_at: DateTimeSchema,
    decision: z.enum(["admitted", "rejected"]),
    blocker_codes: z.array(RealE2EAdmissionBlockerSchema),
  })
  .superRefine((value, ctx) => {
    const { manifest, review, authorization } = value;
    const mismatches: string[] = [];
    if (manifest.state !== "ready" || manifest.stage !== "full_real_e2e" || manifest.blocking_conditions.length > 0) mismatches.push("manifest_not_ready");
    if (!dateWithinInterval(value.requested_at, manifest)) mismatches.push("manifest_expired");
    if (review.decision !== "approved") mismatches.push("review_missing_or_rejected");
    if (
      review.manifest_id !== manifest.id ||
      review.manifest_version !== manifest.version ||
      review.manifest_sha256 !== manifest.manifest_sha256
    ) {
      mismatches.push("manifest_review_mismatch");
    }
    if (authorization.kind !== "real_e2e" || authorization.state !== "active") mismatches.push("authorization_inactive");
    if (!dateWithinInterval(value.requested_at, authorization)) mismatches.push("authorization_expired");
    if (
      authorization.preflight_manifest_id !== manifest.id ||
      authorization.preflight_manifest_version !== manifest.version ||
      authorization.preflight_manifest_sha256 !== manifest.manifest_sha256 ||
      authorization.reviewed_by_review_id !== review.id
    ) {
      mismatches.push("authorization_manifest_mismatch");
    }

    const manifestOperationKinds = new Set(manifest.operations.map((operation) => operation.operation_kind));
    const manifestResources = new Set(manifest.operations.map((operation) => operation.exact_resource));
    const manifestAdapters = new Set(
      manifest.resources.map((resource) => `${resource.source_adapter_id}@${resource.source_adapter_version}`),
    );
    const manifestHeaderProfiles = new Set(
      manifest.resources.flatMap((resource) => resource.request_header_profile === undefined
        ? []
        : [`${resource.request_header_profile.id}@${resource.request_header_profile.version}:${resource.request_header_profile.sha256}`]),
    );
    const manifestFormats = new Set([
      ...manifest.resources.flatMap((resource) => resource.accepted_media_types),
      ...(manifest.converter?.allowed_input_formats ?? []),
      ...(manifest.converter === undefined ? [] : [manifest.converter.output_format]),
    ]);
    const converterIdentity = manifest.converter === undefined ? null : `${manifest.converter.id}@${manifest.converter.version}`;
    const authorizationHeaderProfiles = new Set((authorization.request_header_profiles ?? []).map((profile) =>
      `${profile.id}@${profile.version}:${profile.sha256}`));
    const scopeBroadened =
      authorization.operation_kinds.some((kind) => !manifestOperationKinds.has(kind)) ||
      authorization.exact_resources.some((resource) => !manifestResources.has(resource)) ||
      authorization.adapter_ids_and_versions.some((adapter) => !manifestAdapters.has(adapter)) ||
      authorizationHeaderProfiles.size !== manifestHeaderProfiles.size ||
      [...authorizationHeaderProfiles].some((profile) => !manifestHeaderProfiles.has(profile)) ||
      authorization.allowed_formats.some((format) => !manifestFormats.has(format)) ||
      authorization.converter_id_and_version !== converterIdentity;
    if (scopeBroadened) mismatches.push("authorization_scope_broadened");

    const manifestTotals = new Map(
      manifest.conservative_totals.map((amount) => [amount.currency_or_credit, amount.amount] as const),
    );
    const budgetBroadened =
      authorization.max_attempts > manifest.required_attempt_count ||
      authorization.max_amounts.some(
        (amount) => amount.amount > (manifestTotals.get(amount.currency_or_credit) ?? Number.NEGATIVE_INFINITY),
      ) ||
      Date.parse(authorization.valid_from) < Date.parse(manifest.valid_from) ||
      Date.parse(authorization.valid_until) > Date.parse(manifest.valid_until);
    if (budgetBroadened) mismatches.push("authorization_budget_broadened");

    const limitKeys: Array<keyof OperationLimits> = [
      "network_attempts",
      "conversion_attempts",
      "concurrent_operations",
      "redirects",
      "response_bytes",
      "decompressed_bytes",
      "operation_timeout_ms",
      "converter_cpu_ms",
      "converter_output_bytes",
    ];
    const weakerLimits =
      limitKeys.some((key) => manifest.limits[key] === undefined || authorization.limits[key] > manifest.limits[key]!) ||
      authorization.isolation.workspace_policy !== manifest.isolation.workspace_policy ||
      authorization.isolation.process_policy !== manifest.isolation.process_policy ||
      authorization.isolation.network_egress_policy !== manifest.isolation.network_egress_policy ||
      authorization.isolation.credential_policy !== manifest.isolation.credential_policy;
    if (weakerLimits) mismatches.push("authorization_limits_weakened");

    if (value.decision === "admitted") {
      if (value.blocker_codes.length > 0) {
        ctx.addIssue({ code: "custom", path: ["blocker_codes"], message: "Admitted runs cannot retain blockers" });
      }
      if (mismatches.length > 0) {
        ctx.addIssue({ code: "custom", message: `Real E2E admission mismatch: ${[...new Set(mismatches)].join(", ")}` });
      }
    } else if (value.blocker_codes.length === 0) {
      ctx.addIssue({ code: "custom", path: ["blocker_codes"], message: "Rejected runs must record at least one stable blocker" });
    }
  })
  .readonly();
export type RealE2EAdmission = z.infer<typeof RealE2EAdmissionSchema>;

export const RESERVATION_STATES = ["reserved", "settled", "released", "retained", "rejected"] as const;
export const AttemptReservationStateSchema = z.enum(RESERVATION_STATES);

export const AttemptReservationSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    authorization_id: IdentifierSchema,
    operation_id: IdentifierSchema,
    operation_kind: OperationKindSchema,
    exact_resource: ExactResourceSchema,
    adapter_id_and_version: IdentifierSchema.nullable(),
    request_header_profile: RequestHeaderProfileReferenceSchema.nullable().optional(),
    converter_id_and_version: IdentifierSchema.nullable(),
    format: IdentifierSchema.nullable(),
    reserved_amount: NonNegativeAmountSchema,
    currency_or_credit: IdentifierSchema,
    attempt_number: PositiveIntegerSchema,
    state: AttemptReservationStateSchema,
    created_at: DateTimeSchema,
  })
  .readonly();
export type AttemptReservation = z.infer<typeof AttemptReservationSchema>;

export const CREDIT_RECORD_KINDS = ["reservation", "settlement", "release", "retention", "rejection"] as const;
export const CreditRecordKindSchema = z.enum(CREDIT_RECORD_KINDS);

export const ProviderUsageMetricSchema = z.strictObject({
  name: IdentifierSchema,
  quantity: NonNegativeAmountSchema,
  unit: IdentifierSchema,
});

export const CreditRecordSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    authorization_id: IdentifierSchema,
    reservation_id: IdentifierSchema.nullable(),
    operation_id: IdentifierSchema,
    kind: CreditRecordKindSchema,
    reserved_amount: NonNegativeAmountSchema,
    charged_amount: NonNegativeAmountSchema.nullable(),
    released_amount: NonNegativeAmountSchema.nullable(),
    currency_or_credit: IdentifierSchema,
    provider_usage: z.array(ProviderUsageMetricSchema).nullable(),
    provider_usage_cost: NonNegativeAmountSchema.nullable(),
    rate_basis_version: IdentifierSchema.nullable(),
    remaining_amount: NonNegativeAmountSchema,
    remaining_attempts: NonNegativeIntegerSchema,
    operational_record_id: IdentifierSchema,
    created_at: DateTimeSchema,
  })
  .superRefine((value, ctx) => {
    if (value.provider_usage === null && value.provider_usage_cost !== null) {
      ctx.addIssue({ code: "custom", path: ["provider_usage_cost"], message: "Usage-based cost requires provider-reported usage" });
    }
    if (value.provider_usage_cost !== null && value.rate_basis_version === null) {
      ctx.addIssue({ code: "custom", path: ["rate_basis_version"], message: "Usage-based cost requires a versioned rate basis" });
    }
  })
  .readonly();
export type CreditRecord = z.infer<typeof CreditRecordSchema>;

export const CATALOG_MATCH_RESULTS = ["accepted", "rejected", "manual_review", "invalidated"] as const;
export const CatalogMatchResultSchema = z.enum(CATALOG_MATCH_RESULTS);
export const CATALOG_MATCH_REASON_CODES = [
  "verified_identity_match",
  "catalog_entry_missing",
  "active_analysis_missing",
  "manufacturer_not_verified",
  "commercial_model_not_verified",
  "identity_mismatch",
  "partial_name_only",
  "family_only",
  "image_similarity_only",
  "unknown_revision",
  "unknown_variant",
  "unknown_sku",
  "applicability_mismatch",
  "applicability_expired",
  "schema_incompatible",
  "rules_incompatible",
  "source_not_reusable",
  "projection_invalid",
  "artifact_missing",
  "artifact_inactive",
  "checksum_changed",
  "unresolved_contradiction",
  "artifact_integrity_failed",
  "manual_review_required",
] as const;
export const CatalogMatchReasonCodeSchema = z.enum(CATALOG_MATCH_REASON_CODES);

export const ComparedIdentityAttributeSchema = z.strictObject({
  path: IdentifierSchema,
  requested_value: z.string().nullable(),
  catalog_value: z.string().nullable(),
  officially_verified: z.boolean(),
  compatible: z.boolean(),
});

export const CatalogMatchDecisionSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    isolated_analysis_version_id: IdentifierSchema,
    catalog_entry_id: IdentifierSchema.nullable(),
    catalog_analysis_version_id: IdentifierSchema.nullable(),
    result: CatalogMatchResultSchema,
    reason_codes: z.array(CatalogMatchReasonCodeSchema).min(1),
    compared_attributes: z.array(ComparedIdentityAttributeSchema),
    reused_source_ids: z.array(IdentifierSchema),
    reused_artifact_ids: z.array(IdentifierSchema),
    decided_at: DateTimeSchema,
  })
  .superRefine((value, ctx) => {
    if (value.result === "accepted") {
      if (value.catalog_entry_id === null || value.catalog_analysis_version_id === null) {
        ctx.addIssue({ code: "custom", message: "Accepted reuse requires an exact catalog entry and immutable version" });
      }
      if (value.reason_codes.some((reason) => reason !== "verified_identity_match")) {
        ctx.addIssue({ code: "custom", message: "Accepted reuse cannot contain mismatch or invalidation reasons" });
      }
      for (const requiredPath of ["identity.manufacturer", "identity.commercial_model"] as const) {
        const attribute = value.compared_attributes.find((candidate) => candidate.path === requiredPath);
        if (
          attribute === undefined ||
          !attribute.officially_verified ||
          !attribute.compatible ||
          attribute.requested_value === null ||
          attribute.catalog_value === null ||
          attribute.requested_value !== attribute.catalog_value
        ) {
          ctx.addIssue({ code: "custom", path: ["compared_attributes"], message: `Accepted reuse requires an exact officially verified ${requiredPath}` });
        }
      }
      if (value.compared_attributes.some((attribute) => !attribute.compatible)) {
        ctx.addIssue({ code: "custom", path: ["compared_attributes"], message: "Accepted reuse cannot contain an incompatible discriminator" });
      }
    }
    if (value.result !== "accepted" && (value.reused_source_ids.length > 0 || value.reused_artifact_ids.length > 0)) {
      ctx.addIssue({ code: "custom", message: "Rejected or invalidated matches cannot expose reusable records" });
    }
  })
  .readonly();
export type CatalogMatchDecision = z.infer<typeof CatalogMatchDecisionSchema>;

export const PROCESSING_JOB_KINDS = ["initial_analysis", "reanalysis"] as const;
export const ProcessingJobKindSchema = z.enum(PROCESSING_JOB_KINDS);
export const PROCESSING_JOB_STATES = [
  "queued",
  "matching_catalog",
  "discovering_sources",
  "retrieving_sources",
  "normalizing_evidence",
  "verifying_identity",
  "discovering_cad",
  "retrieving_cad",
  "converting_cad",
  "building_fallback",
  "validating_geometry",
  "compiling_cards",
  "publishing",
  "blocked_authorization",
  "retryable_failure",
  "failed",
  "ready",
  "partial",
  "superseded",
] as const;
export const ProcessingJobStateSchema = z.enum(PROCESSING_JOB_STATES);
export type ProcessingJobState = z.infer<typeof ProcessingJobStateSchema>;

export const ProcessingJobSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    analysis_version_id: IdentifierSchema,
    predecessor_analysis_version_id: IdentifierSchema.nullable(),
    kind: ProcessingJobKindSchema,
    fingerprint: Sha256Schema,
    state: ProcessingJobStateSchema,
    current_step: IdentifierSchema.nullable(),
    lease_owner: IdentifierSchema.nullable(),
    lease_until: DateTimeSchema.nullable(),
    catalog_entry_id: IdentifierSchema.nullable(),
    created_at: DateTimeSchema,
    updated_at: DateTimeSchema,
  })
  .superRefine((value, ctx) => {
    if ((value.kind === "reanalysis") !== (value.predecessor_analysis_version_id !== null)) {
      ctx.addIssue({
        code: "custom",
        path: ["predecessor_analysis_version_id"],
        message: "Reanalysis requires a predecessor; initial analysis must remain isolated",
      });
    }
    if (Date.parse(value.updated_at) < Date.parse(value.created_at)) {
      ctx.addIssue({ code: "custom", path: ["updated_at"], message: "Job updates cannot predate creation" });
    }
    const isolatedStates: ProcessingJobState[] = ["queued", "matching_catalog"];
    if (isolatedStates.includes(value.state) && value.catalog_entry_id !== null) {
      ctx.addIssue({ code: "custom", path: ["catalog_entry_id"], message: "Catalog links require an accepted match" });
    }
    if ((value.lease_owner === null) !== (value.lease_until === null)) {
      ctx.addIssue({ code: "custom", path: ["lease_owner"], message: "Lease owner and expiry must be present together" });
    }
  });
export type ProcessingJob = z.infer<typeof ProcessingJobSchema>;

export const ProcessingTransitionSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    job_id: IdentifierSchema,
    from_state: ProcessingJobStateSchema.nullable(),
    to_state: ProcessingJobStateSchema,
    reason_code: IdentifierSchema,
    occurred_at: DateTimeSchema,
  })
  .readonly();
export type ProcessingTransition = z.infer<typeof ProcessingTransitionSchema>;

export const ReanalysisRequestSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  reason: SafeTextSchema,
  requested_from_analysis_version_id: IdentifierSchema,
});
export type ReanalysisRequest = z.infer<typeof ReanalysisRequestSchema>;

export const VALIDATION_CATEGORIES = ["deterministic", "fixture", "simulated", "skipped", "real", "unauthorized"] as const;
export const ValidationCategorySchema = z.enum(VALIDATION_CATEGORIES);
export type ValidationCategory = z.infer<typeof ValidationCategorySchema>;
export const VALIDATION_RESULTS = ["passed", "failed", "unvalidated", "in_progress"] as const;
export const ValidationResultSchema = z.enum(VALIDATION_RESULTS);
export const VALIDATION_CACHE_STATUSES = ["miss", "hit", "joined", "forced"] as const;
export const ValidationCacheStatusSchema = z.enum(VALIDATION_CACHE_STATUSES);
export const VALIDATION_TRIGGERS = ["manual", "hook", "checkpoint", "api"] as const;
export const ValidationTriggerSchema = z.enum(VALIDATION_TRIGGERS);

export const ValidationCheckResultSchema = z
  .strictObject({
    check_id: IdentifierSchema,
    category: ValidationCategorySchema,
    result: z.enum(["passed", "failed", "unvalidated", "skipped"]),
    failure: OperationFailureSchema.nullable(),
    duration_ms: NonNegativeIntegerSchema,
  })
  .superRefine((value, ctx) => {
    if (value.result === "failed" && value.failure === null) {
      ctx.addIssue({ code: "custom", path: ["failure"], message: "Failed checks require failure details" });
    }
    if (value.result !== "failed" && value.failure !== null) {
      ctx.addIssue({ code: "custom", path: ["failure"], message: "Only failed checks may contain failure details" });
    }
  });

export const ValidationRequestSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  fingerprint: Sha256Schema,
  check_set_hash: Sha256Schema,
  required_check_ids: z.array(IdentifierSchema).min(1),
  trigger: ValidationTriggerSchema,
  forced_authorization_id: IdentifierSchema.nullable(),
});
export type ValidationRequest = z.infer<typeof ValidationRequestSchema>;

/** Append-only attachment used to converge hook and manual requests on one result. */
export const ValidationRequestAttachmentSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    fingerprint: Sha256Schema,
    check_set_hash: Sha256Schema,
    trigger: ValidationTriggerSchema,
    requested_at: DateTimeSchema,
    validation_record_id: IdentifierSchema.nullable(),
  })
  .readonly();
export type ValidationRequestAttachment = z.infer<typeof ValidationRequestAttachmentSchema>;

export const FinalValidationResultSchema = z.enum(["passed", "failed", "unvalidated"]);

export const ValidationRecordSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    operational_record_id: IdentifierSchema,
    fingerprint: Sha256Schema,
    check_set_hash: Sha256Schema,
    request_ids: z.array(IdentifierSchema).min(1),
    checks: z.array(ValidationCheckResultSchema).min(1),
    pass_count: NonNegativeIntegerSchema,
    failure_count: NonNegativeIntegerSchema,
    duration_ms: NonNegativeIntegerSchema,
    triggers: z.array(ValidationTriggerSchema).min(1),
    cache_status: ValidationCacheStatusSchema,
    result: FinalValidationResultSchema,
    prior_record_id: IdentifierSchema.nullable(),
    forced_authorization_id: IdentifierSchema.nullable(),
    created_at: DateTimeSchema,
  })
  .superRefine((value, ctx) => {
    const passCount = value.checks.filter((check) => check.result === "passed").length;
    const failureCount = value.checks.filter((check) => check.result === "failed").length;
    if (passCount !== value.pass_count || failureCount !== value.failure_count) {
      ctx.addIssue({ code: "custom", message: "Validation counts must equal the recorded check results" });
    }
    const expectedResult =
      failureCount > 0
        ? "failed"
        : value.checks.some((check) => check.result === "unvalidated" || check.result === "skipped")
          ? "unvalidated"
          : "passed";
    if (value.result !== expectedResult) {
      ctx.addIssue({ code: "custom", path: ["result"], message: "Final validation result must be derived from all check outcomes" });
    }
    if (hasDuplicates(value.request_ids) || hasDuplicates(value.checks.map((check) => check.check_id)) || hasDuplicates(value.triggers)) {
      ctx.addIssue({ code: "custom", message: "Validation requests, checks, and triggers must be unique" });
    }
    if (value.cache_status === "joined" && value.request_ids.length < 2) {
      ctx.addIssue({ code: "custom", path: ["request_ids"], message: "Joined validation records require every attached request" });
    }
    if (value.cache_status === "hit" && (value.prior_record_id === null || value.result !== "passed")) {
      ctx.addIssue({ code: "custom", message: "Validation cache hits must link an exact successful record" });
    }
    if (value.cache_status === "forced" && (value.forced_authorization_id === null || value.prior_record_id === null)) {
      ctx.addIssue({ code: "custom", message: "Forced validation requires authorization and a linked prior record" });
    }
    if (value.cache_status !== "forced" && value.forced_authorization_id !== null) {
      ctx.addIssue({ code: "custom", path: ["forced_authorization_id"], message: "Only forced validation may reference forced authorization" });
    }
    if ((value.cache_status === "miss" || value.cache_status === "joined") && value.prior_record_id !== null) {
      ctx.addIssue({ code: "custom", path: ["prior_record_id"], message: "Only cache hits and forced repeats link prior records" });
    }
  })
  .readonly();
export type ValidationRecord = z.infer<typeof ValidationRecordSchema>;

export const REAL_RUN_STEP_CATEGORIES = ["real", "fixture", "simulated", "skipped", "unauthorized"] as const;
export const RealRunStepCategorySchema = z.enum(REAL_RUN_STEP_CATEGORIES);

export const RealRunStepReportSchema = z
  .strictObject({
    step_id: IdentifierSchema,
    category: RealRunStepCategorySchema,
    result: z.enum(["passed", "failed", "unvalidated"]),
    operation_id: IdentifierSchema.nullable(),
    reservation_id: IdentifierSchema.nullable(),
    failure_code: IdentifierSchema.nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.category !== "real" && value.result !== "unvalidated") {
      ctx.addIssue({ code: "custom", path: ["result"], message: "Fixture, simulated, skipped, and unauthorized real steps remain unvalidated" });
    }
    if (value.category === "real" && (value.operation_id === null || value.reservation_id === null)) {
      ctx.addIssue({ code: "custom", message: "Real steps require their operation and per-attempt reservation" });
    }
    if (value.result === "failed" && value.failure_code === null) {
      ctx.addIssue({ code: "custom", path: ["failure_code"], message: "Failed real steps require a stable failure code" });
    }
    if (value.result === "passed" && value.failure_code !== null) {
      ctx.addIssue({ code: "custom", path: ["failure_code"], message: "Passed real steps cannot contain a failure code" });
    }
  });

export const ACCEPTANCE_MISSING_CATEGORIES = [
  "missing_face_evidence",
  "missing_source",
  "missing_attribute",
  "missing_geometry_mapping",
  "missing_card",
  "missing_real_step",
  "missing_review",
  "missing_authorization",
  "missing_reservation",
  "artifact_integrity_failed",
  "glb_validation_failed",
] as const;
export const AcceptanceMissingCategorySchema = z.enum(ACCEPTANCE_MISSING_CATEGORIES);

export const AcceptanceMissingItemSchema = z.strictObject({
  category: AcceptanceMissingCategorySchema,
  entity_id: IdentifierSchema.nullable(),
  detail: SafeTextSchema,
});

export const AcceptanceFaceReportSchema = z.strictObject({
  face: z.enum(["front", "rear"]),
  evidence_supported: z.boolean(),
  geometry_record_id: IdentifierSchema.nullable(),
  evidence_ids: z.array(IdentifierSchema),
});

export const AcceptanceComponentReportSchema = z.strictObject({
  component_id: IdentifierSchema,
  official_evidence_id: IdentifierSchema.nullable(),
  selectable_mapping_id: IdentifierSchema.nullable(),
  educational_card_id: IdentifierSchema.nullable(),
});

export const FirstAcceptanceGateReportSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    real_e2e_run_id: IdentifierSchema,
    validation_category: ValidationCategorySchema,
    outcome: z.enum(["passed", "failed", "unvalidated"]),
    catalog_entry_id: IdentifierSchema.nullable(),
    analysis_version_id: IdentifierSchema.nullable(),
    key_component_manifest_id: IdentifierSchema,
    key_component_manifest_version: PositiveIntegerSchema,
    preflight_manifest_id: IdentifierSchema.nullable(),
    preflight_manifest_sha256: Sha256Schema.nullable(),
    preflight_review_id: IdentifierSchema.nullable(),
    budget_authorization_id: IdentifierSchema.nullable(),
    faces: z.array(AcceptanceFaceReportSchema).length(2),
    components: z.array(AcceptanceComponentReportSchema).min(1),
    steps: z.array(RealRunStepReportSchema).min(1),
    missing_items: z.array(AcceptanceMissingItemSchema),
    created_at: DateTimeSchema,
  })
  .superRefine((value, ctx) => {
    const faceSet = new Set(value.faces.map((face) => face.face));
    if (faceSet.size !== 2 || !faceSet.has("front") || !faceSet.has("rear")) {
      ctx.addIssue({ code: "custom", path: ["faces"], message: "Gate reports require one front and one rear face" });
    }
    const completeFaces = value.faces.every((face) => face.evidence_supported && face.geometry_record_id !== null && face.evidence_ids.length > 0);
    const completeComponents = value.components.every(
      (component) =>
        component.official_evidence_id !== null && component.selectable_mapping_id !== null && component.educational_card_id !== null,
    );
    const allStepsReal = value.steps.every(
      (step) => step.category === "real" && step.result === "passed" && step.operation_id !== null && step.reservation_id !== null,
    );
    const hasAdmissionRecords =
      value.preflight_manifest_id !== null &&
      value.preflight_manifest_sha256 !== null &&
      value.preflight_review_id !== null &&
      value.budget_authorization_id !== null;
    if (value.outcome === "passed") {
      if (value.validation_category !== "real" || !completeFaces || !completeComponents || !allStepsReal || !hasAdmissionRecords || value.missing_items.length > 0) {
        ctx.addIssue({ code: "custom", message: "Only a complete, authorized, fully real run can pass the First Acceptance Gate" });
      }
    }
    if (value.validation_category !== "real" && value.outcome !== "unvalidated") {
      ctx.addIssue({ code: "custom", message: "Non-real validation categories must remain unvalidated for the gate" });
    }
    if (value.outcome !== "passed" && value.missing_items.length === 0) {
      ctx.addIssue({ code: "custom", path: ["missing_items"], message: "Failed or unvalidated gate reports must itemize blockers" });
    }
  })
  .readonly();
export type FirstAcceptanceGateReport = z.infer<typeof FirstAcceptanceGateReportSchema>;

export const CATALOG_HTTP_ERROR_CODES = [
  "invalid_contract",
  "unsupported_identification_version",
  "analysis_not_found",
  "idempotency_conflict",
  "artifact_not_active",
  "artifact_not_found",
  "artifact_pending",
  "artifact_quarantined",
  "artifact_failed",
  "artifact_media_not_allowed",
  "artifact_range_not_satisfiable",
  "authorization_required",
  "authorization_rejected",
  "budget_exceeded",
  "operation_in_progress",
  "preflight_invalid",
  "preflight_review_required",
  "validation_not_found",
  "internal_error",
] as const;
export const CatalogHttpErrorCodeSchema = z.enum(CATALOG_HTTP_ERROR_CODES);

export const CatalogHttpErrorSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  error: z.strictObject({
    code: CatalogHttpErrorCodeSchema,
    message: SafeTextSchema,
    retryable: z.boolean(),
  }),
  correlation_id: IdentifierSchema,
});
export type CatalogHttpError = z.infer<typeof CatalogHttpErrorSchema>;

export const CreateAnalysisRequestSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  identification_result: IdentificationResultSchema,
});
export type CreateAnalysisRequest = z.infer<typeof CreateAnalysisRequestSchema>;

export const AnalysisAcceptedResponseSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  analysis_id: IdentifierSchema,
  state: ProcessingJobStateSchema,
  correlation_id: IdentifierSchema,
});
export type AnalysisAcceptedResponse = z.infer<typeof AnalysisAcceptedResponseSchema>;

export const RedactedFailureProjectionSchema = z.strictObject({
  category: FailureCategorySchema,
  code: IdentifierSchema,
  retryable: z.boolean(),
});

export const RedactedTransitionProjectionSchema = z.strictObject({
  from_state: ProcessingJobStateSchema.nullable(),
  to_state: ProcessingJobStateSchema,
  reason_code: IdentifierSchema,
  occurred_at: DateTimeSchema,
});

export const AnalysisStatusProjectionSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  analysis_id: IdentifierSchema,
  state: ProcessingJobStateSchema,
  current_step: IdentifierSchema.nullable(),
  transitions: z.array(RedactedTransitionProjectionSchema),
  warning_codes: z.array(IdentifierSchema),
  failure: RedactedFailureProjectionSchema.nullable(),
  catalog_entry_id: IdentifierSchema.nullable(),
  analysis_version_id: IdentifierSchema,
  correlation_id: IdentifierSchema,
});
export type AnalysisStatusProjection = z.infer<typeof AnalysisStatusProjectionSchema>;

export const RedactedOperationalRecordProjectionSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  id: IdentifierSchema,
  kind: OperationKindSchema,
  started_at: DateTimeSchema,
  duration_ms: NonNegativeIntegerSchema,
  result: OperationResultSchema,
  warning_codes: z.array(IdentifierSchema),
  failure: RedactedFailureProjectionSchema.nullable(),
  correlation_id: IdentifierSchema,
});
export type RedactedOperationalRecordProjection = z.infer<typeof RedactedOperationalRecordProjectionSchema>;

export const BudgetAuthorizationProjectionSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  id: IdentifierSchema,
  kind: AuthorizationKindSchema,
  state: AuthorizationStateSchema,
  operation_kinds: z.array(OperationKindSchema),
  resource_count: NonNegativeIntegerSchema,
  max_attempts: PositiveIntegerSchema,
  max_amounts: z.array(MonetaryAmountSchema),
  valid_from: DateTimeSchema,
  valid_until: DateTimeSchema,
});
export type BudgetAuthorizationProjection = z.infer<typeof BudgetAuthorizationProjectionSchema>;

export const CreditRecordProjectionSchema = z.strictObject({
  schema_version: SchemaVersionSchema,
  id: IdentifierSchema,
  kind: CreditRecordKindSchema,
  reserved_amount: NonNegativeAmountSchema,
  charged_amount: NonNegativeAmountSchema.nullable(),
  released_amount: NonNegativeAmountSchema.nullable(),
  currency_or_credit: IdentifierSchema,
  remaining_amount: NonNegativeAmountSchema,
  remaining_attempts: NonNegativeIntegerSchema,
  created_at: DateTimeSchema,
});
export type CreditRecordProjection = z.infer<typeof CreditRecordProjectionSchema>;

export const ValidationProjectionSchema = z
  .strictObject({
    schema_version: SchemaVersionSchema,
    id: IdentifierSchema,
    categories: z.array(ValidationCategorySchema).min(1),
    checks: z.array(
      z.strictObject({
        check_id: IdentifierSchema,
        category: ValidationCategorySchema,
        result: z.enum(["passed", "failed", "unvalidated", "skipped"]),
      }),
    ),
    pass_count: NonNegativeIntegerSchema,
    failure_count: NonNegativeIntegerSchema,
    cache_status: ValidationCacheStatusSchema,
    result: ValidationResultSchema,
    duration_ms: NonNegativeIntegerSchema,
  })
  .superRefine((value, ctx) => {
    const passCount = value.checks.filter((check) => check.result === "passed").length;
    const failureCount = value.checks.filter((check) => check.result === "failed").length;
    if (passCount !== value.pass_count || failureCount !== value.failure_count) {
      ctx.addIssue({ code: "custom", message: "Projected validation counts must equal projected check results" });
    }
    const projectedCategories = new Set(value.checks.map((check) => check.category));
    if (hasDuplicates(value.categories) || value.categories.some((category) => !projectedCategories.has(category))) {
      ctx.addIssue({ code: "custom", path: ["categories"], message: "Projected categories must be distinct and present in the checks" });
    }
    if (value.result !== "in_progress") {
      const expected =
        failureCount > 0
          ? "failed"
          : value.checks.some((check) => check.result === "unvalidated" || check.result === "skipped")
            ? "unvalidated"
            : "passed";
      if (value.result !== expected) {
        ctx.addIssue({ code: "custom", path: ["result"], message: "Projected final result must match its checks" });
      }
    }
  });
export type ValidationProjection = z.infer<typeof ValidationProjectionSchema>;

export const RequestValidationResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({
    schema_version: SchemaVersionSchema,
    status: z.literal("accepted"),
    validation_id: IdentifierSchema,
    correlation_id: IdentifierSchema,
  }),
  z.strictObject({
    schema_version: SchemaVersionSchema,
    status: z.literal("cached"),
    validation: ValidationProjectionSchema,
    correlation_id: IdentifierSchema,
  }),
  z.strictObject({
    schema_version: SchemaVersionSchema,
    status: z.literal("in_progress"),
    validation_id: IdentifierSchema,
    correlation_id: IdentifierSchema,
  }),
]);
export type RequestValidationResponse = z.infer<typeof RequestValidationResponseSchema>;
