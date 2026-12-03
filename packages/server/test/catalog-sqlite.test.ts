import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CATALOG_MIGRATIONS,
  createTemporaryCatalogDatabase,
  MigrationIntegrityError,
  migrationChecksum,
  openCatalogDatabase,
  openMigratedCatalogDatabase,
  runCatalogMigrations,
  type CatalogMigration,
} from "../src/catalog/infrastructure/sqlite";
import { withTemporaryTestDirectory } from "./support/deterministic";

const EMPTY_SCOPE = JSON.stringify({
  manufacturer: null,
  family: null,
  commercial_model: null,
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
});

function scalarNumber(value: unknown): number {
  return Number(value);
}

describe("catalog SQLite connection policy", () => {
  it("uses a removable file database with foreign keys, WAL, and the configured busy timeout", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-sqlite-policy", busyTimeoutMs: 73 });
    try {
      expect(existsSync(temporary.filename)).toBe(true);
      expect(temporary.connection.prepare("PRAGMA foreign_keys").get()).toMatchObject({ foreign_keys: 1 });
      expect(temporary.connection.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
      expect(temporary.connection.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 73 });
    } finally {
      temporary.close();
    }
    expect(existsSync(temporary.filename)).toBe(false);
  });

  it("commits and rolls back explicit synchronous transactions", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-sqlite-transaction" });
    try {
      runCatalogMigrations(temporary.connection, { now: () => "2026-01-01T00:00:00.000Z" });
      const insert = "INSERT INTO catalog_entries(id, schema_version, applicability_json, created_at) VALUES (?, ?, ?, ?)";

      temporary.connection.transaction("immediate", (transaction) => {
        transaction.prepare(insert).run(["catalog-committed", "1.0", EMPTY_SCOPE, "2026-01-01T00:00:00.000Z"]);
      });

      expect(() => temporary.connection.transaction("deferred", (transaction) => {
        transaction.prepare(insert).run(["catalog-rolled-back", "1.0", EMPTY_SCOPE, "2026-01-01T00:00:00.000Z"]);
        throw new Error("rollback requested");
      })).toThrow("rollback requested");

      const rows = temporary.connection.prepare("SELECT id FROM catalog_entries ORDER BY id").all();
      expect(rows).toEqual([{ id: "catalog-committed" }]);

      expect(() => temporary.connection.transaction("deferred", () => Promise.resolve("unsafe"))).toThrow(
        "transaction callbacks must be synchronous",
      );
      expect(temporary.connection.inTransaction).toBe(false);
    } finally {
      temporary.close();
    }
  });
});

