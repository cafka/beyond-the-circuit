import type { GeometryRecord, KeyComponentManifest } from "@btc/shared";
import { describe, expect, it } from "vitest";
import {
  ComponentMappingError,
  ComponentMeshMappingService,
  geometryMappingManifestId,
  type GlbValidationResult,
} from "../src/catalog/application";
import {
  PARTIAL_GEOMETRY_RULE_VERSION,
  type PartialGeometryManifest,
} from "../src/catalog/domain";
import {
  GeometryRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import type { SqliteExecutorPort } from "../src/catalog/ports";

const CREATED_AT = "2026-06-01T00:00:00.000Z";
const SHA256 = "a".repeat(64);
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

function seed(executor: SqliteExecutorPort): void {
  executor.prepare(
    `INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at)
     VALUES ('analysis-1', '1.0', 'rules-1', 'draft', ?)`,
  ).run([CREATED_AT]);
  executor.prepare(
    `INSERT INTO identification_inputs(
       id, analysis_version_id, schema_version, identification_schema_version,
       payload_json, payload_sha256, captured_at
     ) VALUES ('snapshot-1', 'analysis-1', '1.0', '1.0', '{}', ?, ?)`,
  ).run(["b".repeat(64), CREATED_AT]);
  const insertEntity = executor.prepare(
    "INSERT INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label) VALUES (?, 'analysis-1', ?, ?, ?, ?)",
  );
  insertEntity.run(["board-1", "board", null, "board", "Reference board"]);
  insertEntity.run(["component-1", "component", "board-1", "processor", "Processor"]);
  insertEntity.run(["accessory-1", "accessory", "board-1", "cooler", "Cooler"]);
  executor.prepare(
    `INSERT INTO sources(
       id, analysis_version_id, publisher, official, locator, resource_kind,
       applicability_json, created_at
     ) VALUES ('source-1', 'analysis-1', 'Manufacturer', 1,
       'https://example.test/reference', 'mechanical', ?, ?)`,
  ).run([EMPTY_SCOPE_JSON, CREATED_AT]);

  const insertAttribute = executor.prepare(
    `INSERT INTO technical_attributes(
       id, analysis_version_id, entity_id, path, value_json, value_type, unit,
       state, quality, applicability_json, derivation_json
     ) VALUES (?, 'analysis-1', 'component-1', ?, ?, ?, ?, 'officially_verified',
       'direct_exact', ?, NULL)`,
  );
  insertAttribute.run(["attribute-name", "component.name", JSON.stringify("Processor"), "string", null, EMPTY_SCOPE_JSON]);
  insertAttribute.run(["attribute-x", "position.x", JSON.stringify(12), "number", "mm", EMPTY_SCOPE_JSON]);
  insertAttribute.run(["attribute-y", "position.y", JSON.stringify(8), "number", "mm", EMPTY_SCOPE_JSON]);

  const insertEvidence = executor.prepare(
    `INSERT INTO evidence_records(
       id, attribute_id, origin, source_id, polarity, source_pointer,
       applicability_json, observed_value_json
     ) VALUES (?, ?, 'source', 'source-1', 'supports', ?, ?, ?)`,
  );
  insertEvidence.run(["evidence-name", "attribute-name", "components.processor", EMPTY_SCOPE_JSON, JSON.stringify("Processor")]);
  insertEvidence.run(["evidence-x", "attribute-x", "cad.x", EMPTY_SCOPE_JSON, JSON.stringify(12)]);
  insertEvidence.run(["evidence-y", "attribute-y", "cad.y", EMPTY_SCOPE_JSON, JSON.stringify(8)]);
  executor.prepare(
    `INSERT INTO artifacts(id, sha256, byte_size, media_type, store_key, state, created_at)
     VALUES ('glb-1', ?, 128, 'model/gltf-binary', 'sha256/aa', 'active', ?)`,
  ).run([SHA256, CREATED_AT]);
}

function keyManifest(): KeyComponentManifest {
  return {
    schema_version: "1.0",
    id: "key-components",
    version: 1,
    entries: [{
      component_id: "component-1",
      stable_key: "processor",
      official_name: "Processor",
      required_face: "front",
      required_evidence_state: "officially_verified",
      required_source_scope: EMPTY_SCOPE,
    }],
  };
}

function geometryRecord(): GeometryRecord {
  return {
    schema_version: "1.0",
    id: "geometry-1",
    analysis_version_id: "analysis-1",
    version: 1,
    cad_status: "retrieved",
    source_kind: "evidence_fallback",
    coverage_state: "partial",
    active_glb_artifact: null,
    faces: {
      front: {
        face: "front",
        coverage_state: "complete",
        root_node_name: "front-root",
        part_ids: ["part-1"],
        evidence_ids: ["evidence-x", "evidence-y"],
        unsupported_region_ids: [],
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
    parts: [{
      schema_version: "1.0",
      id: "part-1",
      entity_id: "component-1",
      entity_kind: "component",
      face: "front",
      representation: "flat",
      node_name: "processor-node",
      dimensions_mm: { x: 10, y: 10, z: 0 },
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 12, 8, 0, 1],
      evidence_ids: ["evidence-x", "evidence-y"],
      unknown_fields: ["dimensions_mm.z"],
    }],
    coverage: {
      schema_version: "1.0",
      faces: {
        front: {
          face: "front",
          state: "complete",
          supported_region_ids: ["component-1"],
          unknown_region_ids: [],
          evidence_ids: ["evidence-x", "evidence-y"],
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
        manifest_id: "key-components",
        manifest_component_count: 1,
        supported_component_ids: ["component-1"],
        omitted_component_ids: [],
        unknown_component_ids: [],
      },
    },
    exclusions: [],
  };
}

function geometryManifest(): PartialGeometryManifest {
  return {
    schema_version: "1.0",
    geometry_record_id: "geometry-1",
    rule_version: PARTIAL_GEOMETRY_RULE_VERSION,
    face_roots: { front: "front-root", rear: null },
    accessory_roots: [],
    entries: [{
      geometry_part_id: "part-1",
      entity_id: "component-1",
      entity_kind: "component",
      face: "front",
      representation: "flat",
      node_name: "processor-node",
      root_node_name: "front-root",
      evidence_ids: ["evidence-x", "evidence-y"],
      selectable: true,
    }],
  };
}

function successfulValidation(manifest: PartialGeometryManifest): GlbValidationResult {
  const mappingManifestId = geometryMappingManifestId(manifest);
  return {
    ok: true,
    activeArtifact: { id: "glb-1", checksum: SHA256, media_type: "model/gltf-binary" },
    metadata: {
      validatorId: "validator",
      validatorVersion: "1.0",
      validationId: "validation-1",
      validatedAt: CREATED_AT,
      artifactId: "glb-1",
      artifactSha256: SHA256,
      byteSize: 128,
      roots: {
        faces: { front: "front-root" },
        accessories: [],
      },
      mappings: [{ componentId: "component-1", nodeName: "processor-node", face: "front" }],
      counts: {
        nodes: 2,
        meshes: 1,
        materials: 0,
        buffers: 1,
        bufferViews: 1,
        accessors: 1,
        primitives: 1,
        triangles: 2,
        textures: 0,
        images: 0,
      },
      extensionsUsed: [],
      measuredDimensionsMm: { x: 10, y: 10, z: 0 },
      mappingCount: manifest.entries.filter((entry) => entry.selectable).length,
      diagnosticsTruncated: false,
    },
    provenance: {
      conversionProvenanceId: "conversion-1",
      mappingManifestId,
      evidenceIds: ["evidence-x", "evidence-y"],
      validatorId: "validator",
      validatorVersion: "1.0",
      validationId: "validation-1",
      artifactId: "glb-1",
      artifactSha256: SHA256,
      result: "validated",
    },
    diagnostics: [],
  };
}

function context() {
  const temporary = createTemporaryCatalogDatabase({ prefix: "btc-component-mapping" });
  runCatalogMigrations(temporary.connection);
  seed(temporary.connection);
  const manifest = geometryManifest();
  return {
    temporary,
    service: new ComponentMeshMappingService(temporary.connection),
    request: {
      keyComponentManifest: keyManifest(),
      boardEntityId: "board-1",
      geometryRecord: geometryRecord(),
      geometryManifest: manifest,
      glbValidation: successfulValidation(manifest),
      createdAt: CREATED_AT,
    },
  };
}

function expectCode(action: () => unknown, code: ComponentMappingError["code"]): void {
  expect(action).toThrowError(expect.objectContaining({
    name: "ComponentMappingError",
    code,
  }) as ComponentMappingError);
}

describe("ComponentMeshMappingService", () => {
  it("persists one ViewerProjection-ready mapping from a validated partial-geometry manifest", () => {
    const { temporary, service, request } = context();
    try {
      const result = service.persist(request);
      expect(result.status).toBe("validated");
      expect(result.mappings).toEqual([expect.objectContaining({
        component_id: "component-1",
        geometry_part_id: "part-1",
        glb_node_name: "processor-node",
        face: "front",
        selectable: true,
        evidence_ids: ["evidence-name", "evidence-x", "evidence-y"],
      })]);
      expect(new GeometryRepository(temporary.connection).getById("geometry-1")?.mappings)
        .toEqual(result.mappings);
    } finally {
      temporary.close();
    }
  });

  it("rejects an empty key-component manifest before persistence", () => {
    const { temporary, service, request } = context();
    try {
      expectCode(() => service.persist({
        ...request,
        keyComponentManifest: { ...request.keyComponentManifest, entries: [] },
      }), "invalid_manifest");
    } finally {
      temporary.close();
    }
  });

  it("rejects duplicate nodes and cross-face or accessory substitutions", () => {
    for (const [mutate, code] of [
      [
        (manifest: PartialGeometryManifest): PartialGeometryManifest => ({
          ...manifest,
          entries: [...manifest.entries, { ...manifest.entries[0]!, geometry_part_id: "part-duplicate" }],
        }),
        "duplicate_node",
      ],
      [
        (manifest: PartialGeometryManifest): PartialGeometryManifest => ({
          ...manifest,
          entries: [{ ...manifest.entries[0]!, face: "rear" }],
        }),
        "cross_face_mapping",
      ],
      [
        (manifest: PartialGeometryManifest): PartialGeometryManifest => ({
          ...manifest,
          entries: [{ ...manifest.entries[0]!, entity_id: "accessory-1", entity_kind: "accessory", face: null }],
        }),
        "accessory_substitution",
      ],
    ] as const) {
      const { temporary, service, request } = context();
      try {
        const changed = mutate(request.geometryManifest);
        expectCode(() => service.persist({
          ...request,
          geometryManifest: changed,
          glbValidation: successfulValidation(changed),
        }), code);
      } finally {
        temporary.close();
      }
    }
  });

  it("rejects inactive GLB artifacts and unknown position evidence", () => {
    for (const [mutation, code] of [
      [
        (executor: SqliteExecutorPort): void => {
          executor.prepare("UPDATE artifacts SET state = 'pending' WHERE id = 'glb-1'").run();
        },
        "inactive_geometry",
      ],
      [
        (executor: SqliteExecutorPort): void => {
          executor.prepare(
            "UPDATE technical_attributes SET state = 'unknown', value_json = NULL WHERE id = 'attribute-x'",
          ).run();
        },
        "position_evidence_invalid",
      ],
    ] as const) {
      const { temporary, service, request } = context();
      try {
        mutation(temporary.connection);
        expectCode(() => service.persist(request), code);
      } finally {
        temporary.close();
      }
    }
  });
});
