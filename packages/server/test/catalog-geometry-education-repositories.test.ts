import type { EducationalCard } from "@btc/shared";
import { describe, expect, it } from "vitest";
import {
  CatalogRepository,
  CatalogRepositoryError,
  EducationRepository,
  GeometryRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type GeometryPersistenceAggregate,
} from "../src/catalog/infrastructure/sqlite";
import type { SqliteExecutorPort } from "../src/catalog/ports";

const CREATED_AT = "2026-06-01T00:00:00.000Z";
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
const EMPTY_SCOPE_JSON = JSON.stringify(EMPTY_SCOPE);

function seedAnalysis(executor: SqliteExecutorPort, id: string, status = "draft"): void {
  executor.prepare(
    `INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at)
     VALUES (?, '1.0', 'rules-1', ?, ?)`,
  ).run([id, status, CREATED_AT]);
}

function seedContent(executor: SqliteExecutorPort, analysisId = "analysis-1"): void {
  seedAnalysis(executor, analysisId);
  executor.prepare(
    "INSERT INTO entities(id, analysis_version_id, kind, stable_key, label) VALUES (?, ?, 'component', ?, ?)",
  ).run(["component-1", analysisId, "processor", "Processor"]);
  executor.prepare(
    `INSERT INTO sources(
       id, analysis_version_id, publisher, official, locator, resource_kind, applicability_json, created_at
     ) VALUES (?, ?, ?, 1, ?, 'product_page', ?, ?)`,
  ).run(["source-1", analysisId, "Maker", "https://example.test/board", EMPTY_SCOPE_JSON, CREATED_AT]);
  const insertAttribute = executor.prepare(
    `INSERT INTO technical_attributes(
       id, analysis_version_id, entity_id, path, value_json, value_type, state, quality,
       applicability_json, derivation_json
     ) VALUES (?, ?, 'component-1', ?, ?, 'string', ?, ?, ?, NULL)`,
  );
  insertAttribute.run([
    "attribute-verified",
    analysisId,
    "identity.commercial_model",
    JSON.stringify("Processor"),
    "officially_verified",
    "direct_exact",
    EMPTY_SCOPE_JSON,
  ]);
  insertAttribute.run([
    "attribute-unknown",
    analysisId,
    "identity.physical_variant",
    null,
    "unknown",
    "unassessed",
    EMPTY_SCOPE_JSON,
  ]);
  insertAttribute.run([
    "attribute-contradicted",
    analysisId,
    "identity.pcb_revision",
    null,
    "contradicted",
    "limited",
    EMPTY_SCOPE_JSON,
  ]);
  executor.prepare(
    `INSERT INTO evidence_records(
       id, attribute_id, origin, source_id, polarity, applicability_json, observed_value_json
     ) VALUES (?, ?, 'source', 'source-1', 'supports', ?, ?)`,
  ).run(["evidence-verified", "attribute-verified", EMPTY_SCOPE_JSON, JSON.stringify("Processor")]);
  executor.prepare(
    `INSERT INTO evidence_records(
       id, attribute_id, origin, source_id, polarity, applicability_json, observed_value_json
     ) VALUES (?, ?, 'source', 'source-1', 'contradicts', ?, ?)`,
  ).run(["evidence-contradicted", "attribute-contradicted", EMPTY_SCOPE_JSON, JSON.stringify("Rev B")]);
  executor.prepare(
    `INSERT INTO contradictions(id, analysis_version_id, status, affected_path, applicability_json, created_at)
     VALUES ('contradiction-1', ?, 'unresolved', 'identity.pcb_revision', ?, ?)`,
  ).run([analysisId, EMPTY_SCOPE_JSON, CREATED_AT]);
  executor.prepare(
    `INSERT INTO artifacts(id, sha256, byte_size, media_type, store_key, state, created_at)
     VALUES ('glb-1', ?, 8, 'model/gltf-binary', 'sha256/aa', 'pending', ?)`,
  ).run(["a".repeat(64), CREATED_AT]);
}

