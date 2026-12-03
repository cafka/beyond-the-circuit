import { describe, expect, it } from "vitest";
import {
  AnalysisStatusProjectionSchema,
  AttemptReservationSchema,
  BudgetAuthorizationSchema,
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  CatalogHttpErrorSchema,
  CatalogMatchDecisionSchema,
  CreditRecordSchema,
  FirstAcceptanceGateReportSchema,
  IdempotencyRecordSchema,
  OfficialCadSearchReportSchema,
  PreflightManifestSchema,
  PreflightReviewRequestSchema,
  PreflightReviewSchema,
  ProcessingJobSchema,
  RealE2EAdmissionSchema,
  RedactedOperationalRecordProjectionSchema,
  RequestValidationResponseSchema,
  ResourceAttemptOutcomeSchema,
  ValidationRecordSchema,
  ValidationRequestAttachmentSchema,
} from "../src";

const V = CATALOG_OPERATIONS_SCHEMA_VERSION;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const START = "2026-12-02T10:00:00.000Z";
const END = "2026-12-03T10:00:00.000Z";

const isolation = {
  workspace_policy: "isolated-workspace-v1",
  process_policy: "restricted-process-v1",
  network_egress_policy: "allowlisted-egress-v1",
  credential_policy: "backend-secrets-only-v1",
};

const limits = {
  network_attempts: 2,
  conversion_attempts: 1,
  concurrent_operations: 1,
  redirects: 2,
  response_bytes: 1_000_000,
  decompressed_bytes: 2_000_000,
  operation_timeout_ms: 10_000,
  converter_cpu_ms: 20_000,
  converter_output_bytes: 3_000_000,
};

const storage = {
  catalog_database_path: "C:/btc/catalog/catalog.sqlite",
  artifact_root: "C:/btc/catalog-artifacts",
  private_working_root: "C:/btc/catalog-workspaces",
};

const glbLimits = {
  max_bytes: 3_000_000,
  max_nodes: 10_000,
  max_meshes: 5_000,
  max_materials: 5_000,
  max_buffers: 16,
  max_buffer_views: 20_000,
  max_accessors: 20_000,
  max_primitives: 20_000,
  max_triangles: 1_000_000,
  max_textures: 512,
  max_images: 512,
  max_dimension_mm: 1_000,
  allowed_extensions: [],
};

function manifest() {
  return {
    schema_version: V,
    preflight_contract_version: "2.0" as const,
    id: "preflight-1",
    version: 1,
    manifest_sha256: SHA_A,
    stage: "full_real_e2e" as const,
    state: "ready" as const,
    created_at: START,
    valid_from: START,
    valid_until: END,
    identification_result: { artifact_id: "identification-1", sha256: SHA_B, schema_version: "1.0" },
    photographs: [{ artifact_id: "photo-front", sha256: SHA_A, label: "front" }],
    resources: [
      {
        operation_kind: "download" as const,
        resource_kind: "cad",
        exact_locator: "https://example.invalid/board.step",
        source_adapter_id: "official-source",
        source_adapter_version: "1.0",
        publisher: "Official Publisher",
        official_only: true as const,
        accepted_media_types: ["model/step"],
      },
    ],
    storage,
    converter: {
      id: "converter",
      version: "1.0",
      executable_id: "converter-cli",
      executable_version: "1.0",
      executable_path: "C:/tools/converter.exe",
      fixed_arguments: ["--input", "{input}", "--output", "{output}"],
      shell: false as const,
      allowed_input_formats: ["step"],
      output_format: "glb" as const,
    },
    glb_validation_limits: glbLimits,
    isolation,
    limits,
    operations: [
      {
        operation_kind: "resource_retrieval" as const,
        method: "GET" as const,
        exact_resource: "https://example.invalid/board.step",
        required_attempts: 2,
        conservative_amount: 0,
        currency_or_credit: "USD",
      },
      {
        operation_kind: "cad_conversion" as const,
        method: null,
        exact_resource: "artifact:cad-1",
        required_attempts: 1,
        conservative_amount: 0.25,
        currency_or_credit: "USD",
      },
    ],
    conservative_totals: [{ amount: 0.25, currency_or_credit: "USD" }],
    required_attempt_count: 3,
    rate_basis_version: "rates-2026-12",
    deterministic_prerequisite_record_id: "validation-1",
    required_outcome_coverage: {
      outcome: "first_acceptance_gate" as const,
      acceptance_gate_eligible: true,
      required_official_resource_kinds: ["cad", "component_evidence"],
      required_board_faces: ["front" as const, "rear" as const],
      required_component_ids: ["component-1"],
      requires_official_component_evidence: true,
      requires_selectable_component_mappings: true,
      requires_educational_cards: true,
      requires_immutable_catalog_publication: true,
    },
    blocking_conditions: [],
    known_downstream_blocking_conditions: [],
  };
}

