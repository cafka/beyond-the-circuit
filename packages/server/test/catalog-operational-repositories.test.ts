import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  parseBudgetAuthorization,
  parsePreflightManifest,
  parsePreflightReview,
} from "../src/catalog/application";
import {
  BudgetRepository,
  CreditRepository,
  IdempotencyRepository,
  JobRepository,
  OperationRepository,
  OperationalRepositoryError,
  PreflightRepository,
  ValidationRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import type {
  BudgetAuthorization,
  OperationalRecord,
  PreflightManifest,
  PreflightReview,
  ProcessingJob,
  ValidationRecord,
} from "@btc/shared";
import type { SqliteExecutorPort } from "../src/catalog/ports";

const V = "1.0" as const;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const START = "2026-06-01T00:00:00.000Z";
const LEASE_ONE = "2026-06-01T01:00:00.000Z";
const LEASE_TWO = "2026-06-01T02:00:00.000Z";
const END = "2026-06-30T00:00:00.000Z";
const RESOURCE = "https://example.invalid/board.step";

function seedAnalysis(executor: SqliteExecutorPort): void {
  executor.prepare(
    `INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at)
     VALUES (?, '1.0', 'rules-1', 'draft', ?)`,
  ).run(["analysis-v1", START]);
  executor.prepare(
    `INSERT INTO analysis_versions(
       id, predecessor_id, schema_version, rules_version, status, created_at, supersede_reason
     ) VALUES (?, ?, '1.0', 'rules-2', 'draft', ?, ?)`,
  ).run(["analysis-v2", "analysis-v1", START, "new evidence"]);
}

function job(): ProcessingJob {
  return {
    schema_version: V,
    id: "job-1",
    analysis_version_id: "analysis-v2",
    predecessor_analysis_version_id: "analysis-v1",
    kind: "reanalysis",
    fingerprint: SHA_A,
    state: "queued",
    current_step: null,
    lease_owner: null,
    lease_until: null,
    catalog_entry_id: null,
    created_at: START,
    updated_at: START,
  };
}

function manifest(): PreflightManifest {
  return {
    schema_version: V,
    preflight_contract_version: "2.0",
    id: "manifest-1",
    version: 1,
    manifest_sha256: SHA_A,
    stage: "discovery_only",
    state: "ready",
    created_at: START,
    valid_from: START,
    valid_until: END,
    identification_result: { artifact_id: "identification-1", sha256: SHA_B, schema_version: "1.0" },
    photographs: [{ artifact_id: "photo-1", sha256: SHA_C, label: "front" }],
    resources: [{
      operation_kind: "download",
      resource_kind: "cad",
      exact_locator: RESOURCE,
      source_adapter_id: "official-source",
      source_adapter_version: "1.0",
      publisher: "Official Publisher",
      official_only: true,
      accepted_media_types: ["model/step"],
    }],
    storage: {
      catalog_database_path: "C:/btc/catalog/catalog.sqlite",
      artifact_root: "C:/btc/catalog-artifacts",
      private_working_root: "C:/btc/catalog-workspaces",
    },
    isolation: {
      workspace_policy: "isolated",
      process_policy: "sandboxed",
      network_egress_policy: "allow-listed",
      credential_policy: "server-only",
    },
    limits: {
      network_attempts: 1,
      conversion_attempts: 0,
      concurrent_operations: 1,
      redirects: 1,
      response_bytes: 1_000,
      decompressed_bytes: 2_000,
      operation_timeout_ms: 1_000,
    },
    operations: [{
      operation_kind: "resource_retrieval",
      method: "GET",
      exact_resource: RESOURCE,
      required_attempts: 1,
      conservative_amount: 0,
      currency_or_credit: "USD",
    }],
    conservative_totals: [{ amount: 0, currency_or_credit: "USD" }],
    required_attempt_count: 1,
    rate_basis_version: "rates-1",
    deterministic_prerequisite_record_id: "validation-prerequisite",
    required_outcome_coverage: {
      outcome: "resolve_exact_downstream_official_locators",
      acceptance_gate_eligible: false,
      required_official_resource_kinds: ["cad"],
      required_board_faces: [],
      required_component_ids: [],
      requires_official_component_evidence: false,
      requires_selectable_component_mappings: false,
      requires_educational_cards: false,
      requires_immutable_catalog_publication: false,
    },
    blocking_conditions: [],
    known_downstream_blocking_conditions: ["Full gate still requires a converter"],
  };
}

function review(): PreflightReview {
  return {
    schema_version: V,
    id: "review-1",
    manifest_id: "manifest-1",
    manifest_version: 1,
    manifest_sha256: SHA_A,
    decision: "approved",
    reviewed_by: "owner",
    reviewed_at: START,
  };
}

function authorization(): BudgetAuthorization {
  const source = manifest();
  return {
    schema_version: V,
    id: "authorization-1",
    kind: "real_e2e",
    state: "active",
    preflight_manifest_id: source.id,
    preflight_manifest_version: source.version,
    preflight_manifest_sha256: source.manifest_sha256,
    reviewed_by_review_id: review().id,
    operation_kinds: ["resource_retrieval"],
    exact_resources: [RESOURCE],
    adapter_ids_and_versions: ["official-source@1.0"],
    converter_id_and_version: null,
    allowed_formats: [],
    isolation: source.isolation,
    limits: source.limits,
    max_attempts: 1,
    max_amounts: [{ amount: 0, currency_or_credit: "USD" }],
    valid_from: START,
    valid_until: END,
    authorized_by: "owner",
    created_at: START,
  };
}

function operation(id: string, kind: OperationalRecord["kind"] = "validation"): OperationalRecord {
  return {
    schema_version: V,
    id,
    analysis_version_id: null,
    kind,
    input_fingerprint: SHA_A,
    correlation_id: `correlation-${id}`,
    started_at: START,
    duration_ms: 10,
    result: "succeeded",
    warnings: [],
    failure: null,
    related_version_ids: [],
    sanitized_metadata: {},
  };
}

function expectCode(action: () => unknown, code: OperationalRepositoryError["code"]): void {
  expect(action).toThrowError(expect.objectContaining({
    name: "OperationalRepositoryError",
    code,
  }) as OperationalRepositoryError);
}

describe("job and idempotency repositories", () => {
  it("recovers only expired leases and appends state transitions without overwriting history", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operational-job" });
    try {
      runCatalogMigrations(temporary.connection);
      seedAnalysis(temporary.connection);
      const jobs = new JobRepository(temporary.connection);
      jobs.create(job());

      expect(jobs.acquireLease({ jobId: "job-1", owner: "worker-1", now: START, leaseUntil: LEASE_ONE })).toMatchObject({
        acquired: true,
        recovered: false,
      });
      expect(jobs.acquireLease({
        jobId: "job-1",
        owner: "worker-2",
        now: "2026-06-01T00:30:00.000Z",
        leaseUntil: LEASE_TWO,
      })).toMatchObject({ acquired: false });
      expect(jobs.acquireLease({ jobId: "job-1", owner: "worker-2", now: LEASE_ONE, leaseUntil: LEASE_TWO })).toMatchObject({
        acquired: true,
        recovered: true,
      });

      jobs.appendTransition({
        schema_version: V,
        id: "transition-initial",
        job_id: "job-1",
        from_state: null,
        to_state: "queued",
        reason_code: "created",
        occurred_at: START,
      }, { leaseOwner: "worker-2" });
      jobs.appendTransition({
        schema_version: V,
        id: "transition-match",
        job_id: "job-1",
        from_state: "queued",
        to_state: "matching_catalog",
        reason_code: "start_matching",
        occurred_at: "2026-06-01T01:05:00.000Z",
      }, { leaseOwner: "worker-2", currentStep: "compare-identity" });

      expect(jobs.getById("job-1")).toMatchObject({ state: "matching_catalog", current_step: "compare-identity" });
      expect(jobs.listTransitions("job-1").map((item) => item.id)).toEqual(["transition-initial", "transition-match"]);
      expect(() => temporary.connection.prepare(
        "UPDATE processing_transitions SET reason = 'rewritten' WHERE id = 'transition-match'",
      ).run()).toThrow(/append-only/);
    } finally {
      temporary.close();
    }
  });

  it("replays an equal idempotent request and rejects reuse with a different request hash", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operational-idempotency" });
    try {
      runCatalogMigrations(temporary.connection);
      const repository = new IdempotencyRepository(temporary.connection);
      const claim = {
        schema_version: V,
        scope: "create-analysis",
        key_hash: SHA_A,
        request_hash: SHA_B,
        state: "in_progress" as const,
        response_status: null,
        response_body: null,
        created_at: START,
        expires_at: END,
      };
      expect(repository.claim(claim, START).status).toBe("claimed");
      repository.complete({ ...claim, state: "completed", response_status: 202, response_body: { analysis_id: "analysis-v2" } });
      expect(repository.claim(claim, "2026-06-02T00:00:00.000Z")).toMatchObject({ status: "replay" });
      expectCode(
        () => repository.claim({ ...claim, request_hash: SHA_C }, "2026-06-02T00:00:00.000Z"),
        "idempotency_conflict",
      );
    } finally {
      temporary.close();
    }
  });
});

