import { describe, expect, it } from "vitest";
import {
  CATALOG_SCHEMA_VERSION,
  type TechnicalAttribute,
  type TechnicalAttributePath,
} from "@btc/shared";
import {
  PARTIAL_GEOMETRY_RULE_VERSION,
  PartialGeometryBuilder,
  type PartialGeometryBuildRequest,
} from "../src/catalog/domain";

const scope = {
  manufacturer: "Fixture Publisher",
  family: null,
  commercial_model: "Fixture Board",
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

function attribute(
  entityId: string,
  path: TechnicalAttributePath,
  value: number,
  evidenceId = `evidence:${entityId}:${path}`,
): TechnicalAttribute {
  return {
    schema_version: CATALOG_SCHEMA_VERSION,
    id: `attribute:${entityId}:${path}`,
    entity_id: entityId,
    path,
    value,
    value_type: "number",
    unit: "mm",
    state: "officially_verified",
    quality: "direct_exact",
    applicability: scope,
    evidence_ids: [evidenceId],
    derivation: null,
  };
}

function contradicted(
  entityId: string,
  path: TechnicalAttributePath,
): TechnicalAttribute {
  return {
    schema_version: CATALOG_SCHEMA_VERSION,
    id: `attribute:${entityId}:${path}:contradicted`,
    entity_id: entityId,
    path,
    value: null,
    value_type: "number",
    unit: "mm",
    state: "contradicted",
    quality: "limited",
    applicability: scope,
    evidence_ids: ["evidence:claim-a", "evidence:claim-b"],
    derivation: null,
  };
}

function request(
  overrides: Partial<PartialGeometryBuildRequest>,
): PartialGeometryBuildRequest {
  return {
    geometryRecordId: "geometry:fallback:1",
    analysisVersionId: "analysis:1",
    version: 1,
    cadStatus: "no_official_resource_found",
    entities: [],
    evidence: { activeAttributes: [], geometryEligibleAttributes: [] },
    ...overrides,
  };
}

const builder = new PartialGeometryBuilder();

describe("PartialGeometryBuilder", () => {
  it("builds one deterministic outline under each independent board-face root", () => {
    const attributes = [
      attribute("board", "dimensions.width", 85),
      attribute("board", "dimensions.length", 56),
    ];
    const input = request({
      entities: [
        { entityId: "board", entityKind: "board", face: "rear", regionId: "board-rear" },
        { entityId: "board", entityKind: "board", face: "front", regionId: "board-front" },
      ],
      evidence: { activeAttributes: attributes, geometryEligibleAttributes: attributes },
    });

    const first = builder.build(input);
    const second = builder.build(input);

    expect(first.geometryRecord.parts).toEqual([
      expect.objectContaining({ face: "front", representation: "outline", dimensions_mm: { x: 85, y: 56, z: null } }),
      expect.objectContaining({ face: "rear", representation: "outline", dimensions_mm: { x: 85, y: 56, z: null } }),
    ]);
    expect(first.manifest).toMatchObject({
      rule_version: PARTIAL_GEOMETRY_RULE_VERSION,
      face_roots: { front: "partial-root:front", rear: "partial-root:rear" },
      accessory_roots: [],
    });
    expect(first.manifest.entries).toHaveLength(2);
    expect(first.glbCandidate?.bytes.slice(0, 4)).toEqual(new Uint8Array([0x67, 0x6c, 0x54, 0x46]));
    expect(first.glbCandidate?.bytes).toEqual(second.glbCandidate?.bytes);
  });

  it("keeps an unknown component height volumeless", () => {
    const attributes = [
      attribute("component-a", "dimensions.width", 10),
      attribute("component-a", "dimensions.length", 8),
      attribute("component-a", "position.x", 15),
      attribute("component-a", "position.y", 20),
    ];
    const result = builder.build(request({
      entities: [{ entityId: "component-a", entityKind: "component", face: "front" }],
      evidence: { activeAttributes: attributes, geometryEligibleAttributes: attributes },
    }));

    expect(result.geometryRecord.parts[0]).toMatchObject({
      representation: "flat",
      dimensions_mm: { x: 10, y: 8, z: null },
      unknown_fields: ["dimensions_mm.z"],
    });
    expect(result.manifest.entries[0]?.selectable).toBe(true);
  });

  it("marks a contradicted region unavailable and emits no selectable node", () => {
    const conflict = contradicted("component-a", "dimensions.width");
    const supported = [
      attribute("component-a", "dimensions.length", 8),
      attribute("component-a", "position.x", 15),
      attribute("component-a", "position.y", 20),
    ];
    const result = builder.build(request({
      entities: [{ entityId: "component-a", entityKind: "component", face: "front", regionId: "component-region" }],
      evidence: {
        activeAttributes: [conflict, ...supported],
        geometryEligibleAttributes: supported,
      },
    }));

    expect(result.geometryRecord.exclusions).toEqual([
      expect.objectContaining({
        entity_id: "component-a",
        reason: "contradicted",
        evidence_ids: ["evidence:claim-a", "evidence:claim-b"],
      }),
    ]);
    expect(result.geometryRecord.coverage.faces.front.unknown_region_ids).toEqual(["component-region"]);
    expect(result.manifest.entries).toEqual([]);
    expect(result.glbCandidate).toBeNull();
  });

  it("places accessory geometry under a root separate from both board faces", () => {
    const attributes = [
      attribute("accessory-a", "dimensions.width", 30),
      attribute("accessory-a", "dimensions.length", 25),
    ];
    const result = builder.build(request({
      entities: [{
        entityId: "accessory-a",
        entityKind: "accessory",
        face: null,
        label: "Documented accessory",
      }],
      evidence: { activeAttributes: attributes, geometryEligibleAttributes: attributes },
    }));

    expect(result.manifest.face_roots).toEqual({ front: null, rear: null });
    expect(result.manifest.accessory_roots).toEqual([{
      accessory_entity_id: "accessory-a",
      root_node_name: "partial-root:accessory:accessory-a",
    }]);
    expect(result.manifest.entries[0]).toMatchObject({ face: null, selectable: false });
    expect(result.geometryRecord.accessories[0]?.root_node_name).toBe("partial-root:accessory:accessory-a");
  });

  it("returns explicit unavailable geometry when dimensions have no eligible evidence", () => {
    const result = builder.build(request({
      entities: [{ entityId: "board", entityKind: "board", face: "front", regionId: "whole-front" }],
    }));

    expect(result.geometryRecord).toMatchObject({
      source_kind: "none",
      coverage_state: "unavailable",
      active_glb_artifact: null,
      faces: {
        front: { coverage_state: "unavailable", root_node_name: null },
        rear: { coverage_state: "unavailable", root_node_name: null },
      },
    });
    expect(result.geometryRecord.parts[0]).toMatchObject({
      representation: "unavailable",
      node_name: null,
      dimensions_mm: { x: null, y: null, z: null },
    });
    expect(result.geometryRecord.coverage.faces.front.unknown_region_ids).toEqual(["whole-front"]);
    expect(result.glbCandidate).toBeNull();
  });
});
