import { describe, expect, it, vi } from "vitest";
import { CATALOG_SCHEMA_VERSION } from "@btc/shared";
import { CatalogClientError, createCatalogApiClient } from "../src/catalog/api";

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
const version = {
  id: "version-1",
  catalog_entry_id: "catalog one",
  predecessor_id: null,
  schema_version: CATALOG_SCHEMA_VERSION,
  rules_version: "rules-1",
  status: "published" as const,
  created_at: "2026-01-01T00:00:00.000Z",
  published_at: "2026-01-01T00:00:01.000Z",
  supersede_reason: null,
};
const catalogResponse = {
  schema_version: CATALOG_SCHEMA_VERSION,
  catalog_entry: {
    schema_version: CATALOG_SCHEMA_VERSION,
    id: "catalog one",
    applicability,
    active_analysis_version_id: "version-1",
    created_at: "2026-01-01T00:00:00.000Z",
  },
  analysis_version: version,
  selection: "active" as const,
  immutable_versions: [version],
};
const faceCoverage = (face: "front" | "rear") => ({
  face,
  state: "unavailable" as const,
  supported_region_ids: [],
  unknown_region_ids: [],
  evidence_ids: [],
});
const viewerResponse = {
  schema_version: CATALOG_SCHEMA_VERSION,
  catalog_entry_id: "catalog one",
  analysis_version_id: "version-1",
  selected_face: "front" as const,
  locale: "es" as const,
  viewer: {
    schema_version: CATALOG_SCHEMA_VERSION,
    catalog_entry_id: "catalog one",
    analysis_version_id: "version-1",
    geometry_record_id: "geometry-1",
    locale: "es" as const,
    glb_artifact: null,
    available_faces: [],
    face_roots: {},
    accessory_roots: [],
    mappings: [],
    components: [],
    cards: [],
    coverage: {
      schema_version: CATALOG_SCHEMA_VERSION,
      faces: { front: faceCoverage("front"), rear: faceCoverage("rear") },
      components: {
        manifest_id: null,
        manifest_component_count: null,
        supported_component_ids: [],
        omitted_component_ids: [],
        unknown_component_ids: [],
      },
    },
  },
};
const evidenceResponse = {
  schema_version: CATALOG_SCHEMA_VERSION,
  catalog_entry_id: "catalog one",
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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("catalog API client", () => {
  it("loads only fixed catalog routes and validates shared response contracts", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/viewer")) return json(viewerResponse);
      if (url.includes("/evidence")) return json(evidenceResponse);
      return json(catalogResponse);
    });
    const client = createCatalogApiClient({ fetch: fetcher });

    await client.getCatalogEntry("catalog one");
    await client.getViewer("catalog one", { version: "version-1", face: "front", locale: "es" });
    await client.getEvidence("catalog one", "version-1");

    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "/api/catalog/entries/catalog%20one",
      "/api/catalog/entries/catalog%20one/viewer?version=version-1&face=front&lang=es",
      "/api/catalog/entries/catalog%20one/evidence?version=version-1",
    ]);
    expect(client.artifactUrl("artifact_1.glb")).toBe("/api/artifacts/artifact_1.glb");
    expect(() => client.artifactUrl("https://attacker.invalid/file.glb")).toThrow(CatalogClientError);
  });

  it("rejects successful responses outside the strict shared contract", async () => {
    const client = createCatalogApiClient({
      fetch: vi.fn(async () => json({ ...catalogResponse, unexpected: true })),
    });
    await expect(client.getCatalogEntry("catalog one")).rejects.toMatchObject({ code: "invalid_response" });
  });
});
