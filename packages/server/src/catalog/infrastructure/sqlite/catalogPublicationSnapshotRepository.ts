import { ViewerProjectionSchema, type EducationalCardLocale, type ViewerProjection } from "@btc/shared";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../../ports";
import { reconcileActiveVersion } from "./versionStrength";

export interface CatalogPublicationSnapshot {
  readonly catalogEntryId: string;
  readonly analysisVersionId: string;
  readonly locale: EducationalCardLocale;
  readonly viewer: ViewerProjection;
  readonly gateReport: unknown;
  readonly createdAt: string;
}

export class CatalogPublicationSnapshotRepository {
  constructor(private readonly connection: SqliteConnectionPort) {}

  save(input: CatalogPublicationSnapshot, transaction?: SqliteExecutorPort): CatalogPublicationSnapshot {
    const executor = transaction ?? this.connection;
    const viewer = ViewerProjectionSchema.parse(input.viewer);
    executor.prepare(`
      INSERT INTO catalog_publication_snapshots(
        catalog_entry_id, analysis_version_id, locale, viewer_json, gate_report_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run([
      input.catalogEntryId,
      input.analysisVersionId,
      input.locale,
      JSON.stringify(viewer),
      JSON.stringify(input.gateReport),
      input.createdAt,
    ]);
    // A weaker new version must not displace a stronger one (geometry, then evidence richness, then newest).
    reconcileActiveVersion(executor, input.catalogEntryId);
    return { ...input, viewer };
  }

  get(catalogEntryId: string, analysisVersionId: string, locale: EducationalCardLocale, transaction?: SqliteExecutorPort): CatalogPublicationSnapshot | null {
    const row = (transaction ?? this.connection).prepare(`
      SELECT catalog_entry_id, analysis_version_id, locale, viewer_json, gate_report_json, created_at
      FROM catalog_publication_snapshots
      WHERE catalog_entry_id = ? AND analysis_version_id = ? AND locale = ?
    `).get([catalogEntryId, analysisVersionId, locale]);
    if (row === undefined) return null;
    if (typeof row.catalog_entry_id !== "string" || typeof row.analysis_version_id !== "string"
        || (row.locale !== "es" && row.locale !== "en") || typeof row.viewer_json !== "string"
        || typeof row.gate_report_json !== "string" || typeof row.created_at !== "string") {
      throw new Error("Stored catalog publication snapshot is invalid");
    }
    return {
      catalogEntryId: row.catalog_entry_id,
      analysisVersionId: row.analysis_version_id,
      locale: row.locale,
      viewer: ViewerProjectionSchema.parse(JSON.parse(row.viewer_json)),
      gateReport: JSON.parse(row.gate_report_json),
      createdAt: row.created_at,
    };
  }
}
