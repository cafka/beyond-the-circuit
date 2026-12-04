import type { SqliteExecutorPort } from "../../ports";

/**
 * Evidence strength of a published catalog version. Order: geometry (validated GLB 2 > partial 1 > none 0),
 * then richness (components + cards), then newest publication.
 */
export interface VersionStrength {
  readonly geometry: 0 | 1 | 2;
  /** Component bodies with volume (library packages, documented volumes, design models) recorded at publication; 0 when unknown. */
  readonly bodies?: number;
  readonly richness: number;
  readonly publishedAt: string;
}

export function compareStrength(left: VersionStrength, right: VersionStrength): number {
  if (left.geometry !== right.geometry) return left.geometry - right.geometry;
  if ((left.bodies ?? 0) !== (right.bodies ?? 0)) return (left.bodies ?? 0) - (right.bodies ?? 0);
  if (left.richness !== right.richness) return left.richness - right.richness;
  return left.publishedAt < right.publishedAt ? -1 : left.publishedAt > right.publishedAt ? 1 : 0;
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/** Strength derived from a stored viewer projection (the source of truth for what a visitor can see). */
export function viewerStrength(viewerJson: string, publishedAt: string): VersionStrength | null {
  let viewer: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(viewerJson);
    if (typeof parsed !== "object" || parsed === null) return null;
    viewer = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const hasGlb = viewer.glb_artifact !== null && viewer.glb_artifact !== undefined;
  const partial = arrayLength(viewer.mappings) > 0 || arrayLength(viewer.available_faces) > 0;
  return {
    geometry: hasGlb ? 2 : partial ? 1 : 0,
    richness: arrayLength(viewer.components) + arrayLength(viewer.cards),
    publishedAt,
  };
}

/** `component_bodies` recorded in the publication gate report, or 0. */
function gateBodies(gateReportJson: unknown): number {
  if (typeof gateReportJson !== "string") return 0;
  try {
    const value = (JSON.parse(gateReportJson) as { component_bodies?: unknown }).component_bodies;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function count(executor: SqliteExecutorPort, sql: string, id: string): number {
  const row = executor.prepare(sql).get([id]);
  return typeof row?.n === "number" ? row.n : Number(row?.n ?? 0);
}

/** Strength derived from persisted rows, used when no viewer snapshot exists for the version. */
export function persistedStrength(executor: SqliteExecutorPort, analysisVersionId: string, publishedAt: string): VersionStrength {
  const glb = count(executor, `
    SELECT COUNT(*) AS n FROM geometry_records g JOIN artifacts a ON a.id = g.active_glb_artifact_id
     WHERE g.analysis_version_id = ? AND g.status = 'active' AND a.state = 'active' AND a.media_type = 'model/gltf-binary'
  `, analysisVersionId);
  const parts = glb > 0 ? 0 : count(executor, `
    SELECT COUNT(*) AS n FROM geometry_parts p JOIN geometry_records g ON g.id = p.geometry_record_id
     WHERE g.analysis_version_id = ? AND g.status = 'active'
  `, analysisVersionId);
  return {
    geometry: glb > 0 ? 2 : parts > 0 ? 1 : 0,
    richness: count(executor, "SELECT COUNT(*) AS n FROM entities WHERE analysis_version_id = ? AND kind = 'component'", analysisVersionId)
      + count(executor, "SELECT COUNT(*) AS n FROM educational_cards WHERE analysis_version_id = ?", analysisVersionId),
    publishedAt,
  };
}

/** Snapshot-based strength when available, otherwise persisted rows. */
export function strengthOfVersion(
  executor: SqliteExecutorPort,
  catalogEntryId: string,
  analysisVersionId: string,
  publishedAt: string,
): VersionStrength {
  const snapshot = executor.prepare(`
    SELECT viewer_json, gate_report_json FROM catalog_publication_snapshots
     WHERE catalog_entry_id = ? AND analysis_version_id = ? ORDER BY locale = 'es' DESC LIMIT 1
  `).get([catalogEntryId, analysisVersionId]);
  if (typeof snapshot?.viewer_json === "string") {
    const fromViewer = viewerStrength(snapshot.viewer_json, publishedAt);
    if (fromViewer !== null) return { ...fromViewer, bodies: gateBodies(snapshot.gate_report_json) };
  }
  return persistedStrength(executor, analysisVersionId, publishedAt);
}

/**
 * Moves the entry pointer to its strongest published version. Never changes or deletes versions.
 * Only runs when the current active version has a viewer snapshot, so it cannot demote unrelated data.
 */
export function reconcileActiveVersion(executor: SqliteExecutorPort, catalogEntryId: string): string | null {
  const entry = executor.prepare("SELECT active_analysis_version_id AS active FROM catalog_entries WHERE id = ?").get([catalogEntryId]);
  const active = typeof entry?.active === "string" ? entry.active : null;
  if (active === null) return null;
  const versions = executor.prepare(`
    SELECT v.id AS id, v.published_at AS published_at
      FROM analysis_versions v
     WHERE v.catalog_entry_id = ? AND v.status = 'published' AND v.published_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM catalog_publication_snapshots s WHERE s.catalog_entry_id = v.catalog_entry_id AND s.analysis_version_id = v.id)
  `).all([catalogEntryId]);
  let best: { id: string; strength: VersionStrength } | null = null;
  let activeSeen = false;
  for (const row of versions) {
    if (typeof row.id !== "string" || typeof row.published_at !== "string") continue;
    if (row.id === active) activeSeen = true;
    const strength = strengthOfVersion(executor, catalogEntryId, row.id, row.published_at);
    if (best === null || compareStrength(strength, best.strength) > 0) best = { id: row.id, strength };
  }
  if (!activeSeen || best === null || best.id === active) return active;
  executor.prepare("UPDATE catalog_entries SET active_analysis_version_id = ? WHERE id = ? AND active_analysis_version_id = ?")
    .run([best.id, catalogEntryId, active]);
  return best.id;
}
