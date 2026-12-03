import { describe, expect, it } from "vitest";
import type {
  BudgetAuthorization,
  OperationalRecord,
  ProcessingJob,
  ValidationRecord,
} from "@btc/shared";
import {
  AnalysisRepository,
  BudgetRepository,
  CATALOG_MIGRATIONS,
  CatalogRepository,
  CoreRepositoryError,
  EvidenceRepository,
  JobRepository,
  MigrationIntegrityError,
  OperationRepository,
  OperationalRepositoryError,
  ValidationRepository,
  migrationChecksum,
  openCatalogDatabase,
  openMigratedCatalogDatabase,
  type AnalysisAggregate,
  type CatalogMigration,
} from "../src/catalog/infrastructure/sqlite";
import {
  DeterministicIdGenerator,
  FakeClock,
  withTemporaryTestDirectory,
} from "./support/deterministic";

const V = "1.0" as const;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const RESOURCE = "https://example.invalid/catalog-resource";
const EMPTY_SCOPE = {
  manufacturer: null,
  family: null,
  commercial_model: null,
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
} as const;

function analysisAggregate(id: string, createdAt: string): AnalysisAggregate {
  return {
    analysis: {
      schema_version: V,
      id,
      catalog_entry_id: null,
      predecessor_id: null,
      rules_version: "rules-1",
      status: "draft",
      identification_snapshot_id: `snapshot-${id}`,
      created_at: createdAt,
      published_at: null,
      supersede_reason: null,
    },
    identificationInput: {
      schema_version: V,
      id: `snapshot-${id}`,
      analysis_version_id: id,
      identification_schema_version: V,
      payload: {
        schema_version: V,
        estado: "provisional",
        candidatos: [{ fabricante: "Maker", modelo: null }],
        candidatos_descartados: [],
        evidencias: [{ rasgo: "maker-mark", origen: "afirmada_por_modelo" }],
        datos_pendientes: ["pcb_revision"],
        contradicciones: [],
        accesorios: [],
        consultas: [],
      },
      payload_sha256: SHA_A,
      captured_at: createdAt,
    },
    entities: [{
      schema_version: V,
      id: `board-${id}`,
      analysis_version_id: id,
      kind: "board",
      parent_id: null,
      stable_key: "board",
      label: "Provisional board",
    }],
  };
}

function operation(id: string, startedAt: string, kind: OperationalRecord["kind"] = "catalog_publication"): OperationalRecord {
  return {
    schema_version: V,
    id,
    analysis_version_id: null,
    kind,
    input_fingerprint: SHA_B,
    correlation_id: `correlation-${id}`,
    started_at: startedAt,
    duration_ms: 4,
    result: "succeeded",
    warnings: [],
    failure: null,
    related_version_ids: [],
    sanitized_metadata: {},
  };
}

function authorization(id: string, createdAt: string, validUntil: string): BudgetAuthorization {
  return {
    schema_version: V,
    id,
    kind: "real_network",
    state: "active",
    preflight_manifest_id: null,
    preflight_manifest_version: null,
    preflight_manifest_sha256: null,
    reviewed_by_review_id: null,
    operation_kinds: ["resource_retrieval"],
    exact_resources: [RESOURCE],
    adapter_ids_and_versions: ["official-source@1.0"],
    converter_id_and_version: null,
    allowed_formats: [],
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
      redirects: 0,
      response_bytes: 1_000,
      decompressed_bytes: 1_000,
      operation_timeout_ms: 1_000,
      converter_cpu_ms: 1,
      converter_output_bytes: 1,
    },
    max_attempts: 1,
    max_amounts: [{ amount: 1, currency_or_credit: "USD" }],
    valid_from: createdAt,
    valid_until: validUntil,
    authorized_by: "owner",
    created_at: createdAt,
  };
}

function expectOperationalCode(action: () => unknown, code: OperationalRepositoryError["code"]): void {
  expect(action).toThrowError(expect.objectContaining({
    name: "OperationalRepositoryError",
    code,
  }) as OperationalRepositoryError);
}

