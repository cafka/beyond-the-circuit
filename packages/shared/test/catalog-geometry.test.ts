import { describe, expect, it } from "vitest";
import {
  ComponentMeshMappingSchema,
  CoverageSummarySchema,
  EducationalCardProjectionSchema,
  GEOMETRY_SCHEMA_VERSION,
  GeometryPartSchema,
  GeometryRecordSchema,
  KeyComponentManifestSchema,
  ViewerProjectionSchema,
} from "../src";

const checksum = "a".repeat(64);
const scope = {
  manufacturer: "Example Boards",
  family: null,
  commercial_model: "Example Board",
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

const coverage = {
  schema_version: GEOMETRY_SCHEMA_VERSION,
  faces: {
    front: {
      face: "front",
      state: "partial",
      supported_region_ids: ["front-supported"],
      unknown_region_ids: ["front-unknown"],
      evidence_ids: ["evidence-front"],
    },
    rear: {
      face: "rear",
      state: "complete",
      supported_region_ids: ["rear-supported"],
      unknown_region_ids: [],
      evidence_ids: ["evidence-rear"],
    },
  },
  components: {
    manifest_id: "manifest-1",
    manifest_component_count: 2,
    supported_component_ids: ["component-1"],
    omitted_component_ids: ["component-2"],
    unknown_component_ids: [],
  },
};

const flatPart = {
  schema_version: GEOMETRY_SCHEMA_VERSION,
  id: "part-component-1",
  entity_id: "component-1",
  entity_kind: "component",
  face: "front",
  representation: "flat",
  node_name: "component-1-flat",
  dimensions_mm: { x: 10, y: 8, z: null },
  transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 0, 1],
  evidence_ids: ["evidence-component-1"],
  unknown_fields: ["dimensions_mm.z"],
};

const rearPart = {
  schema_version: GEOMETRY_SCHEMA_VERSION,
  id: "part-board-rear",
  entity_id: "board-1",
  entity_kind: "board",
  face: "rear",
  representation: "outline",
  node_name: "board-rear-outline",
  dimensions_mm: { x: 85, y: 56, z: null },
  transform: null,
  evidence_ids: ["evidence-rear"],
  unknown_fields: ["dimensions_mm.z"],
};

const accessoryPart = {
  schema_version: GEOMETRY_SCHEMA_VERSION,
  id: "part-accessory-1",
  entity_id: "accessory-1",
  entity_kind: "accessory",
  face: null,
  representation: "outline",
  node_name: "accessory-outline",
  dimensions_mm: { x: null, y: null, z: null },
  transform: null,
  evidence_ids: ["evidence-accessory"],
  unknown_fields: ["dimensions_mm.x", "dimensions_mm.y", "dimensions_mm.z"],
};

const geometryRecord = {
  schema_version: GEOMETRY_SCHEMA_VERSION,
  id: "geometry-1",
  analysis_version_id: "analysis-1",
  version: 1,
  cad_status: "conversion_failed",
  source_kind: "evidence_fallback",
  coverage_state: "partial",
  active_glb_artifact: {
    id: "artifact-glb-1",
    checksum,
    media_type: "model/gltf-binary",
  },
  faces: {
    front: {
      face: "front",
      coverage_state: "partial",
      root_node_name: "front-root",
      part_ids: ["part-component-1"],
      evidence_ids: ["evidence-front"],
      unsupported_region_ids: ["front-unknown"],
    },
    rear: {
      face: "rear",
      coverage_state: "complete",
      root_node_name: "rear-root",
      part_ids: ["part-board-rear"],
      evidence_ids: ["evidence-rear"],
      unsupported_region_ids: [],
    },
  },
  accessories: [
    {
      schema_version: GEOMETRY_SCHEMA_VERSION,
      entity_id: "accessory-1",
      entity_kind: "accessory",
      label: "Cooling accessory",
      root_node_name: "accessory-root",
      part_ids: ["part-accessory-1"],
      evidence_ids: ["evidence-accessory"],
    },
  ],
  parts: [flatPart, rearPart, accessoryPart],
  coverage,
  exclusions: [
    {
      entity_id: "component-2",
      geometry_part_id: null,
      reason: "unknown",
      evidence_ids: [],
      detail: "No supported position is available.",
    },
  ],
};

