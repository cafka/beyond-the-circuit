import type {
  EducationalCardProjection,
  GeometryPart,
  GeometryRecord,
  TechnicalAttribute,
} from "@btc/shared";
import { describe, expect, it } from "vitest";
import {
  EducationalCardService,
  ViewerProjectionError,
  ViewerProjectionService,
  type GlbValidationResult,
} from "../src/catalog/application";
import {
  GeometryRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type GeometryPersistenceAggregate,
} from "../src/catalog/infrastructure/sqlite";
import type { SqliteExecutorPort } from "../src/catalog/ports";

const CREATED_AT = "2026-12-10T12:00:00.000Z";
const SHA256 = "a".repeat(64);
const SCOPE = {
  manufacturer: "Example Devices",
  family: "Orbit",
  commercial_model: "Orbit Board",
  physical_variant: null,
  sku: null,
  pcb_revision: "A1",
  software_identifier: null,
  valid_from: null,
  valid_to: null,
} as const;
const SCOPE_JSON = JSON.stringify(SCOPE);

function attribute(
  id: string,
  entityId: string,
  path: TechnicalAttribute["path"],
  value: string | number,
  unit: string | null = null,
): TechnicalAttribute {
  return {
    schema_version: "1.0",
    id,
    entity_id: entityId,
    path,
    value,
    value_type: typeof value === "number" ? "number" : "string",
    unit,
    state: "officially_verified",
    quality: "direct_exact",
    applicability: SCOPE,
    evidence_ids: [`evidence-${id}`],
    derivation: null,
  };
}

const FUNCTION_ATTRIBUTE = attribute(
  "component-function",
  "component-1",
  "component.function",
  "Controls the documented interface",
);

function seed(executor: SqliteExecutorPort, artifactState: "active" | "pending"): void {
  executor.prepare(
    `INSERT INTO catalog_entries(id, schema_version, applicability_json, active_analysis_version_id, created_at)
     VALUES ('catalog-1', '1.0', ?, NULL, ?)`,
  ).run([SCOPE_JSON, CREATED_AT]);
  executor.prepare(
    `INSERT INTO analysis_versions(
       id, catalog_entry_id, schema_version, rules_version, status, created_at
     ) VALUES ('analysis-1', 'catalog-1', '1.0', 'rules-1', 'draft', ?)`,
  ).run([CREATED_AT]);
  executor.prepare(
    `INSERT INTO identification_inputs(
       id, analysis_version_id, schema_version, identification_schema_version,
       payload_json, payload_sha256, captured_at
     ) VALUES ('snapshot-1', 'analysis-1', '1.0', '1.0', '{}', ?, ?)`,
  ).run(["b".repeat(64), CREATED_AT]);
  const insertEntity = executor.prepare(
    `INSERT INTO entities(id, analysis_version_id, kind, parent_id, stable_key, label)
     VALUES (?, 'analysis-1', ?, ?, ?, ?)`,
  );
  insertEntity.run(["board-1", "board", null, "board", "Orbit Board"]);
  insertEntity.run(["component-1", "component", "board-1", "processor", "Processor"]);
  insertEntity.run(["component-2", "component", "board-1", "unknown-chip", "Unknown chip"]);
  insertEntity.run(["accessory-1", "accessory", "board-1", "cooler", "Cooler"]);
  executor.prepare(
    `INSERT INTO sources(
       id, analysis_version_id, publisher, official, locator, resource_kind,
       applicability_json, created_at, accessed_at, retrieval_result
     ) VALUES ('source-1', 'analysis-1', 'Example Devices', 1,
       'https://example.test/orbit', 'mechanical', ?, ?, ?, 'ok')`,
  ).run([SCOPE_JSON, CREATED_AT, CREATED_AT]);

  const attributes = [
    attribute("board-width", "board-1", "dimensions.width", 85, "mm"),
    attribute("component-x", "component-1", "position.x", 12, "mm"),
    attribute("component-y", "component-1", "position.y", 8, "mm"),
    FUNCTION_ATTRIBUTE,
    attribute("accessory-width", "accessory-1", "dimensions.width", 20, "mm"),
  ];
  const insertAttribute = executor.prepare(
    `INSERT INTO technical_attributes(
       id, analysis_version_id, entity_id, path, value_json, value_type, unit,
       state, quality, applicability_json, derivation_json
     ) VALUES (?, 'analysis-1', ?, ?, ?, ?, ?, 'officially_verified',
       'direct_exact', ?, NULL)`,
  );
  const insertEvidence = executor.prepare(
    `INSERT INTO evidence_records(
       id, attribute_id, origin, source_id, polarity, source_pointer,
       applicability_json, observed_value_json
     ) VALUES (?, ?, 'source', 'source-1', 'supports', 'section 1', ?, ?)`,
  );
  for (const item of attributes) {
    insertAttribute.run([
      item.id,
      item.entity_id,
      item.path,
      JSON.stringify(item.value),
      item.value_type,
      item.unit,
      SCOPE_JSON,
    ]);
    insertEvidence.run([
      `evidence-${item.id}`,
      item.id,
      SCOPE_JSON,
      JSON.stringify(item.value),
    ]);
  }
  executor.prepare(
    `INSERT INTO artifacts(id, sha256, byte_size, media_type, store_key, state, created_at)
     VALUES ('glb-route-key', ?, 256, 'model/gltf-binary',
       'C:\\private\\catalog\\artifact.glb', ?, ?)`,
  ).run([SHA256, artifactState, CREATED_AT]);
}