function authorization() {
  return {
    schema_version: V,
    id: "auth-1",
    kind: "real_e2e" as const,
    state: "active" as const,
    preflight_manifest_id: "preflight-1",
    preflight_manifest_version: 1,
    preflight_manifest_sha256: SHA_A,
    reviewed_by_review_id: "review-1",
    operation_kinds: ["resource_retrieval" as const, "cad_conversion" as const],
    exact_resources: ["https://example.invalid/board.step", "artifact:cad-1"],
    adapter_ids_and_versions: ["official-source@1.0"],
    converter_id_and_version: "converter@1.0",
    allowed_formats: ["step", "glb"],
    isolation,
    limits,
    max_attempts: 3,
    max_amounts: [{ amount: 0.25, currency_or_credit: "USD" }],
    valid_from: START,
    valid_until: END,
    authorized_by: "owner",
    created_at: START,
  };
}

function preflightReview() {
  return {
    schema_version: V,
    id: "review-1",
    manifest_id: "preflight-1",
    manifest_version: 1,
    manifest_sha256: SHA_A,
    decision: "approved" as const,
    reviewed_by: "owner",
    reviewed_at: START,
  };
}

function passingGate() {
  return {
    schema_version: V,
    id: "gate-1",
    real_e2e_run_id: "run-1",
    validation_category: "real" as const,
    outcome: "passed" as const,
    catalog_entry_id: "catalog-1",
    analysis_version_id: "analysis-v1",
    key_component_manifest_id: "manifest-components-1",
    key_component_manifest_version: 1,
    preflight_manifest_id: "preflight-1",
    preflight_manifest_sha256: SHA_A,
    preflight_review_id: "review-1",
    budget_authorization_id: "auth-1",
    faces: [
      { face: "front" as const, evidence_supported: true, geometry_record_id: "geometry-front", evidence_ids: ["e-front"] },
      { face: "rear" as const, evidence_supported: true, geometry_record_id: "geometry-rear", evidence_ids: ["e-rear"] },
    ],
    components: [
      {
        component_id: "component-1",
        official_evidence_id: "e-component",
        selectable_mapping_id: "mapping-1",
        educational_card_id: "card-1",
      },
    ],
    steps: [
      {
        step_id: "retrieve",
        category: "real" as const,
        result: "passed" as const,
        operation_id: "operation-1",
        reservation_id: "reservation-1",
        failure_code: null,
      },
    ],
    missing_items: [],
    created_at: END,
  };
}

describe("catalog operation and resource outcome schemas", () => {
  it("keeps retrieval failure distinct from completed official CAD absence", () => {
    expect(
      ResourceAttemptOutcomeSchema.safeParse({
        result: "timeout",
        failure: { category: "timeout", code: "source_timeout", message: "Timed out", retryable: true, sanitized_context: {} },
      }).success,
    ).toBe(true);

    expect(
      OfficialCadSearchReportSchema.safeParse({
        schema_version: V,
        status: "no_official_resource_found",
        searched_source_ids: ["official-1"],
        search_completed_at: END,
        attempt_results: ["timeout"],
      }).success,
    ).toBe(false);
  });

  it("rejects undeclared operation and failure categories", () => {
    expect(ResourceAttemptOutcomeSchema.safeParse({ result: "dns_magic", failure: null }).success).toBe(false);
    expect(
      ResourceAttemptOutcomeSchema.safeParse({
        result: "authorization_rejected",
        failure: { category: "internal_error", code: "denied", message: "Denied", retryable: false, sanitized_context: {} },
      }).success,
    ).toBe(false);
  });
});