const mapping = {
  schema_version: GEOMETRY_SCHEMA_VERSION,
  id: "mapping-component-1-front",
  component_id: "component-1",
  entity_kind: "component",
  geometry_part_id: "part-component-1",
  glb_node_name: "component-1-flat",
  face: "front",
  evidence_ids: ["evidence-component-1"],
  selectable: true,
};

const cardProjection = {
  schema_version: GEOMETRY_SCHEMA_VERSION,
  card: {
    schema_version: GEOMETRY_SCHEMA_VERSION,
    id: "card-component-1-es",
    component_id: "component-1",
    locale: "es",
    title: "Componente principal",
    summary: "Descripción educativa localizada.",
    claim_ids: ["claim-1"],
    unknown_attribute_ids: ["attribute-height"],
    contradiction_ids: [],
    source_ids: ["source-1"],
  },
  sections: {
    officially_verified: [
      {
        id: "claim-1",
        attribute_id: "attribute-function",
        evidence_state: "officially_verified",
        text: "La documentación oficial describe su función.",
        applicability: scope,
        evidence_ids: ["evidence-function"],
        source_ids: ["source-1"],
      },
    ],
    nonofficially_supported: [],
    inferred: [],
    contradictions: [],
    unknowns: [
      {
        attribute_id: "attribute-height",
        label: "Altura",
        description: "La altura no está documentada.",
      },
    ],
  },
  source_links: [
    {
      source_id: "source-1",
      label: "Official component documentation",
      locator: "https://example.com/boards/component",
      applicability: scope,
    },
  ],
};

const viewerProjection = {
  schema_version: GEOMETRY_SCHEMA_VERSION,
  catalog_entry_id: "catalog-1",
  analysis_version_id: "analysis-1",
  geometry_record_id: "geometry-1",
  locale: "es",
  glb_artifact: {
    id: "artifact-glb-1",
    checksum,
    media_type: "model/gltf-binary",
  },
  available_faces: ["front", "rear"],
  face_roots: { front: "front-root", rear: "rear-root" },
  accessory_roots: [
    {
      accessory_entity_id: "accessory-1",
      entity_kind: "accessory",
      root_node_name: "accessory-root",
      evidence_ids: ["evidence-accessory"],
    },
  ],
  mappings: [mapping],
  components: [
    {
      component_id: "component-1",
      entity_kind: "component",
      label: "Main component",
      accessible_label: "Main component, front face",
      educational_card_id: "card-component-1-es",
      faces: {
        front: {
          available: true,
          mapping_id: "mapping-component-1-front",
          geometry_part_id: "part-component-1",
        },
        rear: { available: false, mapping_id: null, geometry_part_id: null },
      },
      evidence_ids: ["evidence-component-1"],
    },
  ],
  cards: [cardProjection],
  coverage,
};