function geometryAggregate(overrides: Partial<GeometryPersistenceAggregate> = {}): GeometryPersistenceAggregate {
  return {
    schemaVersion: "1.0",
    id: "geometry-1",
    analysisVersionId: "analysis-1",
    version: 1,
    cadStatus: "retrieved",
    sourceKind: "evidence_fallback",
    coverageState: "partial",
    activeGlbArtifactId: "glb-1",
    status: "validated",
    createdAt: CREATED_AT,
    parts: [{
      schema_version: "1.0",
      id: "part-1",
      entity_id: "component-1",
      entity_kind: "component",
      face: "front",
      representation: "flat",
      node_name: "processor-node",
      dimensions_mm: { x: 10, y: 10, z: 0 },
      transform: null,
      evidence_ids: ["evidence-verified"],
      unknown_fields: ["height"],
    }],
    mappings: [{
      schema_version: "1.0",
      id: "mapping-1",
      component_id: "component-1",
      entity_kind: "component",
      geometry_part_id: "part-1",
      glb_node_name: "processor-node",
      face: "front",
      evidence_ids: ["evidence-verified"],
      selectable: true,
    }],
    ...overrides,
  };
}

function expectRepositoryCode(action: () => unknown, code: CatalogRepositoryError["code"]): void {
  expect(action).toThrowError(expect.objectContaining({
    name: "CatalogRepositoryError",
    code,
  }) as CatalogRepositoryError);
}

describe("geometry repository", () => {
  it("persists validated parts and mappings atomically, then activates only an integrity-active projection", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-geometry-repository" });
    try {
      runCatalogMigrations(temporary.connection);
      seedContent(temporary.connection);
      const repository = new GeometryRepository(temporary.connection);
      const input = geometryAggregate();

      expect(repository.save(input)).toEqual(input);
      expect(repository.getById(input.id)).toEqual(input);
      expectRepositoryCode(() => repository.activate("analysis-1", input.id), "artifact_not_active");
      expect(repository.getActiveByAnalysis("analysis-1")).toBeNull();

      temporary.connection.prepare("UPDATE artifacts SET state = 'active' WHERE id = 'glb-1'").run();
      const active = repository.activate("analysis-1", input.id);
      expect(active.status).toBe("active");
      expect(repository.getActiveByAnalysis("analysis-1")?.mappings).toEqual(input.mappings);
    } finally {
      temporary.close();
    }
  });

  it("validates the complete mapping before insertion and leaves no partial aggregate", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-geometry-rollback" });
    try {
      runCatalogMigrations(temporary.connection);
      seedContent(temporary.connection);
      const repository = new GeometryRepository(temporary.connection);
      const invalid = geometryAggregate({
        mappings: [{ ...geometryAggregate().mappings[0]!, glb_node_name: "different-node" }],
      });

      expectRepositoryCode(() => repository.save(invalid), "invalid_aggregate");
      expect(temporary.connection.prepare("SELECT COUNT(*) AS count FROM geometry_records").get()).toMatchObject({ count: 0 });
      expect(temporary.connection.prepare("SELECT COUNT(*) AS count FROM geometry_parts").get()).toMatchObject({ count: 0 });
    } finally {
      temporary.close();
    }
  });

  it("rejects activation when mapped geometry depends on contradicted evidence", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-geometry-contradiction" });
    try {
      runCatalogMigrations(temporary.connection);
      seedContent(temporary.connection);
      temporary.connection.prepare("UPDATE artifacts SET state = 'active' WHERE id = 'glb-1'").run();
      const repository = new GeometryRepository(temporary.connection);
      const contradicted = geometryAggregate({
        parts: [{ ...geometryAggregate().parts[0]!, evidence_ids: ["evidence-contradicted"] }],
        mappings: [{ ...geometryAggregate().mappings[0]!, evidence_ids: ["evidence-contradicted"] }],
      });
      repository.save(contradicted);

      expectRepositoryCode(
        () => repository.activate("analysis-1", contradicted.id),
        "projection_mismatch",
      );
      expect(repository.getActiveByAnalysis("analysis-1")).toBeNull();
    } finally {
      temporary.close();
    }
  });
});

describe("education repository", () => {
  it("persists every card relation as bound data and rejects additions after publication", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-education-repository" });
    try {
      runCatalogMigrations(temporary.connection);
      seedContent(temporary.connection);
      const repository = new EducationRepository(temporary.connection);
      const card: EducationalCard = {
        schema_version: "1.0",
        id: "card-1",
        component_id: "component-1",
        locale: "es",
        title: "Procesador '); DROP TABLE educational_cards; --",
        summary: "Procesa instrucciones con respaldo documental.",
        claim_ids: ["attribute-verified"],
        unknown_attribute_ids: ["attribute-unknown"],
        contradiction_ids: ["contradiction-1"],
        source_ids: ["source-1"],
      };

      expect(repository.saveCard(card)).toEqual(card);
      expect(repository.getCard(card.id)).toEqual(card);
      expect(repository.listByAnalysis("analysis-1", "es")).toEqual([card]);
      expect(temporary.connection.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'educational_cards'",
      ).get()).toEqual({ name: "educational_cards" });

      temporary.connection.prepare(
        "UPDATE analysis_versions SET status = 'published', published_at = ? WHERE id = 'analysis-1'",
      ).run(["2026-06-02T00:00:00.000Z"]);
      expectRepositoryCode(
        () => repository.saveCard({ ...card, id: "card-2", locale: "en" }),
        "analysis_immutable",
      );
      expect(repository.listByAnalysis("analysis-1")).toEqual([card]);
    } finally {
      temporary.close();
    }
  });
});