describe("catalog migrations 001 through 004", () => {
  it("applies the ordered schemas once and enforces representative relational constraints", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-sqlite-schema" });
    try {
      const applied = runCatalogMigrations(temporary.connection, { now: () => "2026-02-03T04:05:06.000Z" });
      expect(applied.map(({ version, name, appliedAt }) => ({ version, name, appliedAt }))).toEqual([
        { version: 1, name: "001_catalog_core", appliedAt: "2026-02-03T04:05:06.000Z" },
        { version: 2, name: "002_artifacts_and_evidence", appliedAt: "2026-02-03T04:05:06.000Z" },
        { version: 3, name: "003_geometry_and_education", appliedAt: "2026-02-03T04:05:06.000Z" },
        { version: 4, name: "004_operations_and_validation", appliedAt: "2026-02-03T04:05:06.000Z" },
        { version: 5, name: "005_request_header_profile_binding", appliedAt: "2026-02-03T04:05:06.000Z" },
      ]);
      expect(migrationChecksum(CATALOG_MIGRATIONS[0]!)).toBe("025b6289502b0d3984706a641a4d6fd44167f1432574f7ab8b34796c27d2a2f0");
      expect(migrationChecksum(CATALOG_MIGRATIONS[1]!)).toBe("9dc669a1c588a84c5111d66b4996378def12318c4a0e4737eed1aaefeeac3a23");
      expect(runCatalogMigrations(temporary.connection)).toEqual([]);

      const tables = temporary.connection.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all().map((row) => row.name);
      expect(tables).toEqual([
        "analysis_versions",
        "artifact_links",
        "artifacts",
        "attempt_reservations",
        "budget_authorizations",
        "catalog_entries",
        "component_mesh_mapping_evidence",
        "component_mesh_mappings",
        "contradiction_claims",
        "contradiction_resolutions",
        "contradictions",
        "credit_records",
        "educational_card_claims",
        "educational_card_contradictions",
        "educational_card_sources",
        "educational_card_unknowns",
        "educational_cards",
        "entities",
        "evidence_records",
        "geometry_part_evidence",
        "geometry_parts",
        "geometry_records",
        "hook_records",
        "idempotency_records",
        "identification_inputs",
        "operational_records",
        "preflight_manifests",
        "preflight_reviews",
        "processing_jobs",
        "processing_transitions",
        "provenance",
        "resource_attempts",
        "schema_migrations",
        "sources",
        "technical_attributes",
        "validation_leases",
        "validation_records",
        "validation_requests",
      ]);

      expect(() => temporary.connection.prepare(
        "INSERT INTO entities(id, analysis_version_id, kind, stable_key, label) VALUES (?, ?, ?, ?, ?)",
      ).run(["entity-orphan", "missing-analysis", "board", "board", null])).toThrow(/FOREIGN KEY constraint failed/);

      expect(() => temporary.connection.prepare(
        "INSERT INTO artifacts(id, sha256, byte_size, media_type, store_key, state, created_at, quarantine_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["artifact-bad", "a".repeat(64), 1, "application/octet-stream", "a", "active", "2026-01-01T00:00:00.000Z", "not allowed"])).toThrow(/CHECK constraint failed/);

      const migrationCount = temporary.connection.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get();
      expect(scalarNumber(migrationCount?.count)).toBe(4);
    } finally {
      temporary.close();
    }
  });

  it("rejects an altered applied migration during startup without changing history", async () => {
    await withTemporaryTestDirectory("btc-sqlite-integrity", (directory) => {
      const filename = directory.path("catalog.sqlite");
      const initial = openMigratedCatalogDatabase(
        { filename },
        { now: () => "2026-03-01T00:00:00.000Z" },
      );
      initial.close();

      const altered: readonly CatalogMigration[] = CATALOG_MIGRATIONS.map((migration) =>
        migration.version === 3
          ? { ...migration, sql: `${migration.sql}\n-- altered after deployment` }
          : migration,
      );

      expect(() => openMigratedCatalogDatabase({ filename }, { migrations: altered })).toThrowError(
        expect.objectContaining({
          name: "MigrationIntegrityError",
          code: "altered_applied_migration",
          version: 3,
        }) as MigrationIntegrityError,
      );

      const verified = openMigratedCatalogDatabase({ filename });
      try {
        const rows = verified.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all();
        expect(rows).toEqual([
          { version: 1, name: "001_catalog_core" },
          { version: 2, name: "002_artifacts_and_evidence" },
          { version: 3, name: "003_geometry_and_education" },
          { version: 4, name: "004_operations_and_validation" },
          { version: 5, name: "005_request_header_profile_binding" },
        ]);
      } finally {
        verified.close();
      }
    });
  });

  it("persists evidence-backed geometry and cards while keeping published analyses immutable", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-sqlite-geometry" });
    try {
      runCatalogMigrations(temporary.connection);
      temporary.connection.prepare(
        "INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(["analysis-geometry", "1.0", "rules-1", "draft", "2026-04-01T00:00:00.000Z"]);
      temporary.connection.prepare(
        "INSERT INTO entities(id, analysis_version_id, kind, stable_key, label) VALUES (?, ?, ?, ?, ?)",
      ).run(["component-1", "analysis-geometry", "component", "cpu", "Processor"]);
      temporary.connection.prepare(
        "INSERT INTO entities(id, analysis_version_id, kind, stable_key, label) VALUES (?, ?, ?, ?, ?)",
      ).run(["accessory-1", "analysis-geometry", "accessory", "cooler", "Cooler"]);
      temporary.connection.prepare(
        "INSERT INTO artifacts(id, sha256, byte_size, media_type, store_key, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(["glb-1", "a".repeat(64), 8, "model/gltf-binary", "sha256/aa", "active", "2026-04-01T00:00:00.000Z"]);
      temporary.connection.prepare(
        "INSERT INTO sources(id, analysis_version_id, publisher, official, locator, resource_kind, applicability_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["source-1", "analysis-geometry", "Maker", 1, "https://example.test/board", "product_page", EMPTY_SCOPE, "2026-04-01T00:00:00.000Z"]);
      temporary.connection.prepare(
        "INSERT INTO technical_attributes(id, analysis_version_id, entity_id, path, value_json, value_type, state, quality, applicability_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["attribute-1", "analysis-geometry", "component-1", "identity.commercial_model", JSON.stringify("Processor"), "string", "officially_verified", "direct_exact", EMPTY_SCOPE]);
      temporary.connection.prepare(
        "INSERT INTO evidence_records(id, attribute_id, origin, source_id, polarity, applicability_json, observed_value_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(["evidence-1", "attribute-1", "source", "source-1", "supports", EMPTY_SCOPE, JSON.stringify("Processor")]);
      temporary.connection.prepare(
        "INSERT INTO geometry_records(id, analysis_version_id, version, cad_status, source_kind, coverage_state, active_glb_artifact_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["geometry-1", "analysis-geometry", 1, "not_searched", "evidence_fallback", "partial", "glb-1", "active", "2026-04-01T00:00:00.000Z"]);
      temporary.connection.prepare(
        "INSERT INTO geometry_parts(id, geometry_record_id, entity_id, entity_kind, face, representation, node_name, dimensions_json, transform_json, unknown_fields_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["part-1", "geometry-1", "component-1", "component", "front", "flat", "cpu-node", JSON.stringify({ x: 10, y: 10, z: 0 }), null, JSON.stringify(["height"])]);
      temporary.connection.prepare(
        "INSERT INTO geometry_part_evidence(geometry_part_id, evidence_id) VALUES (?, ?)",
      ).run(["part-1", "evidence-1"]);
      temporary.connection.prepare(
        "INSERT INTO component_mesh_mappings(id, geometry_record_id, component_id, geometry_part_id, node_name, face, selectable) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(["mapping-1", "geometry-1", "component-1", "part-1", "cpu-node", "front", 1]);
      temporary.connection.prepare(
        "INSERT INTO component_mesh_mapping_evidence(mapping_id, evidence_id) VALUES (?, ?)",
      ).run(["mapping-1", "evidence-1"]);
      temporary.connection.prepare(
        "INSERT INTO educational_cards(id, analysis_version_id, component_id, locale, title, summary) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(["card-1", "analysis-geometry", "component-1", "es", "Procesador", "Procesa instrucciones."]);
      temporary.connection.prepare(
        "INSERT INTO educational_card_claims(card_id, attribute_id, ordinal) VALUES (?, ?, ?)",
      ).run(["card-1", "attribute-1", 0]);

      expect(temporary.connection.prepare("SELECT COUNT(*) AS count FROM component_mesh_mappings").get()).toMatchObject({ count: 1 });
      expect(temporary.connection.prepare("SELECT COUNT(*) AS count FROM educational_card_claims").get()).toMatchObject({ count: 1 });

      temporary.connection.prepare(
        "INSERT INTO geometry_parts(id, geometry_record_id, entity_id, entity_kind, face, representation, node_name, dimensions_json, unknown_fields_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["part-accessory", "geometry-1", "accessory-1", "accessory", null, "flat", "cooler-node", JSON.stringify({ x: 20, y: 20, z: 0 }), "[]"]);
      expect(() => temporary.connection.prepare(
        "INSERT INTO component_mesh_mappings(id, geometry_record_id, component_id, geometry_part_id, node_name, face, selectable) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(["mapping-accessory", "geometry-1", "accessory-1", "part-accessory", "cooler-node", "front", 1])).toThrow(
        /component mapping must resolve one same-analysis component part/,
      );

      expect(() => temporary.connection.prepare(
        "UPDATE analysis_versions SET rules_version = ?, status = ?, published_at = ? WHERE id = ?",
      ).run(["rules-2", "published", "2026-04-02T00:00:00.000Z", "analysis-geometry"])).toThrow(
        /publishing may only set status and published_at/,
      );
      temporary.connection.prepare(
        "UPDATE analysis_versions SET status = ?, published_at = ? WHERE id = ?",
      ).run(["published", "2026-04-02T00:00:00.000Z", "analysis-geometry"]);
      expect(() => temporary.connection.prepare(
        "UPDATE analysis_versions SET rules_version = ? WHERE id = ?",
      ).run(["rules-2", "analysis-geometry"])).toThrow(/published analysis versions are immutable/);
      expect(() => temporary.connection.prepare(
        "DELETE FROM analysis_versions WHERE id = ?",
      ).run(["analysis-geometry"])).toThrow(/published analysis versions are immutable/);
    } finally {
      temporary.close();
    }
  });

  it("binds reviews to immutable manifest checksums and keeps audit records append-only", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-sqlite-operations" });
    try {
      runCatalogMigrations(temporary.connection);
      temporary.connection.prepare(
        "INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(["analysis-ops", "1.0", "rules-1", "processing", "2026-05-01T00:00:00.000Z"]);
      const manifestSha = "b".repeat(64);
      temporary.connection.prepare(
        "INSERT INTO preflight_manifests(id, version, manifest_sha256, payload_json, valid_from, valid_until, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["manifest-1", 1, manifestSha, "{}", "2026-05-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z", "ready", "2026-05-01T00:00:00.000Z"]);

      expect(() => temporary.connection.prepare(
        "INSERT INTO preflight_reviews(id, manifest_id, manifest_version, manifest_sha256, decision, reviewed_by, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(["review-mismatch", "manifest-1", 1, "c".repeat(64), "approved", "owner", "2026-05-02T00:00:00.000Z"])).toThrow(/FOREIGN KEY constraint failed/);

      temporary.connection.prepare(
        "INSERT INTO preflight_reviews(id, manifest_id, manifest_version, manifest_sha256, decision, reviewed_by, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(["review-rejected", "manifest-1", 1, manifestSha, "rejected", "owner", "2026-05-02T00:00:00.000Z"]);
      const insertAuthorization = temporary.connection.prepare(
        "INSERT INTO budget_authorizations(id, kind, preflight_manifest_id, preflight_manifest_version, preflight_manifest_sha256, reviewed_by_review_id, resource_scope_json, max_amounts_json, max_attempts, valid_from, valid_until, state, authorized_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      expect(() => insertAuthorization.run(["auth-rejected", "real_e2e", "manifest-1", 1, manifestSha, "review-rejected", "{}", "[]", 1, "2026-05-03T00:00:00.000Z", "2026-05-30T00:00:00.000Z", "active", "owner", "2026-05-03T00:00:00.000Z"])).toThrow(
        /requires an approved checksum-matched ready manifest review/,
      );

      temporary.connection.prepare(
        "INSERT INTO preflight_reviews(id, manifest_id, manifest_version, manifest_sha256, decision, reviewed_by, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(["review-approved", "manifest-1", 1, manifestSha, "approved", "owner", "2026-05-02T00:00:00.000Z"]);
      insertAuthorization.run(["auth-1", "real_e2e", "manifest-1", 1, manifestSha, "review-approved", "{}", "[]", 2, "2026-05-03T00:00:00.000Z", "2026-05-30T00:00:00.000Z", "active", "owner", "2026-05-03T00:00:00.000Z"]);

      expect(() => temporary.connection.prepare("UPDATE preflight_manifests SET payload_json = ? WHERE id = ? AND version = ?").run(["{\"changed\":true}", "manifest-1", 1])).toThrow(/preflight manifests are immutable/);
      expect(() => temporary.connection.prepare("UPDATE preflight_reviews SET decision = ? WHERE id = ?").run(["rejected", "review-approved"])).toThrow(/preflight reviews are append-only/);
      expect(() => temporary.connection.prepare("UPDATE budget_authorizations SET max_attempts = ? WHERE id = ?").run([3, "auth-1"])).toThrow(/budget authorization scope is immutable/);

      temporary.connection.prepare(
        "INSERT INTO processing_jobs(id, analysis_version_id, kind, fingerprint, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(["job-1", "analysis-ops", "initial_analysis", "d".repeat(64), "queued", "2026-05-03T00:00:00.000Z", "2026-05-03T00:00:00.000Z"]);
      temporary.connection.prepare(
        "INSERT INTO processing_transitions(id, job_id, from_state, to_state, reason, occurred_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(["transition-1", "job-1", null, "queued", "created", "2026-05-03T00:00:00.000Z"]);
      expect(() => temporary.connection.prepare("UPDATE processing_transitions SET reason = ? WHERE id = ?").run(["rewritten", "transition-1"])).toThrow(/processing transitions are append-only/);

      const insertOperation = temporary.connection.prepare(
        "INSERT INTO operational_records(id, analysis_version_id, kind, input_fingerprint, correlation_id, started_at, duration_ms, result, warnings_json, failure_json, related_version_ids_json, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      insertOperation.run(["operation-reserve", "analysis-ops", "budget_reservation", "e".repeat(64), "correlation-1", "2026-05-03T00:00:00.000Z", 1, "succeeded", "[]", null, "[]", "{}"]);
      temporary.connection.prepare(
        "INSERT INTO attempt_reservations(id, authorization_id, operation_id, operation_kind, exact_resource, reserved_amount, currency_or_credit, attempt_number, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["reservation-1", "auth-1", "external-operation-1", "resource_retrieval", "https://example.test/resource", 0, "USD", 1, "reserved", "2026-05-03T00:00:00.000Z"]);
      temporary.connection.prepare(
        "INSERT INTO credit_records(id, authorization_id, reservation_id, operation_id, kind, reserved_amount, currency_or_credit, remaining_amount, remaining_attempts, operational_record_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["credit-1", "auth-1", "reservation-1", "external-operation-1", "reservation", 0, "USD", 0, 1, "operation-reserve", "2026-05-03T00:00:00.000Z"]);
      expect(() => temporary.connection.prepare("DELETE FROM credit_records WHERE id = ?").run(["credit-1"])).toThrow(/credit records are append-only/);
      expect(() => temporary.connection.prepare("UPDATE operational_records SET duration_ms = ? WHERE id = ?").run([2, "operation-reserve"])).toThrow(/operational records are append-only/);

      insertOperation.run(["operation-validation", "analysis-ops", "validation", "f".repeat(64), "correlation-2", "2026-05-03T00:00:00.000Z", 2, "succeeded", "[]", null, "[]", "{}"]);
      temporary.connection.prepare(
        "INSERT INTO validation_requests(id, fingerprint, check_set_hash, trigger, requested_at) VALUES (?, ?, ?, ?, ?)",
      ).run(["request-1", "1".repeat(64), "2".repeat(64), "manual", "2026-05-03T00:00:00.000Z"]);
      temporary.connection.prepare(
        "INSERT INTO validation_records(id, operational_record_id, fingerprint, check_set_hash, status, cache_status, result, checks_json, request_ids_json, triggers_json, pass_count, failure_count, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(["validation-1", "operation-validation", "1".repeat(64), "2".repeat(64), "completed", "miss", "passed", "[]", JSON.stringify(["request-1"]), JSON.stringify(["manual"]), 1, 0, 2, "2026-05-03T00:00:00.000Z"]);
      temporary.connection.prepare("UPDATE validation_requests SET validation_record_id = ? WHERE id = ?").run(["validation-1", "request-1"]);
      expect(() => temporary.connection.prepare("UPDATE validation_requests SET validation_record_id = ? WHERE id = ?").run(["validation-1", "request-1"])).toThrow(/may only attach one final record once/);
      expect(() => temporary.connection.prepare("UPDATE validation_records SET duration_ms = ? WHERE id = ?").run([3, "validation-1"])).toThrow(/validation records are append-only/);
      expect(() => temporary.connection.prepare(
        "INSERT INTO validation_requests(id, validation_record_id, fingerprint, check_set_hash, trigger, requested_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(["request-mismatch", "validation-1", "3".repeat(64), "2".repeat(64), "hook", "2026-05-03T00:00:00.000Z"])).toThrow(/must match fingerprint and check set/);
    } finally {
      temporary.close();
    }
  });

  it("rolls back the complete migration batch when a pending migration fails", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-sqlite-atomic" });
    try {
      const broken: readonly CatalogMigration[] = [
        CATALOG_MIGRATIONS[0]!,
        { ...CATALOG_MIGRATIONS[1]!, sql: `${CATALOG_MIGRATIONS[1]!.sql}\nTHIS IS NOT SQL;` },
      ];
      expect(() => runCatalogMigrations(temporary.connection, { migrations: broken })).toThrow();

      const remaining = temporary.connection.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ).get();
      expect(scalarNumber(remaining?.count)).toBe(0);
    } finally {
      temporary.close();
    }
  });

  it("allows reopening an existing database only after migration integrity verification", async () => {
    await withTemporaryTestDirectory("btc-sqlite-reopen", (directory) => {
      const filename = directory.path("catalog.sqlite");
      const first = openCatalogDatabase({ filename, busyTimeoutMs: 100 });
      runCatalogMigrations(first);
      first.close();

      const second = openCatalogDatabase({ filename, busyTimeoutMs: 100 });
      try {
        expect(runCatalogMigrations(second)).toEqual([]);
      } finally {
        second.close();
      }
    });
  });
});