function part(
  id: string,
  entityId: string,
  entityKind: GeometryPart["entity_kind"],
  face: GeometryPart["face"],
  nodeName: string,
  evidenceId: string,
): GeometryPart {
  return {
    schema_version: "1.0",
    id,
    entity_id: entityId,
    entity_kind: entityKind,
    face,
    representation: entityKind === "component" || entityKind === "accessory" ? "flat" : "outline",
    node_name: nodeName,
    dimensions_mm: { x: 10, y: 10, z: 0 },
    transform: null,
    evidence_ids: [evidenceId],
    unknown_fields: ["dimensions_mm.z"],
  };
}

function geometryRecord(options: {
  complete?: boolean;
  partialComponents?: boolean;
} = {}): GeometryRecord {
  const complete = options.complete ?? false;
  const partialComponents = options.partialComponents ?? !complete;
  const parts = [
    part("part-board-front", "board-1", "board", "front", "front-board", "evidence-board-width"),
    part("part-component", "component-1", "component", "front", "processor-node", "evidence-component-x"),
    ...(complete
      ? [
          part("part-board-rear", "board-1", "board", "rear", "rear-board", "evidence-board-width"),
          part("part-accessory", "accessory-1", "accessory", null, "cooler-node", "evidence-accessory-width"),
        ]
      : []),
  ];
  const classified = partialComponents
    ? {
        manifest_component_count: 2,
        supported_component_ids: ["component-1"],
        omitted_component_ids: ["component-2"],
        unknown_component_ids: [] as string[],
      }
    : {
        manifest_component_count: 1,
        supported_component_ids: ["component-1"],
        omitted_component_ids: [] as string[],
        unknown_component_ids: [] as string[],
      };
  return {
    schema_version: "1.0",
    id: "geometry-1",
    analysis_version_id: "analysis-1",
    version: 1,
    cad_status: complete ? "usable" : "retrieved",
    source_kind: complete ? "official_cad" : "evidence_fallback",
    coverage_state: complete && !partialComponents ? "complete" : "partial",
    active_glb_artifact: {
      id: "glb-route-key",
      checksum: SHA256,
      media_type: "model/gltf-binary",
    },
    faces: {
      front: {
        face: "front",
        coverage_state: complete ? "complete" : "partial",
        root_node_name: "front-root",
        part_ids: ["part-board-front", "part-component"],
        evidence_ids: ["evidence-board-width", "evidence-component-x"],
        unsupported_region_ids: complete ? [] : ["front-unknown-region"],
      },
      rear: complete
        ? {
            face: "rear",
            coverage_state: "complete",
            root_node_name: "rear-root",
            part_ids: ["part-board-rear"],
            evidence_ids: ["evidence-board-width"],
            unsupported_region_ids: [],
          }
        : {
            face: "rear",
            coverage_state: "unavailable",
            root_node_name: null,
            part_ids: [],
            evidence_ids: [],
            unsupported_region_ids: [],
          },
    },
    accessories: complete
      ? [{
          schema_version: "1.0",
          entity_id: "accessory-1",
          entity_kind: "accessory",
          label: "Cooler",
          root_node_name: "accessory-root",
          part_ids: ["part-accessory"],
          evidence_ids: ["evidence-accessory-width"],
        }]
      : [],
    parts,
    coverage: {
      schema_version: "1.0",
      faces: {
        front: {
          face: "front",
          state: complete ? "complete" : "partial",
          supported_region_ids: ["front-board", "processor-node"],
          unknown_region_ids: complete ? [] : ["front-unknown-region"],
          evidence_ids: ["evidence-board-width", "evidence-component-x"],
        },
        rear: complete
          ? {
              face: "rear",
              state: "complete",
              supported_region_ids: ["rear-board"],
              unknown_region_ids: [],
              evidence_ids: ["evidence-board-width"],
            }
          : {
              face: "rear",
              state: "unavailable",
              supported_region_ids: [],
              unknown_region_ids: [],
              evidence_ids: [],
            },
      },
      components: {
        manifest_id: "key-components",
        ...classified,
      },
    },
    exclusions: partialComponents
      ? [{
          entity_id: "component-2",
          geometry_part_id: null,
          reason: "unknown",
          evidence_ids: [],
          detail: "No supported position is available.",
        }]
      : [],
  };
}