describe("catalog and immutable-version repository", () => {
  it("publishes with compare-and-swap pointers and records the successor reason without changing its predecessor", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-catalog-repository" });
    try {
      runCatalogMigrations(temporary.connection);
      seedAnalysis(temporary.connection, "analysis-v1");
      const repository = new CatalogRepository(temporary.connection);
      repository.createEntry({
        schema_version: "1.0",
        id: "catalog-1",
        applicability: EMPTY_SCOPE,
        active_analysis_version_id: null,
        created_at: CREATED_AT,
      });
      repository.publish({
        analysisVersionId: "analysis-v1",
        catalogEntryId: "catalog-1",
        expectedActiveAnalysisVersionId: null,
        expectedGeometryRecordId: null,
        publishedAt: "2026-06-02T00:00:00.000Z",
      });
      const predecessorBefore = repository.getVersion("analysis-v1");

      const successor = repository.createSuccessor({
        id: "analysis-v2",
        catalogEntryId: "catalog-1",
        predecessorId: "analysis-v1",
        schemaVersion: "1.0",
        rulesVersion: "rules-2",
        createdAt: "2026-06-03T00:00:00.000Z",
        supersedeReason: "New applicable official revision note",
      });
      repository.createSuccessor({
        id: "analysis-stale",
        catalogEntryId: "catalog-1",
        predecessorId: "analysis-v1",
        schemaVersion: "1.0",
        rulesVersion: "rules-2",
        createdAt: "2026-06-03T00:01:00.000Z",
        supersedeReason: "Concurrent stale candidate",
      });
      expect(successor.predecessorId).toBe("analysis-v1");
      expect(successor.supersedeReason).toBe("New applicable official revision note");

      repository.publish({
        analysisVersionId: "analysis-v2",
        catalogEntryId: "catalog-1",
        expectedActiveAnalysisVersionId: "analysis-v1",
        expectedGeometryRecordId: null,
        publishedAt: "2026-06-04T00:00:00.000Z",
      });

      expect(repository.getEntry("catalog-1")?.active_analysis_version_id).toBe("analysis-v2");
      expect(repository.getVersion("analysis-v1")).toEqual(predecessorBefore);
      expect(repository.getVersion("analysis-v2")).toMatchObject({
        status: "published",
        predecessorId: "analysis-v1",
        supersedeReason: "New applicable official revision note",
      });
      expectRepositoryCode(() => repository.publish({
        analysisVersionId: "analysis-stale",
        catalogEntryId: "catalog-1",
        expectedActiveAnalysisVersionId: "analysis-v1",
        expectedGeometryRecordId: null,
        publishedAt: "2026-06-05T00:00:00.000Z",
      }), "stale_active_pointer");
      expect(repository.getVersion("analysis-stale")?.status).toBe("draft");
      expect(repository.listVersions("catalog-1").map((version) => version.id)).toEqual([
        "analysis-v1",
        "analysis-v2",
        "analysis-stale",
      ]);
    } finally {
      temporary.close();
    }
  });

  it("participates in a caller transaction and rolls back the whole unit", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-catalog-transaction" });
    try {
      runCatalogMigrations(temporary.connection);
      const repository = new CatalogRepository(temporary.connection);
      expect(() => temporary.connection.transaction("immediate", (transaction) => {
        repository.createEntry({
          schema_version: "1.0",
          id: "catalog-rolled-back",
          applicability: EMPTY_SCOPE,
          active_analysis_version_id: null,
          created_at: CREATED_AT,
        }, transaction);
        throw new Error("rollback aggregate unit");
      })).toThrow("rollback aggregate unit");
      expect(repository.getEntry("catalog-rolled-back")).toBeNull();
    } finally {
      temporary.close();
    }
  });
});