describe("preflight, budget, operation, and credit repositories", () => {
  it("strictly parses and persists the approved discovery files with no converter scope", async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const preflightRoot = resolve(root, "data/preflight/raspberry-pi-5");
    const [manifestText, reviewText, authorizationText] = await Promise.all([
      readFile(resolve(preflightRoot, "task-19.5-official-locator-discovery.v1.json"), "utf8"),
      readFile(resolve(preflightRoot, "task-19.5-official-locator-discovery.review.v1.json"), "utf8"),
      readFile(resolve(preflightRoot, "task-19.5-official-locator-discovery.authorization.v1.json"), "utf8"),
    ]);
    const approvedManifest = parsePreflightManifest(manifestText);
    const approvedReview = parsePreflightReview(reviewText);
    const approvedAuthorization = parseBudgetAuthorization(authorizationText);

    expect(approvedManifest.converter).toBeUndefined();
    expect(approvedAuthorization.converter_id_and_version).toBeNull();
    expect(approvedAuthorization.adapter_ids_and_versions).toEqual([
      ...new Set(approvedManifest.resources.map((resource) =>
        `${resource.source_adapter_id}@${resource.source_adapter_version}`)),
    ]);
    expect(approvedAuthorization.isolation).toEqual(approvedManifest.isolation);

    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-approved-discovery-files" });
    try {
      runCatalogMigrations(temporary.connection);
      const preflights = new PreflightRepository(temporary.connection);
      preflights.saveManifest(approvedManifest);
      preflights.appendReview(approvedReview);
      expect(new BudgetRepository(temporary.connection, preflights).saveAuthorization(approvedAuthorization))
        .toEqual(approvedAuthorization);
      expect(temporary.connection.prepare(
        "SELECT COUNT(*) AS count FROM attempt_reservations WHERE authorization_id = ?",
      ).get([approvedAuthorization.id])?.count).toBe(0);
    } finally {
      temporary.close();
    }
  });

  it("binds immutable manifest review and authorization, then atomically reserves an explicit zero estimate", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operational-budget" });
    try {
      runCatalogMigrations(temporary.connection);
      const preflights = new PreflightRepository(temporary.connection);
      const budgets = new BudgetRepository(temporary.connection, preflights);
      const operations = new OperationRepository(temporary.connection);
      const credits = new CreditRepository(temporary.connection, budgets);

      preflights.saveManifest(manifest());
      preflights.appendReview(review());
      budgets.saveAuthorization(authorization());
      expect(preflights.getManifest("manifest-1", 1)).toEqual(manifest());
      expect(() => temporary.connection.prepare(
        "UPDATE preflight_manifests SET state = 'expired' WHERE id = 'manifest-1' AND version = 1",
      ).run()).toThrow(/immutable/);

      const reservation = {
        schema_version: V,
        id: "reservation-1",
        authorization_id: "authorization-1",
        operation_id: "retrieval-1",
        operation_kind: "resource_retrieval" as const,
        exact_resource: RESOURCE,
        adapter_id_and_version: "official-source@1.0",
        converter_id_and_version: null,
        format: null,
        reserved_amount: 0,
        currency_or_credit: "USD",
        attempt_number: 1,
        state: "reserved" as const,
        created_at: START,
      };
      expect(budgets.reserveAttempt({ reservation, now: START }).reserved_amount).toBe(0);
      expectCode(
        () => budgets.reserveAttempt({
          reservation: { ...reservation, id: "reservation-2", operation_id: "retrieval-2", attempt_number: 2 },
          now: START,
        }),
        "budget_exceeded",
      );

      operations.append(operation("ledger-operation", "budget_reservation"));
      credits.append({
        schema_version: V,
        id: "credit-1",
        authorization_id: "authorization-1",
        reservation_id: "reservation-1",
        operation_id: "retrieval-1",
        kind: "reservation",
        reserved_amount: 0,
        charged_amount: null,
        released_amount: null,
        currency_or_credit: "USD",
        provider_usage: null,
        provider_usage_cost: null,
        rate_basis_version: null,
        remaining_amount: 0,
        remaining_attempts: 0,
        operational_record_id: "ledger-operation",
        created_at: START,
      });
      expect(credits.listByAuthorization("authorization-1")).toHaveLength(1);
      expect(() => temporary.connection.prepare(
        "UPDATE credit_records SET remaining_attempts = 1 WHERE id = 'credit-1'",
      ).run()).toThrow(/append-only/);
    } finally {
      temporary.close();
    }
  });

  it("persists a checksum-bound discovery authorization after exact approved review", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operational-discovery-auth" });
    try {
      runCatalogMigrations(temporary.connection);
      const preflights = new PreflightRepository(temporary.connection);
      const budgets = new BudgetRepository(temporary.connection, preflights);
      preflights.saveManifest(manifest());
      preflights.appendReview(review());
      const discoveryAuthorization: BudgetAuthorization = {
        ...authorization(),
        kind: "real_network",
        allowed_formats: ["model/step"],
        official_publishers: ["Official Publisher"],
        official_only: true,
      };

      expect(budgets.saveAuthorization(discoveryAuthorization)).toEqual(discoveryAuthorization);
      expect(budgets.getAuthorization(discoveryAuthorization.id)).toEqual(discoveryAuthorization);
    } finally {
      temporary.close();
    }
  });

  it("rejects a real-E2E authorization that broadens the reviewed immutable manifest", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operational-scope" });
    try {
      runCatalogMigrations(temporary.connection);
      const preflights = new PreflightRepository(temporary.connection);
      const budgets = new BudgetRepository(temporary.connection, preflights);
      preflights.saveManifest(manifest());
      preflights.appendReview(review());

      expectCode(
        () => budgets.saveAuthorization({
          ...authorization(),
          exact_resources: [RESOURCE, "https://example.invalid/unreviewed.step"],
        }),
        "authorization_mismatch",
      );
    } finally {
      temporary.close();
    }
  });
});

