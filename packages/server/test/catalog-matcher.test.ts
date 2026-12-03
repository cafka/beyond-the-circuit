import { describe, expect, it } from "vitest";
import type { ApplicabilityScope, IdentityDimension, ViewerProjection } from "@btc/shared";
import {
  CatalogMatcher,
  type PlannerIdentityScope,
  type VerifiedIdentityDimension,
} from "../src/catalog/application";
import { InMemoryArtifactStore } from "../src/catalog/infrastructure/artifacts";
import {
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import type { SqliteExecutorPort } from "../src/catalog/ports";

const NOW = "2026-12-12T12:00:00.000Z";
const SCOPE: ApplicabilityScope = {
  manufacturer: "Example Devices",
  family: "Orbit",
  commercial_model: "Orbit Board 2",
  physical_variant: "standard",
  sku: "ORB-2-STD",
  pcb_revision: "A1",
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};
const PATHS = {
  manufacturer: "identity.manufacturer",
  family: "identity.family",
  commercial_model: "identity.commercial_model",
  physical_variant: "identity.physical_variant",
  sku: "identity.sku",
  pcb_revision: "identity.pcb_revision",
  software_identifier: "identity.software_identifier",
} as const;

async function bytes(value: string): Promise<AsyncIterable<Uint8Array>> {
  return (async function* (): AsyncGenerator<Uint8Array> {
    yield new TextEncoder().encode(value);
  })();
}

function seedAnalysis(
  executor: SqliteExecutorPort,
  id: string,
  catalogEntryId: string | null,
  status: "processing" | "published",
): void {
  executor.prepare(
    `INSERT INTO analysis_versions(
       id, catalog_entry_id, schema_version, rules_version, status, created_at, published_at
     ) VALUES (?, ?, '1.0', 'analysis-ingestion/1.0', ?, ?, ?)`,
  ).run([id, catalogEntryId, status, NOW, status === "published" ? NOW : null]);
  executor.prepare(
    `INSERT INTO identification_inputs(
       id, analysis_version_id, schema_version, identification_schema_version,
       payload_json, payload_sha256, captured_at
     ) VALUES (?, ?, '1.0', '1.0', '{}', ?, ?)`,
  ).run([`snapshot-${id}`, id, "f".repeat(64), NOW]);
  executor.prepare(
    `INSERT INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label)
     VALUES (?, ?, 'board', NULL, 'board', 'Orbit Board 2')`,
  ).run([`board-${id}`, id]);
}

function requestedIdentity(scope: ApplicabilityScope = SCOPE): PlannerIdentityScope {
  const dimensions = (Object.keys(PATHS) as IdentityDimension[]).map((dimension): VerifiedIdentityDimension => {
    const value = scope[dimension];
    return {
      dimension,
      path: PATHS[dimension],
      value,
      comparison_value: value?.toLowerCase() ?? null,
      state: value === null ? "unknown" : "officially_verified",
      quality: value === null ? "unassessed" : "direct_exact",
      applicability: scope,
      supports: value === null ? [] : [{
        origin: "official_source",
        assertion_id: `requested-${dimension}`,
        source_id: "requested-source",
        source_spelling: value,
        comparison_value: value.toLowerCase(),
        official: true,
        applicability: scope,
      }],
    };
  });
  return {
    schema_version: "1.0",
    rules_version: "identity-verification/1.0",
    analysis_version_id: "analysis-isolated",
    board_entity_id: "board-analysis-isolated",
    verification: "verified",
    applicability: scope,
    dimensions,
    verified_dimensions: dimensions.filter((item) => item.state === "officially_verified").map((item) => item.dimension),
    provisional_dimensions: [],
    unknown_dimensions: dimensions.filter((item) => item.state === "unknown").map((item) => item.dimension),
    contradictions: [],
    decisive_contradictions: [],
    accessories: [],
    excluded_accessory_assertion_ids: [],
    inapplicable_source_assertion_ids: [],
  };
}

function projection(glbChecksum: string): ViewerProjection {
  return {
    schema_version: "1.0",
    catalog_entry_id: "catalog-1",
    analysis_version_id: "analysis-catalog",
    geometry_record_id: "geometry-1",
    locale: "en",
    glb_artifact: {
      id: "artifact-glb",
      checksum: glbChecksum,
      media_type: "model/gltf-binary",
    },
    available_faces: ["front"],
    face_roots: { front: "front-root" },
    accessory_roots: [],
    mappings: [],
    components: [],
    cards: [],
    coverage: {
      schema_version: "1.0",
      faces: {
        front: { face: "front", state: "complete", supported_region_ids: [], unknown_region_ids: [], evidence_ids: [] },
        rear: { face: "rear", state: "unavailable", supported_region_ids: [], unknown_region_ids: [], evidence_ids: [] },
      },
      components: {
        manifest_id: null,
        manifest_component_count: null,
        supported_component_ids: [],
        omitted_component_ids: [],
        unknown_component_ids: [],
      },
    },
  };
}

async function fixture(): Promise<{
  readonly matcher: CatalogMatcher;
  readonly close: () => void;
  readonly glbChecksum: string;
}> {
  const temporary = createTemporaryCatalogDatabase({ prefix: "btc-catalog-matcher" });
  runCatalogMigrations(temporary.connection);
  const store = new InMemoryArtifactStore(1_024);
  const sourceArtifact = await store.put(await bytes("official source"), { maxBytes: 1_024 });
  const glbArtifact = await store.put(await bytes("validated glb"), { maxBytes: 1_024 });
  await store.markActive(sourceArtifact.storeKey);
  await store.markActive(glbArtifact.storeKey);

  temporary.connection.prepare(
    `INSERT INTO catalog_entries(id, schema_version, applicability_json, active_analysis_version_id, created_at)
     VALUES ('catalog-1', '1.0', ?, NULL, ?)`,
  ).run([JSON.stringify(SCOPE), NOW]);
  seedAnalysis(temporary.connection, "analysis-isolated", null, "processing");
  seedAnalysis(temporary.connection, "analysis-catalog", "catalog-1", "published");
  temporary.connection.prepare(
    "UPDATE catalog_entries SET active_analysis_version_id = 'analysis-catalog' WHERE id = 'catalog-1'",
  ).run();
  temporary.connection.prepare(
    `INSERT INTO sources(
       id, analysis_version_id, publisher, official, locator, resource_kind,
       applicability_json, created_at, accessed_at, retrieval_result
     ) VALUES ('source-official', 'analysis-catalog', 'Example Devices', 1,
       'https://example.test/orbit-2', 'product_page', ?, ?, ?, 'ok')`,
  ).run([JSON.stringify(SCOPE), NOW, NOW]);
  temporary.connection.prepare(
    `INSERT INTO artifacts(id, sha256, byte_size, media_type, store_key, state, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
  ).run(["artifact-source", sourceArtifact.sha256, sourceArtifact.byteSize, "application/pdf", sourceArtifact.storeKey, NOW]);
  temporary.connection.prepare(
    `INSERT INTO artifacts(id, sha256, byte_size, media_type, store_key, state, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
  ).run(["artifact-glb", glbArtifact.sha256, glbArtifact.byteSize, "model/gltf-binary", glbArtifact.storeKey, NOW]);
  temporary.connection.prepare(
    `INSERT INTO resource_attempts(
       id, source_id, operation_id, started_at, duration_ms, result, artifact_id
     ) VALUES ('attempt-source', 'source-official', 'operation-source', ?, 1, 'ok', 'artifact-source')`,
  ).run([NOW]);

  const insertAttribute = temporary.connection.prepare(
    `INSERT INTO technical_attributes(
       id, analysis_version_id, entity_id, path, value_json, value_type, unit,
       state, quality, applicability_json, derivation_json
     ) VALUES (?, 'analysis-catalog', 'board-analysis-catalog', ?, ?, 'string', NULL,
       'officially_verified', 'direct_exact', ?, NULL)`,
  );
  const insertEvidence = temporary.connection.prepare(
    `INSERT INTO evidence_records(
       id, attribute_id, origin, source_id, artifact_id, polarity, source_pointer,
       applicability_json, observed_value_json
     ) VALUES (?, ?, 'source', 'source-official', 'artifact-source', 'supports',
       'identity table', ?, ?)`,
  );
  for (const dimension of Object.keys(PATHS) as IdentityDimension[]) {
    const value = SCOPE[dimension];
    if (value === null) continue;
    const attributeId = `attribute-${dimension}`;
    insertAttribute.run([attributeId, PATHS[dimension], JSON.stringify(value), JSON.stringify(SCOPE)]);
    insertEvidence.run([
      `evidence-${dimension}`,
      attributeId,
      JSON.stringify(SCOPE),
      JSON.stringify(value),
    ]);
  }
  temporary.connection.prepare(
    `INSERT INTO geometry_records(
       id, analysis_version_id, version, cad_status, source_kind, coverage_state,
       active_glb_artifact_id, status, created_at
     ) VALUES ('geometry-1', 'analysis-catalog', 1, 'usable', 'official_cad',
       'partial', 'artifact-glb', 'active', ?)`,
  ).run([NOW]);

  return {
    matcher: new CatalogMatcher(temporary.connection, store, {
      now: () => NOW,
      nextId: () => "match-1",
    }),
    close: temporary.close,
    glbChecksum: glbArtifact.sha256,
  };
}

describe("CatalogMatcher", () => {
  it("reuses only the exact verified scope with current sources, bytes, and projection", async () => {
    const setup = await fixture();
    try {
      const result = await setup.matcher.match({
        requestedIdentity: requestedIdentity(),
        catalogEntryId: "catalog-1",
        viewerProjection: projection(setup.glbChecksum),
      });

      expect(result).toMatchObject({
        outcome: "reuse",
        decision: {
          result: "accepted",
          reason_codes: ["verified_identity_match"],
          reused_source_ids: ["source-official"],
          reused_artifact_ids: ["artifact-glb", "artifact-source"],
        },
      });
    } finally {
      setup.close();
    }
  });

  it("rejects an otherwise similar board when the requested PCB revision is unknown", async () => {
    const setup = await fixture();
    try {
      const unknownRevision = { ...SCOPE, pcb_revision: null };
      const result = await setup.matcher.match({
        requestedIdentity: requestedIdentity(unknownRevision),
        catalogEntryId: "catalog-1",
        viewerProjection: projection(setup.glbChecksum),
      });

      expect(result.outcome).toBe("miss");
      expect(result.decision.result).toBe("rejected");
      expect(result.decision.reason_codes).toEqual(expect.arrayContaining([
        "applicability_mismatch",
        "unknown_revision",
      ]));
      expect(result.decision.reused_source_ids).toEqual([]);
      expect(result.decision.reused_artifact_ids).toEqual([]);
    } finally {
      setup.close();
    }
  });
});