describe("catalog geometry schemas", () => {
  it("accepts independent front/rear faces, evidence-backed partial geometry, and separate accessories", () => {
    expect(GeometryRecordSchema.safeParse(geometryRecord).success).toBe(true);
  });

  it("allows unknown height only without fabricated flat volume", () => {
    expect(GeometryPartSchema.safeParse(flatPart).success).toBe(true);
    expect(
      GeometryPartSchema.safeParse({
        ...flatPart,
        dimensions_mm: { ...flatPart.dimensions_mm, z: 2 },
      }).success,
    ).toBe(false);
    expect(
      GeometryPartSchema.safeParse({
        ...flatPart,
        representation: "unavailable",
      }).success,
    ).toBe(false);
  });

  it("rejects unknown contract fields and rendered detail without evidence", () => {
    expect(GeometryPartSchema.safeParse({ ...flatPart, decorative: true }).success).toBe(false);
    expect(GeometryPartSchema.safeParse({ ...flatPart, evidence_ids: [] }).success).toBe(false);
  });

  it("requires partial and manifest coverage to identify every unsupported item exactly once", () => {
    expect(CoverageSummarySchema.safeParse(coverage).success).toBe(true);
    expect(
      CoverageSummarySchema.safeParse({
        ...coverage,
        faces: {
          ...coverage.faces,
          front: { ...coverage.faces.front, unknown_region_ids: [] },
        },
      }).success,
    ).toBe(false);
    expect(
      CoverageSummarySchema.safeParse({
        ...coverage,
        components: {
          ...coverage.components,
          unknown_component_ids: ["component-1"],
        },
      }).success,
    ).toBe(false);
  });
});

describe("component mappings and educational card schemas", () => {
  it("accepts a selectable component mapping with face and evidence", () => {
    expect(ComponentMeshMappingSchema.safeParse(mapping).success).toBe(true);
  });

  it("prevents accessories or evidence-free mappings from substituting for onboard components", () => {
    expect(ComponentMeshMappingSchema.safeParse({ ...mapping, entity_kind: "accessory" }).success).toBe(false);
    expect(ComponentMeshMappingSchema.safeParse({ ...mapping, evidence_ids: [] }).success).toBe(false);
  });

  it("partitions localized claims and links every technical claim to a scoped source", () => {
    expect(EducationalCardProjectionSchema.safeParse(cardProjection).success).toBe(true);
    expect(
      EducationalCardProjectionSchema.safeParse({
        ...cardProjection,
        source_links: [],
      }).success,
    ).toBe(false);
    expect(
      EducationalCardProjectionSchema.safeParse({
        ...cardProjection,
        card: { ...cardProjection.card, claim_ids: [] },
      }).success,
    ).toBe(false);
  });

  it("requires a non-empty, versioned, officially evidenced component manifest", () => {
    const manifest = {
      schema_version: GEOMETRY_SCHEMA_VERSION,
      id: "manifest-1",
      version: 1,
      entries: [
        {
          component_id: "component-1",
          stable_key: "main-component",
          official_name: "Main Component AB-123",
          required_face: "front",
          required_evidence_state: "officially_verified",
          required_source_scope: scope,
        },
      ],
    };
    expect(KeyComponentManifestSchema.safeParse(manifest).success).toBe(true);
    expect(KeyComponentManifestSchema.safeParse({ ...manifest, entries: [] }).success).toBe(false);
  });
});

describe("viewer projection schema", () => {
  it("accepts active GLB metadata, independent face roots, mappings, cards, and explicit coverage", () => {
    expect(ViewerProjectionSchema.safeParse(viewerProjection).success).toBe(true);
  });

  it("keeps accessory roots separate and requires one root for every available face", () => {
    expect(
      ViewerProjectionSchema.safeParse({
        ...viewerProjection,
        accessory_roots: [
          {
            ...viewerProjection.accessory_roots[0],
            root_node_name: "front-root",
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      ViewerProjectionSchema.safeParse({
        ...viewerProjection,
        face_roots: { front: "front-root" },
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate selectable GLB nodes and cards in a different locale", () => {
    expect(
      ViewerProjectionSchema.safeParse({
        ...viewerProjection,
        mappings: [
          mapping,
          { ...mapping, id: "mapping-2", component_id: "component-1" },
        ],
      }).success,
    ).toBe(false);
    expect(
      ViewerProjectionSchema.safeParse({
        ...viewerProjection,
        cards: [
          {
            ...cardProjection,
            card: { ...cardProjection.card, locale: "en" },
          },
        ],
      }).success,
    ).toBe(false);
  });
});
