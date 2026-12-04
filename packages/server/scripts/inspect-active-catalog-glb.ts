import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseGlbRenderMetrics } from "../src/catalog/application/groupedRealCycleSupport";

interface ActiveGlbRow {
  readonly catalog_entry_id: string;
  readonly analysis_version_id: string;
  readonly artifact_id: string;
  readonly sha256: string;
  readonly byte_size: number;
  readonly store_key: string;
  readonly state: string;
  readonly viewer_json: string;
}

interface ConversionRow {
  readonly id: string;
  readonly started_at: string;
  readonly duration_ms: number;
  readonly metadata_json: string;
}

interface ProvenanceRow {
  readonly id: string;
  readonly data_json: string;
}

const root = resolve(import.meta.dirname, "../../..");
const databasePath = resolve(root, process.env.BTC_CATALOG_DB_PATH ?? "data/catalog/catalog.sqlite");
const artifactRoot = resolve(root, process.env.BTC_CATALOG_ARTIFACT_ROOT ?? "data/catalog-artifacts");
const database = new DatabaseSync(databasePath, { readOnly: true });

try {
  const active = database.prepare(`
    SELECT entry.id AS catalog_entry_id,
           entry.active_analysis_version_id AS analysis_version_id,
           json_extract(snapshot.viewer_json, '$.glb_artifact.id') AS artifact_id,
           artifact.sha256,
           artifact.byte_size,
           artifact.store_key,
           artifact.state,
           snapshot.viewer_json
      FROM catalog_entries AS entry
      JOIN catalog_publication_snapshots AS snapshot
        ON snapshot.catalog_entry_id = entry.id
       AND snapshot.analysis_version_id = entry.active_analysis_version_id
       AND snapshot.locale = 'es'
      JOIN artifacts AS artifact
        ON artifact.id = json_extract(snapshot.viewer_json, '$.glb_artifact.id')
     WHERE json_extract(snapshot.viewer_json, '$.glb_artifact.id') IS NOT NULL
     ORDER BY snapshot.rowid DESC
     LIMIT 1
  `).get() as ActiveGlbRow | undefined;
  if (active === undefined) throw new Error("No active catalog GLB is referenced by an active publication snapshot");
  const match = /^sha256:([0-9a-f]{64})$/.exec(active.store_key);
  if (match?.[1] !== active.sha256) throw new Error("Active GLB store key does not match catalog checksum metadata");
  const artifactPath = resolve(artifactRoot, "objects", "sha256", active.sha256.slice(0, 2), active.sha256);
  const bytes = new Uint8Array(await readFile(artifactPath));
  const observedChecksum = createHash("sha256").update(bytes).digest("hex");
  if (observedChecksum !== active.sha256 || bytes.byteLength !== active.byte_size) {
    throw new Error("Active GLB bytes do not match catalog checksum or byte-size metadata");
  }
  const conversion = database.prepare(`
    SELECT id, started_at, duration_ms, metadata_json
      FROM operational_records
     WHERE kind = 'cad_conversion'
       AND result = 'succeeded'
       AND json_extract(metadata_json, '$.output_artifact_id') = ?
     ORDER BY rowid DESC
     LIMIT 1
  `).get(active.artifact_id) as ConversionRow | undefined;
  const provenance = database.prepare(`
    SELECT provenance.id, provenance.data_json
      FROM artifact_links AS link
      JOIN provenance ON provenance.id = link.provenance_id
     WHERE link.artifact_id = ? AND link.role = 'geometry_output'
     ORDER BY link.rowid DESC
     LIMIT 1
  `).get(active.artifact_id) as ProvenanceRow | undefined;
  const viewer = JSON.parse(active.viewer_json) as { mappings?: unknown[]; coverage?: unknown };
  const conversionMetadata = conversion === undefined ? null : JSON.parse(conversion.metadata_json) as Record<string, unknown>;
  const provenanceData = provenance === undefined ? null : JSON.parse(provenance.data_json) as Record<string, unknown>;
  const transformations = Array.isArray(provenanceData?.transformations) ? provenanceData.transformations : [];
  const firstTransformation = transformations[0];
  const transformationParameters = firstTransformation !== null && typeof firstTransformation === "object" && !Array.isArray(firstTransformation)
    ? (firstTransformation as Record<string, unknown>).parameters : null;
  const receipt = transformationParameters !== null && typeof transformationParameters === "object" && !Array.isArray(transformationParameters)
    ? (transformationParameters as Record<string, unknown>).receipt ?? null : null;
  const output = JSON.stringify({
    catalog: {
      entryId: active.catalog_entry_id,
      analysisVersionId: active.analysis_version_id,
      url: `http://localhost:3000/catalog/${active.catalog_entry_id}?version=${active.analysis_version_id}`,
    },
    artifact: {
      id: active.artifact_id,
      checksum: active.sha256,
      bytes: active.byte_size,
      state: active.state,
      storeKey: active.store_key,
      metadataResolvedPath: artifactPath,
    },
    metrics: parseGlbRenderMetrics(bytes),
    mappingCoverage: {
      mappedComponents: Array.isArray(viewer.mappings) ? viewer.mappings.length : 0,
      coverage: viewer.coverage ?? null,
    },
    conversion: conversion === undefined ? null : {
      operationRecordId: conversion.id,
      startedAt: conversion.started_at,
      durationMs: conversion.duration_ms,
      sourceChecksum: conversionMetadata?.checksum_input ?? null,
      outputChecksum: conversionMetadata?.checksum_output ?? null,
      converterId: conversionMetadata?.converter_id ?? null,
      converterVersion: conversionMetadata?.converter_version ?? null,
      engineId: conversionMetadata?.engine_id ?? null,
      engineVersion: conversionMetadata?.engine_version ?? null,
      parameterVersion: conversionMetadata?.parameter_version ?? null,
      receipt,
    },
    provenance: provenance === undefined ? null : { id: provenance.id, data: provenanceData },
  }, null, 2);
  const outputIndex = process.argv.indexOf("--output");
  if (outputIndex >= 0) {
    const outputPath = process.argv[outputIndex + 1];
    if (outputPath === undefined) throw new Error("--output requires a path");
    await writeFile(resolve(root, outputPath), `${output}\n`, "utf8");
  } else {
    process.stdout.write(`${output}\n`);
  }
} finally {
  database.close();
}
