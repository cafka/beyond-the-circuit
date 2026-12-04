import { describe, expect, it } from "vitest";
import {
  CATALOG_SCHEMA_VERSION,
  type CatalogEntryResponse,
  type CatalogEvidenceResponse,
  type CatalogViewerResponse,
} from "@btc/shared";
import {
  boardCatalogReducer,
  createInitialBoardCatalogState,
} from "../src/catalog/BoardCatalogView";

const applicability = {
  manufacturer: null,
  family: null,
  commercial_model: null,
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

const catalog = {
  schema_version: CATALOG_SCHEMA_VERSION,
  catalog_entry: {
    schema_version: CATALOG_SCHEMA_VERSION,
    id: "catalog-1",
    applicability,
    active_analysis_version_id: "version-1",
    created_at: "2026-01-01T00:00:00.000Z",
  },
  analysis_version: {
    id: "version-1",
    catalog_entry_id: "catalog-1",
    predecessor_id: null,
    schema_version: CATALOG_SCHEMA_VERSION,
    rules_version: "rules-1",
    status: "published",
    created_at: "2026-01-01T00:00:00.000Z",
    published_at: "2026-01-01T00:00:01.000Z",
    supersede_reason: null,
  },
  selection: "active",
  immutable_versions: [],
} satisfies CatalogEntryResponse;

function viewer(componentIds: string[] = ["component-1"]): CatalogViewerResponse {
  const unavailable = { available: false, mapping_id: null, geometry_part_id: null } as const;
  const faceCoverage = <F extends "front" | "rear">(face: F) => ({
    face,
    state: "unavailable" as const,
    supported_region_ids: [],
    unknown_region_ids: [],
    evidence_ids: [],
  });
  return {
    schema_version: CATALOG_SCHEMA_VERSION,
    catalog_entry_id: "catalog-1",
    analysis_version_id: "version-1",
    selected_face: "front",
    locale: "es",
    viewer: {
      schema_version: CATALOG_SCHEMA_VERSION,
      catalog_entry_id: "catalog-1",
      analysis_version_id: "version-1",
      geometry_record_id: "geometry-1",
      locale: "es",
      glb_artifact: null,
      available_faces: [],
      face_roots: {},
      accessory_roots: [],
      mappings: [],
      components: componentIds.map((componentId) => ({
        component_id: componentId,
        entity_kind: "component" as const,
        label: componentId,
        accessible_label: componentId,
        educational_card_id: null,
        faces: { front: unavailable, rear: unavailable },
        evidence_ids: [],
      })),
      cards: [],
      coverage: {
        schema_version: CATALOG_SCHEMA_VERSION,
        faces: { front: faceCoverage("front"), rear: faceCoverage("rear") },
        components: {
          manifest_id: null,
          manifest_component_count: null,
          supported_component_ids: [],
          omitted_component_ids: [],
          unknown_component_ids: componentIds,
        },
      },
    },
  };
}

const evidence: CatalogEvidenceResponse = {
  schema_version: CATALOG_SCHEMA_VERSION,
  catalog_entry_id: "catalog-1",
  analysis_version_id: "version-1",
  applicability,
  attributes: [],
  evidence_records: [],
  evidence_classes: {
    model_asserted: [],
    officially_verified: [],
    nonofficially_supported: [],
    inferred: [],
    unknown: [],
    contradicted: [],
  },
  contradictions: [],
  sources: [],
  provenance: [],
};

describe("board catalog reducer", () => {
  it("preserves version, component, panel, and locale across face changes and refresh", () => {
    let state = createInitialBoardCatalogState("catalog-1", "es");
    state = boardCatalogReducer(state, { type: "catalogLoaded", catalog });
    state = boardCatalogReducer(state, { type: "detailsLoaded", viewer: viewer(), evidence });
    state = boardCatalogReducer(state, { type: "selectComponent", componentId: "component-1" });
    state = boardCatalogReducer(state, { type: "selectLocale", locale: "en" });
    state = boardCatalogReducer(state, { type: "selectFace", face: "rear" });
    state = boardCatalogReducer(state, { type: "refresh" });

    expect(state.selectedVersionId).toBe("version-1");
    expect(state.selectedComponentId).toBe("component-1");
    expect(state.panel.kind).toBe("card");
    expect(state.face).toBe("rear");
    expect(state.locale).toBe("en");
    expect(state.geometryUnavailable).toBe(true);
    expect(state.partialCoverage).toBe(true);
    expect(state.refreshSequence).toBe(1);
  });

  it("clears only a component and card panel that do not exist in a refreshed version", () => {
    let state = createInitialBoardCatalogState("catalog-1");
    state = boardCatalogReducer(state, { type: "detailsLoaded", viewer: viewer(), evidence });
    state = boardCatalogReducer(state, { type: "selectComponent", componentId: "component-1" });
    state = boardCatalogReducer(state, { type: "detailsLoaded", viewer: viewer([]), evidence });

    expect(state.selectedComponentId).toBeNull();
    expect(state.panel).toEqual({ kind: "closed" });
    expect(state.face).toBe("front");
  });
});