function aggregate(record: GeometryRecord): GeometryPersistenceAggregate {
  return {
    schemaVersion: record.schema_version,
    id: record.id,
    analysisVersionId: record.analysis_version_id,
    version: record.version,
    cadStatus: record.cad_status,
    sourceKind: record.source_kind,
    coverageState: record.coverage_state,
    activeGlbArtifactId: "glb-route-key",
    status: "validated",
    createdAt: CREATED_AT,
    parts: record.parts,
    mappings: [{
      schema_version: "1.0",
      id: "mapping-component-front",
      component_id: "component-1",
      entity_kind: "component",
      geometry_part_id: "part-component",
      glb_node_name: "processor-node",
      face: "front",
      evidence_ids: ["evidence-component-function", "evidence-component-x"],
      selectable: true,
    }],
  };
}

function validation(record: GeometryRecord): GlbValidationResult {
  return {
    ok: true,
    activeArtifact: { id: "glb-route-key", checksum: SHA256, media_type: "model/gltf-binary" },
    metadata: {
      validatorId: "builtin-glb-validator",
      validatorVersion: "1.0",
      validationId: "validation-1",
      validatedAt: CREATED_AT,
      artifactId: "glb-route-key",
      artifactSha256: SHA256,
      byteSize: 256,
      roots: {
        faces: Object.fromEntries(
          (["front", "rear"] as const)
            .filter((face) => record.faces[face].root_node_name !== null)
            .map((face) => [face, record.faces[face].root_node_name!]),
        ),
        accessories: record.accessories
          .filter((accessory) => accessory.root_node_name !== null)
          .map((accessory) => ({ entityId: accessory.entity_id, nodeName: accessory.root_node_name! })),
      },
      mappings: [{ componentId: "component-1", nodeName: "processor-node", face: "front" }],
      counts: {
        nodes: record.parts.length + 2,
        meshes: record.parts.length,
        materials: 0,
        buffers: 1,
        bufferViews: 1,
        accessors: 1,
        primitives: record.parts.length,
        triangles: record.parts.length * 2,
        textures: 0,
        images: 0,
      },
      extensionsUsed: [],
      measuredDimensionsMm: { x: 85, y: 56, z: 0 },
      mappingCount: 1,
      diagnosticsTruncated: false,
    },
    provenance: {
      conversionProvenanceId: "conversion-1",
      mappingManifestId: "mapping-manifest-1",
      evidenceIds: ["evidence-board-width", "evidence-component-x"],
      validatorId: "builtin-glb-validator",
      validatorVersion: "1.0",
      validationId: "validation-1",
      artifactId: "glb-route-key",
      artifactSha256: SHA256,
      result: "validated",
    },
    diagnostics: [],
  };
}

function harness(options: {
  active?: boolean;
  complete?: boolean;
  partialComponents?: boolean;
  locale?: "es" | "en";
} = {}) {
  const temporary = createTemporaryCatalogDatabase({ prefix: "btc-viewer-projection" });
  runCatalogMigrations(temporary.connection);
  const active = options.active ?? true;
  seed(temporary.connection, active ? "active" : "pending");
  const record = geometryRecord({
    complete: options.complete,
    partialComponents: options.partialComponents,
  });
  const geometry = new GeometryRepository(temporary.connection);
  geometry.save(aggregate(record));
  if (active) geometry.activate("analysis-1", record.id);
  const locale = options.locale ?? "en";
  const card: EducationalCardProjection = new EducationalCardService(temporary.connection).compileAndSave({
    analysisVersionId: "analysis-1",
    schemaVersion: "1.0",
    cardId: `card-component-1-${locale}`,
    componentId: "component-1",
    componentName: "Processor",
    locale,
    resolution: { activeAttributes: [FUNCTION_ATTRIBUTE] },
    coverageIsPartial: record.coverage_state !== "complete",
  });
  const service = new ViewerProjectionService(temporary.connection);
  const request = {
    catalogEntryId: "catalog-1",
    analysisVersionId: "analysis-1",
    geometryRecord: record,
    glbValidation: validation(record),
    mappingManifestId: "mapping-manifest-1",
    educationalCards: [card],
    locale,
  } as const;
  return { temporary, record, card, service, request };
}

