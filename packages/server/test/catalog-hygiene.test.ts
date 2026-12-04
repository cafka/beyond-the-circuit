import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { CatalogEntryListResponseSchema, ViewerProjectionSchema, nombreComercial } from "@btc/shared";
import { registerCatalogListRoutes, commercialTitle } from "../src/catalog/api/catalogListRoutes";
import { findEntryForIdentity } from "../src/catalog/application/catalogEntryResolver";
import {
  CatalogPublicationSnapshotRepository,
  CatalogRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import type { SqliteExecutorPort } from "../src/catalog/ports";

const T0 = "2026-06-01T00:00:00.000Z";
const scope = (over: Record<string, string | null> = {}) => ({
  manufacturer: "Arduino", family: null, commercial_model: "Nano 33 IoT", physical_variant: null,
  sku: null, pcb_revision: null, software_identifier: null, valid_from: null, valid_to: null, ...over,
});

function viewer(entryId: string, versionId: string, withGlb: boolean, components = 0) {
  const face = (name: "front" | "rear") => ({ face: name, state: "unavailable", supported_region_ids: [], unknown_region_ids: [], evidence_ids: [] });
  return ViewerProjectionSchema.parse({
    schema_version: "1.0", catalog_entry_id: entryId, analysis_version_id: versionId, geometry_record_id: `geo-${versionId}`,
    locale: "es",
    glb_artifact: withGlb ? { id: `glb-${versionId}`, checksum: "a".repeat(64), media_type: "model/gltf-binary" } : null,
    available_faces: [], face_roots: {}, accessory_roots: [], mappings: [], cards: [],
    components: Array.from({ length: components }, (_, i) => ({
      component_id: `c${i}-${versionId}`, entity_kind: "component", label: `C${i}`, accessible_label: `C${i}`,
      educational_card_id: null,
      faces: {
        front: { geometry_part_id: null, mapping_id: null, available: false },
        rear: { geometry_part_id: null, mapping_id: null, available: false },
      },
      evidence_ids: [],
    })),
    coverage: { schema_version: "1.0", faces: { front: face("front"), rear: face("rear") },
      components: { manifest_id: null, manifest_component_count: null, supported_component_ids: [], omitted_component_ids: [], unknown_component_ids: [] } },
  });
}

function seedVersion(executor: SqliteExecutorPort, id: string): void {
  executor.prepare("INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at) VALUES (?, '1.0', 'rules-1', 'draft', ?)")
    .run([id, T0]);
}

describe("display name", () => {
  it("does not repeat the manufacturer already at the start of the model", () => {
    expect(nombreComercial("Arduino", "Arduino Nano 33 IoT")).toBe("Arduino Nano 33 IoT");
    expect(nombreComercial("ARDUINO", "arduino-nano 33 iot")).toBe("arduino-nano 33 iot");
    expect(nombreComercial("Arduino", "Nano 33 IoT")).toBe("Arduino Nano 33 IoT");
    expect(nombreComercial("Ard", "Arduino Uno R3")).toBe("Ard Arduino Uno R3");
    expect(commercialTitle("Google", "Google Coral Dev Board Micro")).toBe("Google Coral Dev Board Micro");
  });
});

describe("catalog entry reuse and listing", () => {
  it("attaches the same identity to the existing entry as a successor and keeps the stronger active version", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-catalog-hygiene" });
    try {
      runCatalogMigrations(temporary.connection);
      const catalogs = new CatalogRepository(temporary.connection);
      const snapshots = new CatalogPublicationSnapshotRepository(temporary.connection);
      catalogs.createEntry({ schema_version: "1.0", id: "entry-1", applicability: scope({ physical_variant: "WiFi" }), active_analysis_version_id: null, created_at: T0 });

      // Identity resolution: unknown variant/revision does not fork; two different known variants do.
      expect(findEntryForIdentity(temporary.connection, scope({ commercial_model: "Arduino Nano 33 IoT" }))?.entryId).toBe("entry-1");
      expect(findEntryForIdentity(temporary.connection, scope({ physical_variant: "WiFi" }))?.entryId).toBe("entry-1");
      expect(findEntryForIdentity(temporary.connection, scope({ physical_variant: "BLE" }))).toBeNull();
      expect(findEntryForIdentity(temporary.connection, scope({ commercial_model: "Uno R3" }))).toBeNull();

      seedVersion(temporary.connection, "v1");
      catalogs.publish({ analysisVersionId: "v1", catalogEntryId: "entry-1", expectedActiveAnalysisVersionId: null, expectedGeometryRecordId: null, publishedAt: "2026-06-02T00:00:00.000Z" });
      for (const locale of ["es", "en"] as const) {
        snapshots.save({ catalogEntryId: "entry-1", analysisVersionId: "v1", locale, viewer: { ...viewer("entry-1", "v1", true, 3), locale }, gateReport: {}, createdAt: T0 });
      }

      // Same board analysed again with no geometry: becomes a successor but does not displace v1.
      seedVersion(temporary.connection, "v2");
      catalogs.publish({ analysisVersionId: "v2", catalogEntryId: "entry-1", expectedActiveAnalysisVersionId: "v1", expectedGeometryRecordId: null, publishedAt: "2026-06-03T00:00:00.000Z" });
      expect(catalogs.getVersion("v2")).toMatchObject({ status: "published", predecessorId: "v1", catalogEntryId: "entry-1" });
      snapshots.save({ catalogEntryId: "entry-1", analysisVersionId: "v2", locale: "es", viewer: viewer("entry-1", "v2", false), gateReport: {}, createdAt: T0 });
      expect(catalogs.getEntry("entry-1")?.active_analysis_version_id).toBe("v1");

      // A newer version with a GLB and at least as much content wins.
      seedVersion(temporary.connection, "v3");
      catalogs.publish({ analysisVersionId: "v3", catalogEntryId: "entry-1", expectedActiveAnalysisVersionId: "v1", expectedGeometryRecordId: null, publishedAt: "2026-06-04T00:00:00.000Z" });
      snapshots.save({ catalogEntryId: "entry-1", analysisVersionId: "v3", locale: "es", viewer: viewer("entry-1", "v3", true, 3), gateReport: {}, createdAt: T0 });
      expect(catalogs.getEntry("entry-1")?.active_analysis_version_id).toBe("v3");
      expect(catalogs.listVersions("entry-1")).toHaveLength(3);
    } finally {
      temporary.close();
    }
  });

  it("lists only entries whose active version has viewable geometry", async () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-catalog-list-filter" });
    const app = Fastify();
    try {
      runCatalogMigrations(temporary.connection);
      const catalogs = new CatalogRepository(temporary.connection);
      const snapshots = new CatalogPublicationSnapshotRepository(temporary.connection);
      const board = (id: string, model: string, withGlb: boolean, n: number) => {
        catalogs.createEntry({ schema_version: "1.0", id: `entry-${id}`, applicability: scope({ commercial_model: model }), active_analysis_version_id: null, created_at: T0 });
        seedVersion(temporary.connection, `v-${id}`);
        catalogs.publish({ analysisVersionId: `v-${id}`, catalogEntryId: `entry-${id}`, expectedActiveAnalysisVersionId: null, expectedGeometryRecordId: null, publishedAt: "2026-06-02T00:00:00.000Z" });
        snapshots.save({ catalogEntryId: `entry-${id}`, analysisVersionId: `v-${id}`, locale: "es", viewer: viewer(`entry-${id}`, `v-${id}`, withGlb, n), gateReport: {}, createdAt: T0 });
      };
      board("a", "Arduino Nano 33 IoT", true, 2);
      board("b", "Uno R3", false, 0);
      catalogs.createEntry({ schema_version: "1.0", id: "entry-c", applicability: scope({ commercial_model: "Coral" }), active_analysis_version_id: null, created_at: T0 });
      await registerCatalogListRoutes(app, { connection: temporary.connection });
      const response = await app.inject({ method: "GET", url: "/api/catalog/entries" });
      const body = CatalogEntryListResponseSchema.parse(response.json());
      expect(body.entries.map((entry) => entry.catalog_entry_id)).toEqual(["entry-a"]);
      expect(body.entries[0]).toMatchObject({ title: "Arduino Nano 33 IoT", has_glb: true, has_geometry: true, component_count: 2 });
    } finally {
      await app.close();
      temporary.close();
    }
  }, 30_000);
});
