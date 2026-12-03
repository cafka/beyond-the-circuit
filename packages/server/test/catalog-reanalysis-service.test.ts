import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CatalogRepository,
  JobRepository,
  ProvenanceRepository,
  SourceRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type TemporaryCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";
import { ReanalysisService, type ReanalysisIdKind } from "../src/catalog/application";
import { afterEach, describe, expect, it } from "vitest";

const CREATED_AT = "2026-12-15T10:00:00.000Z";
const REANALYZED_AT = "2026-12-16T10:00:00.000Z";
const CHECKSUM = "a".repeat(64);
const SCOPE = {
  manufacturer: "Example Devices",
  family: "Orbit",
  commercial_model: "Orbit Board",
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
} as const;
const databases: TemporaryCatalogDatabase[] = [];

function ids(): (kind: ReanalysisIdKind) => string {
  const counts = new Map<ReanalysisIdKind, number>();
  return (kind) => {
    const next = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, next);
    return `new-${kind}-${next}`;
  };
}

function createHarness(): {
  readonly database: TemporaryCatalogDatabase;
  readonly service: ReanalysisService;
  readonly analyses: AnalysisRepository;
  readonly artifacts: ArtifactMetadataRepository;
  readonly catalogs: CatalogRepository;
  readonly jobs: JobRepository;
  readonly sources: SourceRepository;
} {
  const database = createTemporaryCatalogDatabase({ prefix: "btc-reanalysis" });
  databases.push(database);
  runCatalogMigrations(database.connection);
  const analyses = new AnalysisRepository(database.connection);
  const artifacts = new ArtifactMetadataRepository(database.connection);
  const catalogs = new CatalogRepository(database.connection);
  const sources = new SourceRepository(database.connection);
  const provenance = new ProvenanceRepository(database.connection);

  catalogs.createEntry({
    schema_version: "1.0",
    id: "catalog-1",
    applicability: SCOPE,
    active_analysis_version_id: null,
    created_at: CREATED_AT,
  });
  analyses.save({
    analysis: {
      schema_version: "1.0",
      id: "analysis-v1",
      catalog_entry_id: null,
      predecessor_id: null,
      rules_version: "rules-1",
      status: "draft",
      identification_snapshot_id: "snapshot-v1",
      created_at: CREATED_AT,
      published_at: null,
      supersede_reason: null,
    },
    identificationInput: {
      schema_version: "1.0",
      id: "snapshot-v1",
      analysis_version_id: "analysis-v1",
      identification_schema_version: "1.0",
      payload: {
        schema_version: "1.0",
        candidatos_descartados: [{ modelo: "Orbit Board Mini", motivo: "connector mismatch" }],
      },
      payload_sha256: "b".repeat(64),
      captured_at: CREATED_AT,
    },
    entities: [{
      schema_version: "1.0",
      id: "board-v1",
      analysis_version_id: "analysis-v1",
      kind: "board",
      parent_id: null,
      stable_key: "input-board",
      label: "Orbit Board",
    }],
  });
  sources.save({
    schema_version: "1.0",
    id: "source-v1",
    analysis_version_id: "analysis-v1",
    publisher: "Example Devices",
    official: true,
    locator: "https://example.test/orbit",
    resource_kind: "product_page",
    publication_date: "2026-12-01",
    applicability: SCOPE,
    created_at: CREATED_AT,
    accessed_at: CREATED_AT,
    retrieval_result: "timeout",
  });
  sources.appendAttempt({
    schema_version: "1.0",
    id: "attempt-v1",
    source_id: "source-v1",
    operation_id: "operation-v1",
    started_at: CREATED_AT,
    duration_ms: 500,
    result: "timeout",
    failure: {
      category: "timeout",
      http_status: null,
      code: "ETIMEDOUT",
      message: "Timed out",
      retryable: true,
    },
    artifact_id: null,
  });
  artifacts.save({
    schema_version: "1.0",
    id: "artifact-v1",
    sha256: CHECKSUM,
    byte_size: 12,
    media_type: "application/pdf",
    store_key: `sha256/${CHECKSUM}`,
    state: "active",
    created_at: CREATED_AT,
    quarantine_reason: null,
  });
  provenance.save({
    schema_version: "1.0",
    id: "provenance-v1",
    analysis_version_id: "analysis-v1",
    kind: "retrieval",
    source_ids: ["source-v1"],
    source_locators: ["https://example.test/orbit"],
    resource_attempt_ids: ["attempt-v1"],
    artifact_ids: ["artifact-v1"],
    artifact_checksums: [CHECKSUM],
    transformations: [],
    adapters: [{ id: "official-example", version: "1.0" }],
    created_at: CREATED_AT,
  });
  artifacts.addLink({
    schema_version: "1.0",
    id: "link-v1",
    artifact_id: "artifact-v1",
    analysis_version_id: "analysis-v1",
    role: "source_resource",
    provenance_id: "provenance-v1",
  });
  catalogs.publish({
    analysisVersionId: "analysis-v1",
    catalogEntryId: "catalog-1",
    expectedActiveAnalysisVersionId: null,
    expectedGeometryRecordId: null,
    publishedAt: "2026-12-15T11:00:00.000Z",
  });

  const service = new ReanalysisService({
    connection: database.connection,
    artifactLifecycle: {
      verifyActive: async (artifactId) => {
        const artifact = artifacts.getById(artifactId);
        if (artifact === null || artifact.state !== "active") throw new Error("invalid artifact");
        return artifact;
      },
    },
    now: () => REANALYZED_AT,
    nextId: ids(),
  });
  return {
    database,
    service,
    analyses,
    artifacts,
    catalogs,
    jobs: new JobRepository(database.connection),
    sources,
  };
}