function expectCode(action: () => unknown, code: ViewerProjectionError["code"]): void {
  expect(action).toThrowError(expect.objectContaining({
    name: "ViewerProjectionError",
    code,
  }) as ViewerProjectionError);
}

describe("ViewerProjectionService", () => {
  it("projects a complete structurally validated GLB without exposing its local store path", () => {
    const context = harness({ complete: true, partialComponents: false });
    try {
      const projection = context.service.build(context.request);
      expect(projection.glb_artifact).toEqual({
        id: "glb-route-key",
        checksum: SHA256,
        media_type: "model/gltf-binary",
      });
      expect(projection.available_faces).toEqual(["front", "rear"]);
      expect(JSON.stringify(projection)).not.toContain("C:\\private");
      expect(JSON.stringify(projection)).not.toContain("store_key");
    } finally {
      context.temporary.close();
    }
  });

  it("projects evidence-backed fallback geometry with explicit unavailable rear state", () => {
    const context = harness();
    try {
      const projection = context.service.build(context.request);
      expect(projection.available_faces).toEqual(["front"]);
      expect(projection.face_roots).toEqual({ front: "front-root" });
      expect(projection.coverage.faces.rear.state).toBe("unavailable");
      expect(projection.components.find((component) => component.component_id === "component-1")?.faces.rear)
        .toEqual({ available: false, mapping_id: null, geometry_part_id: null });
    } finally {
      context.temporary.close();
    }
  });

  it("rejects inactive geometry and never projects its pending artifact", () => {
    const context = harness({ active: false });
    try {
      expectCode(() => context.service.build(context.request), "geometry_not_active");
    } finally {
      context.temporary.close();
    }
  });

  it("preserves independent front, rear, and accessory roots from validator metadata", () => {
    const context = harness({ complete: true, partialComponents: false });
    try {
      const projection = context.service.build(context.request);
      expect(projection.face_roots).toEqual({ front: "front-root", rear: "rear-root" });
      expect(projection.accessory_roots).toEqual([{
        accessory_entity_id: "accessory-1",
        entity_kind: "accessory",
        root_node_name: "accessory-root",
        evidence_ids: ["evidence-accessory-width"],
      }]);
    } finally {
      context.temporary.close();
    }
  });

  it("joins validated mappings to localized cards and accessible component labels", () => {
    const context = harness({ locale: "es" });
    try {
      const projection = context.service.build(context.request);
      expect(projection.components.find((component) => component.component_id === "component-1"))
        .toMatchObject({
          accessible_label: "Processor. Geometría disponible en: frontal.",
          educational_card_id: "card-component-1-es",
          evidence_ids: ["evidence-component-function", "evidence-component-x"],
        });
      expect(projection.cards[0]).toMatchObject({
        card: { component_id: "component-1", locale: "es" },
        source_links: [{ source_id: "source-1", locator: "https://example.test/orbit" }],
      });
    } finally {
      context.temporary.close();
    }
  });

  it("orders partial coverage deterministically and exposes omitted component geometry as unavailable", () => {
    const context = harness({ partialComponents: true });
    try {
      const projection = context.service.build(context.request);
      expect(projection.coverage.components).toMatchObject({
        manifest_component_count: 2,
        supported_component_ids: ["component-1"],
        omitted_component_ids: ["component-2"],
        unknown_component_ids: [],
      });
      expect(projection.components.map((component) => component.component_id))
        .toEqual(["component-1", "component-2"]);
      expect(projection.components[1]).toMatchObject({
        accessible_label: "Unknown chip. Geometry unavailable.",
        educational_card_id: null,
        faces: {
          front: { available: false },
          rear: { available: false },
        },
      });
    } finally {
      context.temporary.close();
    }
  });
});