describe("validation repository", () => {
  it("single-flights equal requests, attaches every waiter once, and reuses a successful fingerprint", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operational-validation" });
    try {
      runCatalogMigrations(temporary.connection);
      const validations = new ValidationRepository(temporary.connection);
      const operations = new OperationRepository(temporary.connection);
      const request = (id: string, trigger: "manual" | "hook" | "api") => ({
        schema_version: V,
        id,
        fingerprint: SHA_A,
        check_set_hash: SHA_B,
        trigger,
        requested_at: START,
        validation_record_id: null,
      });
      validations.addRequest(request("request-1", "manual"));
      expect(validations.acquireSingleFlight({
        fingerprint: SHA_A,
        checkSetHash: SHA_B,
        owner: "validator-1",
        now: START,
        leaseUntil: LEASE_ONE,
      })).toEqual({ status: "acquired", recovered: false });
      validations.addRequest(request("request-2", "hook"));
      expect(validations.acquireSingleFlight({
        fingerprint: SHA_A,
        checkSetHash: SHA_B,
        owner: "validator-2",
        now: "2026-06-01T00:30:00.000Z",
        leaseUntil: LEASE_TWO,
      })).toMatchObject({ status: "joined", leaseUntil: LEASE_ONE });

      operations.append(operation("validation-operation-1"));
      const completed: ValidationRecord = {
        schema_version: V,
        id: "validation-1",
        operational_record_id: "validation-operation-1",
        fingerprint: SHA_A,
        check_set_hash: SHA_B,
        request_ids: ["request-1", "request-2"],
        checks: [{
          check_id: "typecheck",
          category: "deterministic",
          result: "passed",
          failure: null,
          duration_ms: 10,
        }],
        pass_count: 1,
        failure_count: 0,
        duration_ms: 10,
        triggers: ["manual", "hook"],
        cache_status: "joined",
        result: "passed",
        prior_record_id: null,
        forced_authorization_id: null,
        created_at: LEASE_ONE,
      };
      validations.completeSingleFlight(completed, "validator-1");
      expect(validations.getRequest("request-1")?.validation_record_id).toBe("validation-1");
      expect(validations.getRequest("request-2")?.validation_record_id).toBe("validation-1");

      validations.addRequest(request("request-3", "api"));
      expect(validations.acquireSingleFlight({
        fingerprint: SHA_A,
        checkSetHash: SHA_B,
        owner: "validator-3",
        now: LEASE_TWO,
        leaseUntil: "2026-06-01T03:00:00.000Z",
      })).toMatchObject({ status: "cached", record: { id: "validation-1" } });
      operations.append(operation("validation-operation-2"));
      validations.recordCacheHit({
        ...completed,
        id: "validation-2",
        operational_record_id: "validation-operation-2",
        request_ids: ["request-3"],
        duration_ms: 0,
        triggers: ["api"],
        cache_status: "hit",
        prior_record_id: "validation-1",
        created_at: LEASE_TWO,
      });
      expect(validations.getRequest("request-3")?.validation_record_id).toBe("validation-2");
      expect(() => temporary.connection.prepare(
        "UPDATE validation_records SET duration_ms = 99 WHERE id = 'validation-1'",
      ).run()).toThrow(/append-only/);
    } finally {
      temporary.close();
    }
  });
});
