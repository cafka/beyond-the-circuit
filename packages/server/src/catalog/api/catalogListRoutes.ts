import type { FastifyInstance } from "fastify";
import { CatalogEntryListResponseSchema, nombreComercial, type CatalogEntryListItem } from "@btc/shared";
import { aliasedEntryIds } from "../application/catalogEntryResolver";
import { CatalogPublicationSnapshotRepository } from "../infrastructure/sqlite/catalogPublicationSnapshotRepository";
import type { SqliteConnectionPort } from "../ports";

function jsonString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" && parsed.trim().length > 0 ? parsed.trim() : null;
  } catch {
    return null;
  }
}

/** Commercial name only: manufacturer + model, without repeating the manufacturer when the model already includes it. */
export function commercialTitle(manufacturer: string | null, model: string | null): string | null {
  return nombreComercial(manufacturer, model);
}

/** Read-only listing of published catalog entries. Exposes no paths, secrets or internal technical suffixes. */
export async function registerCatalogListRoutes(
  app: FastifyInstance,
  options: { readonly connection: SqliteConnectionPort },
): Promise<void> {
  const snapshots = new CatalogPublicationSnapshotRepository(options.connection);

  app.get("/api/catalog/entries", async (_request, reply) => {
    const rows = options.connection.prepare(`
      SELECT e.id AS entry_id, e.active_analysis_version_id AS version_id, v.published_at AS published_at,
             e.applicability_json AS applicability_json
      FROM catalog_entries e
      JOIN analysis_versions v ON v.id = e.active_analysis_version_id
      WHERE v.status = 'published' AND v.published_at IS NOT NULL
      ORDER BY v.published_at DESC, e.id ASC
    `).all();
    const identity = options.connection.prepare(`
      SELECT a.path AS path, a.value_json AS value_json
      FROM technical_attributes a
      JOIN entities n ON n.id = a.entity_id
      WHERE a.analysis_version_id = ? AND n.kind = 'board'
        AND a.path IN ('identity.manufacturer', 'identity.commercial_model')
    `);

    const hidden = aliasedEntryIds(options.connection);
    const entries: CatalogEntryListItem[] = [];
    for (const row of rows) {
      if (typeof row.entry_id !== "string" || typeof row.version_id !== "string" || typeof row.published_at !== "string") continue;
      if (hidden.has(row.entry_id)) continue;
      let manufacturer: string | null = null;
      let model: string | null = null;
      for (const attribute of identity.all([row.version_id])) {
        if (attribute.path === "identity.manufacturer") manufacturer = jsonString(attribute.value_json);
        if (attribute.path === "identity.commercial_model") model = jsonString(attribute.value_json);
      }
      if ((manufacturer === null || model === null) && typeof row.applicability_json === "string") {
        // The published entry scope is the verified identity of the active version.
        try {
          const scope = JSON.parse(row.applicability_json) as { manufacturer?: unknown; commercial_model?: unknown };
          if (manufacturer === null && typeof scope.manufacturer === "string" && scope.manufacturer.trim() !== "") manufacturer = scope.manufacturer.trim();
          if (model === null && typeof scope.commercial_model === "string" && scope.commercial_model.trim() !== "") model = scope.commercial_model.trim();
        } catch { /* keep attribute values */ }
      }
      const title = commercialTitle(manufacturer, model);
      if (title === null) continue;
      let snapshot = null;
      try {
        snapshot = snapshots.get(row.entry_id, row.version_id, "es") ?? snapshots.get(row.entry_id, row.version_id, "en");
      } catch {
        snapshot = null;
      }
      const viewer = snapshot?.viewer;
      const hasGlb = viewer?.glb_artifact != null;
      // Viewable geometry: a GLB, or evidence-backed partial geometry (mapped components or available faces).
      const hasGeometry = hasGlb || (viewer?.mappings.length ?? 0) > 0 || (viewer?.available_faces.length ?? 0) > 0;
      if (!hasGeometry) continue; // Entries without geometry stay in history but are not shown in the home grid.
      entries.push({
        catalog_entry_id: row.entry_id,
        title,
        active_analysis_version_id: row.version_id,
        published_at: row.published_at,
        has_glb: hasGlb,
        has_geometry: hasGeometry,
        component_count: snapshot?.viewer.components.length ?? 0,
        card_count: snapshot?.viewer.cards.length ?? 0,
      });
    }
    return reply.code(200).send(CatalogEntryListResponseSchema.parse({ entries }));
  });
}
