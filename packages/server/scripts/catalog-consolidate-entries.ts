/**
 * One-off, idempotent, non-destructive consolidation of duplicate catalog entries.
 * Groups entries by normalized identity (manufacturer + model key; variant/SKU/revision only when both known),
 * keeps the strongest entry as canonical and records the others in `catalog_entry_aliases` (hidden from the home
 * list, never deleted). Versions and artifacts are untouched. Dry-run by default; pass --apply to write.
 */
import { resolve } from "node:path";
import { openCatalogDatabase } from "../src/catalog/infrastructure/sqlite/connection";
import { compareStrength, reconcileActiveVersion, strengthOfVersion, type VersionStrength } from "../src/catalog/infrastructure/sqlite/versionStrength";
import { ENTRY_ALIAS_TABLE, aliasedEntryIds, discriminatorsCompatible, identityKey } from "../src/catalog/application/catalogEntryResolver";

const apply = process.argv.includes("--apply");
const root = resolve(import.meta.dirname, "../../..");
const databasePath = resolve(root, process.env.BTC_CATALOG_DB_PATH ?? "data/catalog/catalog.sqlite");
const connection = openCatalogDatabase({ filename: databasePath });

interface Item {
  id: string;
  scope: { manufacturer: string | null; commercial_model: string | null; physical_variant: string | null; sku: string | null; pcb_revision: string | null };
  key: string;
  strength: VersionStrength;
  hasActive: boolean;
}

try {
  const hidden = aliasedEntryIds(connection);
  const items: Item[] = [];
  const zero: VersionStrength = { geometry: 0, richness: 0, publishedAt: "" };
  for (const row of connection.prepare(
    "SELECT id, applicability_json, active_analysis_version_id FROM catalog_entries ORDER BY created_at, id",
  ).all()) {
    if (typeof row.id !== "string" || typeof row.applicability_json !== "string" || hidden.has(row.id)) continue;
    const scope = JSON.parse(row.applicability_json) as Item["scope"];
    const key = identityKey(scope);
    if (key === null) continue;
    let strength = zero;
    const active = typeof row.active_analysis_version_id === "string" ? row.active_analysis_version_id : null;
    if (active !== null) {
      const version = connection.prepare("SELECT published_at FROM analysis_versions WHERE id = ?").get([active]);
      strength = strengthOfVersion(connection, row.id, active, typeof version?.published_at === "string" ? version.published_at : "");
    }
    items.push({ id: row.id, scope, key, strength, hasActive: active !== null });
  }

  const ordered = [...items].sort((a, b) => compareStrength(b.strength, a.strength) || a.id.localeCompare(b.id));
  const canonicals: Item[] = [];
  const plan: { entry: Item; canonical: Item }[] = [];
  for (const item of ordered) {
    const canonical = canonicals.find((c) => c.key === item.key && discriminatorsCompatible(c.scope, item.scope));
    if (canonical === undefined) canonicals.push(item);
    else plan.push({ entry: item, canonical });
  }

  for (const { entry, canonical } of plan) {
    console.log(`${apply ? "alias" : "would alias"}: ${entry.id} -> ${canonical.id}`);
  }
  if (apply && plan.length > 0) {
    connection.exec(`CREATE TABLE IF NOT EXISTS ${ENTRY_ALIAS_TABLE} (
      entry_id TEXT PRIMARY KEY REFERENCES catalog_entries(id) ON DELETE RESTRICT,
      canonical_entry_id TEXT NOT NULL REFERENCES catalog_entries(id) ON DELETE RESTRICT,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT`);
    const now = new Date().toISOString();
    connection.transaction("immediate", (transaction) => {
      for (const { entry, canonical } of plan) {
        transaction.prepare(`INSERT OR IGNORE INTO ${ENTRY_ALIAS_TABLE}(entry_id, canonical_entry_id, reason, created_at) VALUES (?, ?, ?, ?)`)
          .run([entry.id, canonical.id, "duplicate_identity_consolidated", now]);
      }
      for (const canonical of canonicals) reconcileActiveVersion(transaction, canonical.id);
    });
  }
  console.log(JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    entries_examined: items.length,
    canonical_entries: canonicals.length,
    entries_hidden_as_duplicates: plan.length,
    hidden_without_active_version: plan.filter((p) => !p.entry.hasActive).length,
    deleted_rows: 0,
  }));
} finally {
  connection.close();
}
