import { createHash } from "node:crypto";
import type {
  EducationalCardProjection,
  GeometryPart,
  GeometryRecord,
  TechnicalAttribute,
} from "@btc/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactLifecycleCoordinator,
  CatalogPublisher,
  EducationalCardService,
  ViewerProjectionError,
  type GlbValidationResult,
  type PublishCatalogRequest,
} from "../src/catalog/application";
import { InMemoryArtifactStore } from "../src/catalog/infrastructure/artifacts";
import {
  CatalogRepository,
  CatalogRepositoryError,
  GeometryRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type GeometryPersistenceAggregate,
  type TemporaryCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";
import type {
  ArtifactExpectation,
  ArtifactIntegrityExpectation,
  ArtifactIntegrityResult,
  ArtifactRead,
  ArtifactStore,
  PendingArtifactFailure,
  PendingArtifactQuery,
  PendingStoredArtifact,
  SqliteExecutorPort,
  StoredArtifact,
} from "../src/catalog/ports";

const CREATED_AT = "2026-12-12T12:00:00.000Z";
const PUBLISHED_AT = "2026-12-12T13:00:00.000Z";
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
const SCOPE_JSON = JSON.stringify(SCOPE);
const databases: TemporaryCatalogDatabase[] = [];

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function stream(value: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* (): AsyncGenerator<Uint8Array> { yield value; })();
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

class IntegrityToggleStore implements ArtifactStore {
  invalid = false;

  constructor(readonly delegate = new InMemoryArtifactStore(4_096)) {}

  put(input: AsyncIterable<Uint8Array>, expected: ArtifactExpectation): Promise<StoredArtifact> {
    return this.delegate.put(input, expected);
  }
  open(storeKey: string): Promise<ArtifactRead> { return this.delegate.open(storeKey); }
  verify(storeKey: string, expected: ArtifactIntegrityExpectation): Promise<ArtifactIntegrityResult> {
    if (!this.invalid) return this.delegate.verify(storeKey, expected);
    return Promise.resolve({
      status: "mismatch",
      storeKey,
      expectedSha256: expected.sha256,
      actualSha256: "0".repeat(64),
      expectedByteSize: expected.byteSize,
      actualByteSize: expected.byteSize,
    });
  }
  markActive(storeKey: string): Promise<void> { return this.delegate.markActive(storeKey); }
  quarantine(storeKey: string, reason: string): Promise<void> {
    return this.delegate.quarantine(storeKey, reason);
  }
  listPending(query: PendingArtifactQuery): Promise<PendingStoredArtifact[]> {
    return this.delegate.listPending(query);
  }
  recordPendingFailure(storeKey: string, failure: PendingArtifactFailure): Promise<void> {
    return this.delegate.recordPendingFailure(storeKey, failure);
  }
  deletePending(storeKey: string): Promise<boolean> { return this.delegate.deletePending(storeKey); }
}

interface Harness {
  readonly database: TemporaryCatalogDatabase;
  readonly store: IntegrityToggleStore;
  readonly lifecycle: ArtifactLifecycleCoordinator;
  readonly publisher: CatalogPublisher;
  readonly catalogs: CatalogRepository;
}

function createHarness(): Harness {
  const database = createTemporaryCatalogDatabase({ prefix: "btc-catalog-publisher" });
  databases.push(database);
  runCatalogMigrations(database.connection);
  const catalogs = new CatalogRepository(database.connection);
  catalogs.createEntry({
    schema_version: "1.0",
    id: "catalog-1",
    applicability: SCOPE,
    active_analysis_version_id: null,
    created_at: CREATED_AT,
  });
  const store = new IntegrityToggleStore();
  const lifecycle = new ArtifactLifecycleCoordinator({
    store,
    connection: database.connection,
    maxSweepBatch: 5,
    now: () => new Date(CREATED_AT),
  });
  return {
    database,
    store,
    lifecycle,
    publisher: new CatalogPublisher({ connection: database.connection, artifactLifecycle: lifecycle }),
    catalogs,
  };
}

function insertInitialAnalysis(executor: SqliteExecutorPort, id: string): void {
  executor.prepare(
    `INSERT INTO analysis_versions(
       id, catalog_entry_id, predecessor_id, schema_version, rules_version,
       status, created_at, published_at, supersede_reason
     ) VALUES (?, 'catalog-1', NULL, '1.0', 'rules-1', 'draft', ?, NULL, NULL)`,
  ).run([id, CREATED_AT]);
}

function seedAnalysisContent(executor: SqliteExecutorPort, id: string): TechnicalAttribute {
  const componentId = `component-${id}`;
  const sourceId = `source-${id}`;
  const attributeId = `function-${id}`;
  const evidenceId = `evidence-${id}`;
  executor.prepare(
    `INSERT INTO identification_inputs(
       id, analysis_version_id, schema_version, identification_schema_version,
       payload_json, payload_sha256, captured_at
     ) VALUES (?, ?, '1.0', '1.0', '{}', ?, ?)`,
  ).run([`snapshot-${id}`, id, sha256(bytes(`snapshot-${id}`)), CREATED_AT]);
  executor.prepare(
    `INSERT INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label)
     VALUES (?, ?, 'component', NULL, 'processor', 'Processor')`,
  ).run([componentId, id]);
  executor.prepare(
    `INSERT INTO sources(
       id, analysis_version_id, publisher, official, locator, resource_kind,
       applicability_json, created_at, accessed_at, retrieval_result
     ) VALUES (?, ?, 'Example Devices', 1, ?, 'product_page', ?, ?, ?, 'ok')`,
  ).run([sourceId, id, `https://example.test/${id}`, SCOPE_JSON, CREATED_AT, CREATED_AT]);
  const attribute: TechnicalAttribute = {
    schema_version: "1.0",
    id: attributeId,
    entity_id: componentId,
    path: "component.function",
    value: "Controls the documented interface",
    value_type: "string",
    unit: null,
    state: "officially_verified",
    quality: "direct_exact",
    applicability: SCOPE,
    evidence_ids: [evidenceId],
    derivation: null,
  };
  executor.prepare(
    `INSERT INTO technical_attributes(
       id, analysis_version_id, entity_id, path, value_json, value_type, unit,
       state, quality, applicability_json, derivation_json
     ) VALUES (?, ?, ?, ?, ?, 'string', NULL, 'officially_verified',
       'direct_exact', ?, NULL)`,
  ).run([attribute.id, id, componentId, attribute.path, JSON.stringify(attribute.value), SCOPE_JSON]);
  executor.prepare(
    `INSERT INTO evidence_records(
       id, attribute_id, origin, source_id, polarity, source_pointer,
       applicability_json, observed_value_json
     ) VALUES (?, ?, 'source', ?, 'supports', 'section 1', ?, ?)`,
  ).run([evidenceId, attributeId, sourceId, SCOPE_JSON, JSON.stringify(attribute.value)]);
  executor.prepare(
    `INSERT INTO provenance(id, analysis_version_id, kind, data_json, created_at)
     VALUES (?, ?, 'generation', '{}', ?)`,
  ).run([`provenance-${id}`, id, CREATED_AT]);
  return attribute;
}

function geometryRecord(id: string, artifactId: string, checksum: string): GeometryRecord {
  const componentId = `component-${id}`;
  const part: GeometryPart = {
    schema_version: "1.0",
    id: `part-${id}`,
    entity_id: componentId,
    entity_kind: "component",
    face: "front",
    representation: "flat",
    node_name: `processor-node-${id}`,
    dimensions_mm: { x: 10, y: 10, z: 0 },
    transform: null,
    evidence_ids: [`evidence-${id}`],
    unknown_fields: ["dimensions_mm.z"],
  };
  return {
    schema_version: "1.0",
    id: `geometry-${id}`,
    analysis_version_id: id,
    version: 1,
    cad_status: "retrieved",
    source_kind: "evidence_fallback",
    coverage_state: "partial",
    active_glb_artifact: { id: artifactId, checksum, media_type: "model/gltf-binary" },
    faces: {
      front: {
        face: "front",
        coverage_state: "partial",
        root_node_name: `front-root-${id}`,
        part_ids: [part.id],
        evidence_ids: [`evidence-${id}`],
        unsupported_region_ids: [`unsupported-${id}`],
      },
      rear: {
        face: "rear",
        coverage_state: "unavailable",
        root_node_name: null,
        part_ids: [],
        evidence_ids: [],
        unsupported_region_ids: [],
      },
    },
    accessories: [],
    parts: [part],
    coverage: {
      schema_version: "1.0",
      faces: {
        front: {
          face: "front",
          state: "partial",
          supported_region_ids: [part.node_name!],
          unknown_region_ids: [`unsupported-${id}`],
          evidence_ids: [`evidence-${id}`],
        },
        rear: {
          face: "rear",
          state: "unavailable",
          supported_region_ids: [],
          unknown_region_ids: [],
          evidence_ids: [],
        },
      },
      components: {
        manifest_id: `manifest-${id}`,
        manifest_component_count: 1,
        supported_component_ids: [componentId],
        omitted_component_ids: [],
        unknown_component_ids: [],
      },
    },
    exclusions: [],
  };
}

function validation(id: string, artifactId: string, checksum: string): GlbValidationResult {
  return {
    ok: true,
    activeArtifact: { id: artifactId, checksum, media_type: "model/gltf-binary" },
    metadata: {
      validatorId: "builtin-glb-validator",
      validatorVersion: "1.0",
      validationId: `validation-${id}`,
      validatedAt: CREATED_AT,
      artifactId,
      artifactSha256: checksum,
      byteSize: bytes(`glb-${id}`).byteLength,
      roots: { faces: { front: `front-root-${id}` }, accessories: [] },
      mappings: [{ componentId: `component-${id}`, nodeName: `processor-node-${id}`, face: "front" }],
      counts: {
        nodes: 2, meshes: 1, materials: 0, buffers: 1, bufferViews: 1,
        accessors: 1, primitives: 1, triangles: 2, textures: 0, images: 0,
      },
      extensionsUsed: [],
      measuredDimensionsMm: { x: 10, y: 10, z: 0 },
      mappingCount: 1,
      diagnosticsTruncated: false,
    },
    provenance: {
      conversionProvenanceId: `provenance-${id}`,
      mappingManifestId: `mapping-manifest-${id}`,
      evidenceIds: [`evidence-${id}`],
      validatorId: "builtin-glb-validator",
      validatorVersion: "1.0",
      validationId: `validation-${id}`,
      artifactId,
      artifactSha256: checksum,
      result: "validated",
    },
    diagnostics: [],
  };
}

async function prepareVersion(
  harness: Harness,
  id: string,
  predecessorId: string | null,
  supersedeReason = "New applicable evidence",
): Promise<PublishCatalogRequest> {
  if (predecessorId === null) {
    insertInitialAnalysis(harness.database.connection, id);
  } else {
    harness.catalogs.createSuccessor({
      id,
      catalogEntryId: "catalog-1",
      predecessorId,
      schemaVersion: "1.0",
      rulesVersion: "rules-2",
      createdAt: CREATED_AT,
      supersedeReason,
    });
  }
  const attribute = seedAnalysisContent(harness.database.connection, id);
  const artifactBytes = bytes(`glb-${id}`);
  const artifactId = `artifact-${id}`;
  const activated = await harness.lifecycle.storeAndActivate({
    schemaVersion: "1.0",
    artifactId,
    mediaType: "model/gltf-binary",
    createdAt: CREATED_AT,
    bytes: stream(artifactBytes),
    expectation: { maxBytes: 128, expectedSha256: sha256(artifactBytes) },
    link: {
      schema_version: "1.0",
      id: `artifact-link-${id}`,
      analysis_version_id: id,
      role: "geometry_output",
      provenance_id: `provenance-${id}`,
    },
  });
  const record = geometryRecord(id, artifactId, activated.artifact.sha256);
  const aggregate: GeometryPersistenceAggregate = {
    schemaVersion: "1.0",
    id: record.id,
    analysisVersionId: id,
    version: 1,
    cadStatus: record.cad_status,
    sourceKind: record.source_kind,
    coverageState: record.coverage_state,
    activeGlbArtifactId: artifactId,
    status: "validated",
    createdAt: CREATED_AT,
    parts: record.parts,
    mappings: [{
      schema_version: "1.0",
      id: `mapping-${id}`,
      component_id: `component-${id}`,
      entity_kind: "component",
      geometry_part_id: `part-${id}`,
      glb_node_name: `processor-node-${id}`,
      face: "front",
      evidence_ids: [`evidence-${id}`],
      selectable: true,
    }],
  };
  new GeometryRepository(harness.database.connection).save(aggregate);
  const card: EducationalCardProjection = new EducationalCardService(harness.database.connection).compileAndSave({
    analysisVersionId: id,
    schemaVersion: "1.0",
    cardId: `card-${id}`,
    componentId: `component-${id}`,
    componentName: "Processor",
    locale: "en",
    resolution: { activeAttributes: [attribute] },
    coverageIsPartial: true,
  });
  return {
    catalogEntryId: "catalog-1",
    analysisVersionId: id,
    expectedActiveAnalysisVersionId: predecessorId,
    geometryRecord: record,
    glbValidation: validation(id, artifactId, activated.artifact.sha256),
    mappingManifestId: `mapping-manifest-${id}`,
    educationalCards: [card],
    locale: "en",
    publishedAt: PUBLISHED_AT,
  };
}

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

describe("CatalogPublisher", () => {
  it("publishes the verified artifact, projection, mappings, cards, and reusable identifiers atomically", async () => {
    const harness = createHarness();
    const request = await prepareVersion(harness, "analysis-v1", null);

    const result = await harness.publisher.publish(request);

    expect(result).toMatchObject({
      catalogEntryId: "catalog-1",
      analysisVersionId: "analysis-v1",
      predecessorAnalysisVersionId: null,
      viewerProjection: {
        geometry_record_id: "geometry-analysis-v1",
        glb_artifact: { id: "artifact-analysis-v1" },
        mappings: [{ id: "mapping-analysis-v1" }],
        cards: [{ card: { id: "card-analysis-v1" } }],
      },
    });
    expect(harness.catalogs.getEntry("catalog-1")?.active_analysis_version_id).toBe("analysis-v1");
    expect(harness.catalogs.getVersion("analysis-v1")?.status).toBe("published");
  });

  it("rejects invalid projections and invalid artifact bytes before activation", async () => {
    const projectionHarness = createHarness();
    const invalidProjection = await prepareVersion(projectionHarness, "analysis-projection", null);
    await expect(projectionHarness.publisher.publish({
      ...invalidProjection,
      mappingManifestId: "different-manifest",
    })).rejects.toMatchObject({ name: "ViewerProjectionError", code: "glb_not_validated" } satisfies Partial<ViewerProjectionError>);
    expect(projectionHarness.catalogs.getEntry("catalog-1")?.active_analysis_version_id).toBeNull();
    expect(new GeometryRepository(projectionHarness.database.connection)
      .getById("geometry-analysis-projection")?.status).toBe("validated");

    const artifactHarness = createHarness();
    const invalidArtifact = await prepareVersion(artifactHarness, "analysis-artifact", null);
    artifactHarness.store.invalid = true;
    await expect(artifactHarness.publisher.publish(invalidArtifact)).rejects.toMatchObject({
      name: "ArtifactLifecycleError",
      code: "artifact_integrity_failed",
    });
    expect(artifactHarness.catalogs.getEntry("catalog-1")?.active_analysis_version_id).toBeNull();
    expect(new GeometryRepository(artifactHarness.database.connection)
      .getById("geometry-analysis-artifact")?.status).toBe("excluded");
  });

  it("rolls back a failed successor publication and preserves its predecessor and reason", async () => {
    const harness = createHarness();
    await harness.publisher.publish(await prepareVersion(harness, "analysis-v1", null));
    const predecessorBefore = harness.catalogs.getVersion("analysis-v1");
    const successor = await prepareVersion(harness, "analysis-v2", "analysis-v1", "Updated official geometry");

    await expect(harness.publisher.publish({
      ...successor,
      educationalCards: [],
    })).rejects.toMatchObject({ name: "CatalogPublicationError", code: "incomplete_cards" });

    expect(harness.catalogs.getEntry("catalog-1")?.active_analysis_version_id).toBe("analysis-v1");
    expect(harness.catalogs.getVersion("analysis-v1")).toEqual(predecessorBefore);
    expect(harness.catalogs.getVersion("analysis-v2")).toMatchObject({
      status: "draft",
      predecessorId: "analysis-v1",
      supersedeReason: "Updated official geometry",
    });
    expect(new GeometryRepository(harness.database.connection)
      .getById("geometry-analysis-v2")?.status).toBe("validated");
  });

  it("rejects a concurrent stale active pointer without half-publishing the loser", async () => {
    const harness = createHarness();
    await harness.publisher.publish(await prepareVersion(harness, "analysis-v1", null));
    const winner = await prepareVersion(harness, "analysis-v2", "analysis-v1", "Winner");
    const stale = await prepareVersion(harness, "analysis-v3", "analysis-v1", "Stale concurrent result");

    await harness.publisher.publish(winner);
    await expect(harness.publisher.publish(stale)).rejects.toMatchObject({
      name: "CatalogRepositoryError",
      code: "stale_active_pointer",
    } satisfies Partial<CatalogRepositoryError>);

    expect(harness.catalogs.getEntry("catalog-1")?.active_analysis_version_id).toBe("analysis-v2");
    expect(harness.catalogs.getVersion("analysis-v3")).toMatchObject({
      status: "draft",
      predecessorId: "analysis-v1",
      supersedeReason: "Stale concurrent result",
    });
    expect(new GeometryRepository(harness.database.connection)
      .getById("geometry-analysis-v3")?.status).toBe("validated");
  });
});