function expectCoreCode(action: () => unknown, code: CoreRepositoryError["code"]): void {
  expect(action).toThrowError(expect.objectContaining({
    name: "CoreRepositoryError",
    code,
  }) as CoreRepositoryError);
}

describe("SQLite repository integration", () => {
  it("applies verified migrations before repository traffic and rolls back cross-family writes on a foreign-key failure", async () => {
    await withTemporaryTestDirectory("btc-repository-startup-integration", (directory) => {
      const clock = new FakeClock("2026-08-01T00:00:00.000Z");
      const filename = directory.path("catalog.sqlite");
      const connection = openMigratedCatalogDatabase(
        { filename },
        { now: clock.nowIso },
      );
      const analyses = new AnalysisRepository(connection);
      const catalogs = new CatalogRepository(connection);
      const operations = new OperationRepository(connection);

      try {
        expect(connection.prepare(
          "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version",
        ).all()).toEqual(CATALOG_MIGRATIONS.map((migration) => ({
          version: migration.version,
          name: migration.name,
          checksum: migrationChecksum(migration),
          applied_at: clock.nowIso(),
        })));

        expect(() => connection.transaction("immediate", (transaction) => {
          catalogs.createEntry({
            schema_version: V,
            id: "catalog-rolled-back",
            applicability: EMPTY_SCOPE,
            active_analysis_version_id: null,
            created_at: clock.nowIso(),
          }, transaction);
          analyses.save(analysisAggregate("analysis-rolled-back", clock.nowIso()), transaction);
          operations.append(operation("operation-rolled-back", clock.nowIso()), transaction);
          transaction.prepare(
            "INSERT INTO entities(id, analysis_version_id, kind, stable_key, label) VALUES (?, ?, ?, ?, ?)",
          ).run(["orphan-entity", "missing-analysis", "board", "orphan", null]);
        })).toThrow(/FOREIGN KEY constraint failed/);

        expect(catalogs.getEntry("catalog-rolled-back")).toBeNull();
        expect(analyses.getById("analysis-rolled-back")).toBeNull();
        expect(operations.getById("operation-rolled-back")).toBeNull();

        connection.transaction("immediate", (transaction) => {
          catalogs.createEntry({
            schema_version: V,
            id: "catalog-committed",
            applicability: EMPTY_SCOPE,
            active_analysis_version_id: null,
            created_at: clock.nowIso(),
          }, transaction);
          analyses.save(analysisAggregate("analysis-committed", clock.nowIso()), transaction);
          operations.append(operation("operation-committed", clock.nowIso()), transaction);
        });
      } finally {
        connection.close();
      }

      const altered: readonly CatalogMigration[] = CATALOG_MIGRATIONS.map((migration) =>
        migration.version === 2
          ? { ...migration, sql: `${migration.sql}\n-- changed after application` }
          : migration,
      );
      expect(() => openMigratedCatalogDatabase({ filename }, { migrations: altered })).toThrowError(
        expect.objectContaining({
          name: "MigrationIntegrityError",
          code: "altered_applied_migration",
          version: 2,
        }) as MigrationIntegrityError,
      );

      const reopened = openMigratedCatalogDatabase({ filename });
      try {
        expect(new CatalogRepository(reopened).getEntry("catalog-committed")?.id).toBe("catalog-committed");
        expect(new AnalysisRepository(reopened).getById("analysis-committed")?.analysis.id).toBe("analysis-committed");
        expect(new OperationRepository(reopened).getById("operation-committed")?.id).toBe("operation-committed");
        expect(reopened.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      } finally {
        reopened.close();
      }
    });
  });

  it("preserves immutable version and contradiction history while audit records remain append-only", async () => {
    await withTemporaryTestDirectory("btc-repository-history-integration", (directory) => {
      const clock = new FakeClock("2026-08-02T00:00:00.000Z");
      const ids = new DeterministicIdGenerator("history");
      const connection = openMigratedCatalogDatabase({ filename: directory.path("catalog.sqlite") });
      const analyses = new AnalysisRepository(connection);
      const catalogs = new CatalogRepository(connection);
      const evidence = new EvidenceRepository(connection);
      const operations = new OperationRepository(connection);

      try {
        catalogs.createEntry({
          schema_version: V,
          id: "catalog-history",
          applicability: EMPTY_SCOPE,
          active_analysis_version_id: null,
          created_at: clock.nowIso(),
        });
        analyses.save(analysisAggregate("analysis-v1", clock.nowIso()));
        evidence.saveClaim({
          analysisVersionId: "analysis-v1",
          attribute: {
            schema_version: V,
            id: "attribute-revision",
            entity_id: "board-analysis-v1",
            path: "identity.pcb_revision",
            value: null,
            value_type: "string",
            unit: null,
            state: "contradicted",
            quality: "limited",
            applicability: EMPTY_SCOPE,
            evidence_ids: ["evidence-rev-a", "evidence-rev-b"],
            derivation: null,
          },
          evidenceRecords: [{
            schema_version: V,
            id: "evidence-rev-a",
            attribute_id: "attribute-revision",
            origin: "model_assertion",
            source_id: null,
            artifact_id: null,
            polarity: "supports",
            source_pointer: "front photo",
            applicability: EMPTY_SCOPE,
            observed_value: "Rev A",
          }, {
            schema_version: V,
            id: "evidence-rev-b",
            attribute_id: "attribute-revision",
            origin: "model_assertion",
            source_id: null,
            artifact_id: null,
            polarity: "contradicts",
            source_pointer: "rear photo",
            applicability: EMPTY_SCOPE,
            observed_value: "Rev B",
          }],
        });
        evidence.createContradiction({
          schema_version: V,
          id: "contradiction-revision",
          analysis_version_id: "analysis-v1",
          status: "unresolved",
          affected_path: "identity.pcb_revision",
          affected_attribute_ids: ["attribute-revision"],
          claim_evidence_ids: ["evidence-rev-a", "evidence-rev-b"],
          applicability: EMPTY_SCOPE,
          created_at: clock.nowIso(),
          resolution_history: [],
        });
        clock.advanceBy(1_000);
        evidence.appendResolution({
          id: ids.next(),
          contradictionId: "contradiction-revision",
          resolution: {
            rationale: "Scoped evidence resolves the visible revision",
            resolving_evidence_id: "evidence-rev-a",
            resolver: "catalog-owner",
            resolved_at: clock.nowIso(),
          },
        });

        const hookOperation = { ...operation(ids.next(), clock.nowIso(), "hook"), analysis_version_id: "analysis-v1" };
        operations.appendHook(hookOperation, {
          schema_version: V,
          operational_record_id: hookOperation.id,
          trigger: "post_task_exec",
          action: "record repository integration",
          result: "succeeded",
          duration_ms: hookOperation.duration_ms,
        });
        clock.advanceBy(1_000);
        catalogs.publish({
          analysisVersionId: "analysis-v1",
          catalogEntryId: "catalog-history",
          expectedActiveAnalysisVersionId: null,
          expectedGeometryRecordId: null,
          publishedAt: clock.nowIso(),
        });

        const versionOneBefore = catalogs.getVersion("analysis-v1");
        const aggregateBefore = analyses.getById("analysis-v1");
        const contradictionBefore = evidence.getContradiction("contradiction-revision");
        clock.advanceBy(1_000);
        catalogs.createSuccessor({
          id: "analysis-v2",
          catalogEntryId: "catalog-history",
          predecessorId: "analysis-v1",
          schemaVersion: V,
          rulesVersion: "rules-2",
          createdAt: clock.nowIso(),
          supersedeReason: "new source revision",
        });
        clock.advanceBy(1_000);
        catalogs.publish({
          analysisVersionId: "analysis-v2",
          catalogEntryId: "catalog-history",
          expectedActiveAnalysisVersionId: "analysis-v1",
          expectedGeometryRecordId: null,
          publishedAt: clock.nowIso(),
        });

        expect(catalogs.getEntry("catalog-history")?.active_analysis_version_id).toBe("analysis-v2");
        expect(catalogs.getVersion("analysis-v1")).toEqual(versionOneBefore);
        expect(analyses.getById("analysis-v1")).toEqual(aggregateBefore);
        expect(evidence.getContradiction("contradiction-revision")).toEqual(contradictionBefore);
        expectCoreCode(() => evidence.appendResolution({
          id: ids.next(),
          contradictionId: "contradiction-revision",
          resolution: {
            rationale: "late rewrite",
            resolving_evidence_id: "evidence-rev-b",
            resolver: "catalog-owner",
            resolved_at: clock.nowIso(),
          },
        }), "analysis_immutable");

        expect(() => connection.prepare(
          "UPDATE operational_records SET duration_ms = 99 WHERE id = ?",
        ).run([hookOperation.id])).toThrow(/operational records are append-only/);
        expect(() => connection.prepare(
          "DELETE FROM hook_records WHERE operational_record_id = ?",
        ).run([hookOperation.id])).toThrow(/hook records are append-only/);
        expect(operations.getById(hookOperation.id)).toEqual(hookOperation);
      } finally {
        connection.close();
      }
    });
  });

  it("serializes independent lease, validation single-flight, and attempt-reservation callers", async () => {
    await withTemporaryTestDirectory("btc-repository-concurrency-integration", (directory) => {
      const clock = new FakeClock("2026-08-03T00:00:00.000Z");
      const ids = new DeterministicIdGenerator("concurrent");
      const filename = directory.path("catalog.sqlite");
      const first = openMigratedCatalogDatabase({ filename }, { now: clock.nowIso });
      const second = openCatalogDatabase({ filename, busyTimeoutMs: 100 });

      try {
        const firstAnalyses = new AnalysisRepository(first);
        firstAnalyses.save(analysisAggregate("analysis-concurrent", clock.nowIso()));

        const firstJobs = new JobRepository(first);
        const secondJobs = new JobRepository(second);
        const job: ProcessingJob = {
          schema_version: V,
          id: ids.next(),
          analysis_version_id: "analysis-concurrent",
          predecessor_analysis_version_id: null,
          kind: "initial_analysis",
          fingerprint: SHA_A,
          state: "queued",
          current_step: null,
          lease_owner: null,
          lease_until: null,
          catalog_entry_id: null,
          created_at: clock.nowIso(),
          updated_at: clock.nowIso(),
        };
        firstJobs.create(job);
        const firstLeaseUntil = new Date(clock.nowMs() + 60_000).toISOString();
        expect(firstJobs.acquireLease({
          jobId: job.id,
          owner: "worker-first",
          now: clock.nowIso(),
          leaseUntil: firstLeaseUntil,
        })).toMatchObject({ acquired: true, recovered: false });
        expect(secondJobs.acquireLease({
          jobId: job.id,
          owner: "worker-second",
          now: clock.nowIso(),
          leaseUntil: new Date(clock.nowMs() + 120_000).toISOString(),
        })).toMatchObject({ acquired: false, job: { lease_owner: "worker-first" } });
        clock.advanceBy(60_000);
        expect(secondJobs.acquireLease({
          jobId: job.id,
          owner: "worker-second",
          now: clock.nowIso(),
          leaseUntil: new Date(clock.nowMs() + 60_000).toISOString(),
        })).toMatchObject({ acquired: true, recovered: true, job: { lease_owner: "worker-second" } });

        const firstValidations = new ValidationRepository(first);
        const secondValidations = new ValidationRepository(second);
        const validationRequest = (id: string, trigger: "manual" | "hook") => ({
          schema_version: V,
          id,
          fingerprint: SHA_A,
          check_set_hash: SHA_B,
          trigger,
          requested_at: clock.nowIso(),
          validation_record_id: null,
        });
        const requestOne = validationRequest(ids.next(), "manual");
        const requestTwo = validationRequest(ids.next(), "hook");
        firstValidations.addRequest(requestOne);
        const validationLeaseUntil = new Date(clock.nowMs() + 60_000).toISOString();
        expect(firstValidations.acquireSingleFlight({
          fingerprint: SHA_A,
          checkSetHash: SHA_B,
          owner: "validator-first",
          now: clock.nowIso(),
          leaseUntil: validationLeaseUntil,
        })).toEqual({ status: "acquired", recovered: false });
        secondValidations.addRequest(requestTwo);
        expect(secondValidations.acquireSingleFlight({
          fingerprint: SHA_A,
          checkSetHash: SHA_B,
          owner: "validator-second",
          now: clock.nowIso(),
          leaseUntil: new Date(clock.nowMs() + 120_000).toISOString(),
        })).toEqual({ status: "joined", leaseUntil: validationLeaseUntil });

        const validationOperation = operation(ids.next(), clock.nowIso(), "validation");
        new OperationRepository(first).append(validationOperation);
        const validationRecord: ValidationRecord = {
          schema_version: V,
          id: ids.next(),
          operational_record_id: validationOperation.id,
          fingerprint: SHA_A,
          check_set_hash: SHA_B,
          request_ids: [requestOne.id, requestTwo.id],
          checks: [{
            check_id: "repository-integration",
            category: "deterministic",
            result: "passed",
            failure: null,
            duration_ms: 4,
          }],
          pass_count: 1,
          failure_count: 0,
          duration_ms: 4,
          triggers: ["manual", "hook"],
          cache_status: "joined",
          result: "passed",
          prior_record_id: null,
          forced_authorization_id: null,
          created_at: clock.nowIso(),
        };
        firstValidations.completeSingleFlight(validationRecord, "validator-first");
        expect(secondValidations.getRequest(requestOne.id)?.validation_record_id).toBe(validationRecord.id);
        expect(secondValidations.getRequest(requestTwo.id)?.validation_record_id).toBe(validationRecord.id);
        expect(second.prepare(
          "SELECT COUNT(*) AS count FROM validation_records WHERE fingerprint = ? AND check_set_hash = ?",
        ).get([SHA_A, SHA_B])).toEqual({ count: 1 });

        const authorizationId = ids.next();
        const firstBudgets = new BudgetRepository(first);
        const secondBudgets = new BudgetRepository(second);
        firstBudgets.saveAuthorization(authorization(
          authorizationId,
          clock.nowIso(),
          new Date(clock.nowMs() + 86_400_000).toISOString(),
        ));
        const candidate = (id: string, operationId: string) => ({
          schema_version: V,
          id,
          authorization_id: authorizationId,
          operation_id: operationId,
          operation_kind: "resource_retrieval" as const,
          exact_resource: RESOURCE,
          adapter_id_and_version: "official-source@1.0",
          converter_id_and_version: null,
          format: null,
          reserved_amount: 1,
          currency_or_credit: "USD",
          attempt_number: 1,
          state: "reserved" as const,
          created_at: clock.nowIso(),
        });
        const firstCandidate = candidate(ids.next(), ids.next());
        const secondCandidate = candidate(ids.next(), ids.next());
        expect(firstBudgets.reserveAttempt({ reservation: firstCandidate, now: clock.nowIso() })).toEqual(firstCandidate);
        expectOperationalCode(
          () => secondBudgets.reserveAttempt({ reservation: secondCandidate, now: clock.nowIso() }),
          "budget_exceeded",
        );
        expect(second.prepare(
          "SELECT id, reserved_amount, attempt_number FROM attempt_reservations WHERE authorization_id = ?",
        ).all([authorizationId])).toEqual([{
          id: firstCandidate.id,
          reserved_amount: 1,
          attempt_number: 1,
        }]);
      } finally {
        second.close();
        first.close();
      }
    });
  });
});