async function requestReanalysis(harness: ReturnType<typeof createHarness>) {
  return harness.service.create({
    schemaVersion: "1.0",
    predecessorAnalysisVersionId: "analysis-v1",
    reason: "Current sources and rules requested",
    rulesVersion: "rules-2",
    adapters: [{ id: "official-example", version: "1.0" }],
  });
}

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
});

describe("ReanalysisService", () => {
  it("creates an isolated successor job without changing the active catalog version", async () => {
    const harness = createHarness();
    const result = await requestReanalysis(harness);
    const successor = harness.analyses.getById(result.analysis.id);

    expect(result.analysis).toMatchObject({
      predecessorId: "analysis-v1",
      catalogEntryId: "catalog-1",
      status: "draft",
      rulesVersion: "rules-2",
    });
    expect(successor?.identificationInput.payload).toEqual(
      harness.analyses.getById("analysis-v1")?.identificationInput.payload,
    );
    expect(result.job).toMatchObject({
      kind: "reanalysis",
      state: "queued",
      predecessor_analysis_version_id: "analysis-v1",
      catalog_entry_id: null,
    });
    expect(harness.jobs.listTransitions(result.job.id)).toHaveLength(1);
    expect(harness.catalogs.getEntry("catalog-1")?.active_analysis_version_id).toBe("analysis-v1");
    expect(result.copiedSourceCount).toBe(1);
    expect(harness.sources.listByAnalysis(result.analysis.id)[0]?.source).toMatchObject({
      locator: "https://example.test/orbit",
      accessed_at: null,
      retrieval_result: null,
    });
  });

  it("reuses unchanged active bytes by checksum through a new successor link", async () => {
    const harness = createHarness();
    const result = await requestReanalysis(harness);
    const successorArtifacts = harness.artifacts.listByAnalysis(result.analysis.id);

    expect(result.reusedArtifacts).toEqual([{
      artifactId: "artifact-v1",
      sha256: CHECKSUM,
      role: "source_resource",
    }]);
    expect(successorArtifacts).toHaveLength(1);
    expect(successorArtifacts[0]?.artifact.id).toBe("artifact-v1");
    expect(harness.database.connection.prepare("SELECT COUNT(*) AS count FROM artifacts").get()?.count).toBe(1);
  });

  it("preserves predecessor snapshots, discarded candidates, failures, and links", async () => {
    const harness = createHarness();
    const predecessorBefore = harness.analyses.getById("analysis-v1");
    const versionBefore = harness.catalogs.getVersion("analysis-v1");
    const attemptsBefore = harness.sources.listAttempts("source-v1");
    const linksBefore = harness.artifacts.listLinks("artifact-v1").filter(
      (link) => link.analysis_version_id === "analysis-v1",
    );

    await requestReanalysis(harness);

    expect(harness.analyses.getById("analysis-v1")).toEqual(predecessorBefore);
    expect(harness.catalogs.getVersion("analysis-v1")).toEqual(versionBefore);
    expect(harness.sources.listAttempts("source-v1")).toEqual(attemptsBefore);
    expect(harness.artifacts.listLinks("artifact-v1").filter(
      (link) => link.analysis_version_id === "analysis-v1",
    )).toEqual(linksBefore);
    expect(predecessorBefore?.identificationInput.payload).toMatchObject({
      candidatos_descartados: [{ modelo: "Orbit Board Mini" }],
    });
    expect(attemptsBefore[0]?.failure?.category).toBe("timeout");
  });
});