describe("preflight, review, authorization, and ledger schemas", () => {
  it("accepts a complete immutable manifest with explicit zero estimates", () => {
    const parsed = PreflightManifestSchema.parse(manifest());
    expect(parsed.operations[0]?.conservative_amount).toBe(0);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it("accepts a discovery-only manifest without converter output fields and rejects acceptance claims", () => {
    const { converter: _converter, glb_validation_limits: _glbLimits, ...base } = manifest();
    const { converter_cpu_ms: _cpu, converter_output_bytes: _output, ...networkLimits } = base.limits;
    const discovery = {
      ...base,
      stage: "discovery_only" as const,
      limits: { ...networkLimits, conversion_attempts: 0 },
      operations: [base.operations[0]!],
      conservative_totals: [{ amount: 0, currency_or_credit: "USD" }],
      required_attempt_count: 2,
      required_outcome_coverage: {
        outcome: "resolve_exact_downstream_official_locators" as const,
        acceptance_gate_eligible: false,
        required_official_resource_kinds: ["cad", "schematic"],
        required_board_faces: [],
        required_component_ids: [],
        requires_official_component_evidence: false,
        requires_selectable_component_mappings: false,
        requires_educational_cards: false,
        requires_immutable_catalog_publication: false,
      },
      known_downstream_blocking_conditions: ["Converter remains unresolved for the full gate"],
    };
    expect(PreflightManifestSchema.safeParse(discovery).success).toBe(true);
    expect(PreflightManifestSchema.safeParse({
      ...discovery,
      required_outcome_coverage: { ...discovery.required_outcome_coverage, acceptance_gate_eligible: true },
    }).success).toBe(false);
  });

  it("models a pending checksum-bound review request without approving it", () => {
    const parsed = PreflightReviewRequestSchema.parse({
      schema_version: V,
      id: "review-request-1",
      manifest_id: "preflight-discovery-1",
      manifest_version: 1,
      manifest_sha256: SHA_A,
      status: "pending_user_approval",
      decision: null,
      requested_at: START,
      authorization_fields_to_approve: {
        stage: "discovery_only",
        outcome: "resolve_exact_downstream_official_locators",
        operation_kinds: ["documentation_discovery"],
        methods: ["GET"],
        exact_resources: ["https://example.invalid/board"],
        adapter_ids_and_versions: ["official-source@1.0"],
        official_publishers: ["Official Publisher"],
        official_only: true,
        accepted_media_types: ["text/html"],
        isolation,
        limits: {
          network_attempts: 1,
          conversion_attempts: 0,
          concurrent_operations: 1,
          redirects: 2,
          response_bytes: 1_000_000,
          decompressed_bytes: 2_000_000,
          operation_timeout_ms: 10_000,
        },
        max_attempts: 1,
        max_amounts: [{ amount: 0, currency_or_credit: "USD" }],
        valid_from: START,
        valid_until: END,
      },
    });
    expect(parsed.status).toBe("pending_user_approval");
    expect(parsed.decision).toBeNull();
  });

  it("rejects wildcard resources, mismatched totals, attempts, and blockers", () => {
    const wildcard = manifest();
    wildcard.resources[0]!.exact_locator = "https://example.invalid/*";
    expect(PreflightManifestSchema.safeParse(wildcard).success).toBe(false);

    expect(PreflightManifestSchema.safeParse({ ...manifest(), required_attempt_count: 2 }).success).toBe(false);
    expect(PreflightManifestSchema.safeParse({ ...manifest(), conservative_totals: [{ amount: 0, currency_or_credit: "USD" }] }).success).toBe(false);
    expect(
      PreflightManifestSchema.safeParse({
        ...manifest(),
        resources: [{ ...manifest().resources[0]!, exact_locator: "https://example.invalid/unplanned.step" }],
      }).success,
    ).toBe(false);
    expect(PreflightManifestSchema.safeParse({ ...manifest(), blocking_conditions: ["missing adapter"] }).success).toBe(false);
  });

  it("binds immutable reviews and real-E2E authorizations to a manifest checksum", () => {
    const review = PreflightReviewSchema.parse(preflightReview());
    expect(Object.isFrozen(review)).toBe(true);
    expect(PreflightReviewSchema.safeParse({ ...review, updated_at: END }).success).toBe(false);
    expect(BudgetAuthorizationSchema.safeParse(authorization()).success).toBe(true);
    expect(BudgetAuthorizationSchema.safeParse({ ...authorization(), preflight_manifest_sha256: null }).success).toBe(false);
  });

  it("admits a real E2E only when review, authorization, scope, limits, and validity match the manifest", () => {
    const admission = {
      schema_version: V,
      id: "admission-1",
      manifest: manifest(),
      review: preflightReview(),
      authorization: authorization(),
      requested_at: START,
      decision: "admitted" as const,
      blocker_codes: [],
    };
    expect(RealE2EAdmissionSchema.safeParse(admission).success).toBe(true);
    expect(
      RealE2EAdmissionSchema.safeParse({
        ...admission,
        authorization: { ...authorization(), exact_resources: [...authorization().exact_resources, "https://example.invalid/other"] },
      }).success,
    ).toBe(false);
    expect(
      RealE2EAdmissionSchema.safeParse({
        ...admission,
        review: { ...preflightReview(), manifest_sha256: SHA_B },
      }).success,
    ).toBe(false);
  });

  it("requires and preserves an atomic reservation even when the estimate is zero", () => {
    const reservation = AttemptReservationSchema.parse({
      schema_version: V,
      id: "reservation-1",
      authorization_id: "auth-1",
      operation_id: "operation-1",
      operation_kind: "resource_retrieval",
      exact_resource: "https://example.invalid/board.step",
      adapter_id_and_version: "official-source@1.0",
      converter_id_and_version: null,
      format: "step",
      reserved_amount: 0,
      currency_or_credit: "USD",
      attempt_number: 1,
      state: "reserved",
      created_at: START,
    });
    expect(reservation.reserved_amount).toBe(0);
    expect(Object.isFrozen(reservation)).toBe(true);
  });

  it("represents omitted provider usage as null and requires rate data for calculated usage cost", () => {
    const base = {
      schema_version: V,
      id: "credit-1",
      authorization_id: "auth-1",
      reservation_id: "reservation-1",
      operation_id: "operation-1",
      kind: "retention" as const,
      reserved_amount: 0,
      charged_amount: null,
      released_amount: null,
      currency_or_credit: "USD",
      provider_usage: null,
      provider_usage_cost: null,
      rate_basis_version: null,
      remaining_amount: 0.25,
      remaining_attempts: 2,
      operational_record_id: "record-1",
      created_at: END,
    };
    expect(CreditRecordSchema.safeParse(base).success).toBe(true);
    expect(CreditRecordSchema.safeParse({ ...base, provider_usage_cost: 0.01 }).success).toBe(false);
  });
});

describe("catalog reuse, jobs, validation, and acceptance gate schemas", () => {
  it("allows reuse only for an exact accepted catalog version", () => {
    const accepted = {
      schema_version: V,
      id: "match-1",
      isolated_analysis_version_id: "isolated-v1",
      catalog_entry_id: "catalog-1",
      catalog_analysis_version_id: "catalog-v3",
      result: "accepted" as const,
      reason_codes: ["verified_identity_match" as const],
      compared_attributes: [
        {
          path: "identity.manufacturer",
          requested_value: "Example",
          catalog_value: "Example",
          officially_verified: true,
          compatible: true,
        },
        {
          path: "identity.commercial_model",
          requested_value: "Board 1",
          catalog_value: "Board 1",
          officially_verified: true,
          compatible: true,
        },
      ],
      reused_source_ids: ["source-1"],
      reused_artifact_ids: ["artifact-1"],
      decided_at: START,
    };
    expect(CatalogMatchDecisionSchema.safeParse(accepted).success).toBe(true);
    expect(CatalogMatchDecisionSchema.safeParse({ ...accepted, compared_attributes: accepted.compared_attributes.slice(0, 1) }).success).toBe(false);
    expect(CatalogMatchDecisionSchema.safeParse({ ...accepted, result: "rejected", reason_codes: ["partial_name_only"] }).success).toBe(false);
  });

  it("models isolated reanalysis jobs and append-only transition states", () => {
    const reanalysisJob = {
      schema_version: V,
      id: "job-1",
      analysis_version_id: "analysis-v2",
      predecessor_analysis_version_id: "analysis-v1",
      kind: "reanalysis" as const,
      fingerprint: SHA_A,
      state: "matching_catalog" as const,
      current_step: "compare-identity",
      lease_owner: "worker-1",
      lease_until: END,
      catalog_entry_id: null,
      created_at: START,
      updated_at: START,
    };
    expect(ProcessingJobSchema.safeParse(reanalysisJob).success).toBe(true);
    expect(ProcessingJobSchema.safeParse({ ...reanalysisJob, predecessor_analysis_version_id: null }).success).toBe(false);
    expect(ProcessingJobSchema.safeParse({ ...reanalysisJob, catalog_entry_id: "catalog-1" }).success).toBe(false);
  });

  it("validates exact check counts, cache linkage, and forced authorization", () => {
    const record = {
      schema_version: V,
      id: "validation-1",
      operational_record_id: "operation-1",
      fingerprint: SHA_A,
      check_set_hash: SHA_B,
      request_ids: ["validation-request-1"],
      checks: [{ check_id: "typecheck", category: "deterministic" as const, result: "passed" as const, failure: null, duration_ms: 50 }],
      pass_count: 1,
      failure_count: 0,
      duration_ms: 50,
      triggers: ["hook" as const, "manual" as const],
      cache_status: "miss" as const,
      result: "passed" as const,
      prior_record_id: null,
      forced_authorization_id: null,
      created_at: END,
    };
    expect(ValidationRecordSchema.safeParse(record).success).toBe(true);
    expect(ValidationRecordSchema.safeParse({ ...record, pass_count: 0 }).success).toBe(false);
    expect(ValidationRecordSchema.safeParse({ ...record, result: "failed" }).success).toBe(false);
    expect(ValidationRecordSchema.safeParse({ ...record, cache_status: "hit" }).success).toBe(false);
    expect(ValidationRecordSchema.safeParse({ ...record, cache_status: "joined" }).success).toBe(false);
    expect(ValidationRecordSchema.safeParse({ ...record, cache_status: "forced" }).success).toBe(false);
    expect(
      ValidationRequestAttachmentSchema.safeParse({
        schema_version: V,
        id: "validation-request-1",
        fingerprint: SHA_A,
        check_set_hash: SHA_B,
        trigger: "manual",
        requested_at: START,
        validation_record_id: "validation-1",
      }).success,
    ).toBe(true);
  });

  it("passes only a complete authorized real run and itemizes non-real inputs as unvalidated", () => {
    expect(FirstAcceptanceGateReportSchema.safeParse(passingGate()).success).toBe(true);
    expect(FirstAcceptanceGateReportSchema.safeParse({ ...passingGate(), validation_category: "simulated" }).success).toBe(false);

    expect(
      FirstAcceptanceGateReportSchema.safeParse({
        ...passingGate(),
        validation_category: "simulated",
        outcome: "unvalidated",
        steps: [
          {
            step_id: "retrieve",
            category: "simulated",
            result: "unvalidated",
            operation_id: null,
            reservation_id: null,
            failure_code: "simulated_step",
          },
        ],
        missing_items: [{ category: "missing_real_step", entity_id: null, detail: "Retrieval was simulated" }],
      }).success,
    ).toBe(true);
  });
});

describe("idempotency and redacted HTTP projections", () => {
  it("stores only key/request hashes and requires completed response payloads", () => {
    const completed = {
      schema_version: V,
      scope: "create-analysis",
      key_hash: SHA_A,
      request_hash: SHA_B,
      state: "completed" as const,
      response_status: 202,
      response_body: { analysis_id: "analysis-1" },
      created_at: START,
      expires_at: END,
    };
    expect(IdempotencyRecordSchema.safeParse(completed).success).toBe(true);
    expect(IdempotencyRecordSchema.safeParse({ ...completed, response_body: null }).success).toBe(false);
    expect(IdempotencyRecordSchema.safeParse({ ...completed, raw_key: "secret" }).success).toBe(false);
  });

  it("rejects secret-bearing or local-path fields from API projections", () => {
    const projection = {
      schema_version: V,
      id: "operation-1",
      kind: "resource_retrieval" as const,
      started_at: START,
      duration_ms: 25,
      result: "succeeded" as const,
      warning_codes: [],
      failure: null,
      correlation_id: "correlation-1",
    };
    expect(RedactedOperationalRecordProjectionSchema.safeParse(projection).success).toBe(true);
    expect(RedactedOperationalRecordProjectionSchema.safeParse({ ...projection, authorization_header: "Bearer secret" }).success).toBe(false);
    expect(RedactedOperationalRecordProjectionSchema.safeParse({ ...projection, local_path: "C:\\private\\artifact" }).success).toBe(false);
  });

  it("uses stable strict HTTP errors, status projections, and validation response variants", () => {
    expect(
      CatalogHttpErrorSchema.safeParse({
        schema_version: V,
        error: { code: "idempotency_conflict", message: "The key was reused with a different request", retryable: false },
        correlation_id: "correlation-1",
      }).success,
    ).toBe(true);
    expect(
      AnalysisStatusProjectionSchema.safeParse({
        schema_version: V,
        analysis_id: "analysis-1",
        state: "blocked_authorization",
        current_step: "retrieve",
        transitions: [],
        warning_codes: [],
        failure: { category: "authorization_required", code: "authorization_required", retryable: false },
        catalog_entry_id: null,
        analysis_version_id: "analysis-v1",
        correlation_id: "correlation-1",
      }).success,
    ).toBe(true);
    expect(
      RequestValidationResponseSchema.safeParse({
        schema_version: V,
        status: "in_progress",
        validation_id: "validation-1",
        correlation_id: "correlation-1",
      }).success,
    ).toBe(true);
  });
});
