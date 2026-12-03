import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AnalysisIngestionError,
  AnalysisIngestor,
} from "../src/catalog/application";
import {
  AnalysisRepository,
  EvidenceRepository,
  JobRepository,
  ProvenanceRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import type { IngestionIdKind } from "../src/catalog/application";

const FIXTURE_PATH = fileURLToPath(new URL(
  "../../../.kiro/specs/board-documentation-3d-catalog/inputs/raspberry-pi-5-identification-result.v1.json",
  import.meta.url,
));
const FIXTURE_SHA256 = "57f300435ed9874abd02ed9a24fa751655c43e70f5573503abf0547b9f70b593";
const NOW = "2026-12-03T00:00:00.000Z";

async function taskOneInput(): Promise<unknown> {
  const bytes = await readFile(FIXTURE_PATH);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURE_SHA256);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

function deterministicIds(): (kind: IngestionIdKind) => string {
  let next = 1;
  return (kind) => `${kind}-${next++}`;
}

function tableCount(
  connection: ReturnType<typeof createTemporaryCatalogDatabase>["connection"],
  table: string,
): number {
  const allowed = new Set([
    "analysis_versions",
    "identification_inputs",
    "entities",
    "technical_attributes",
    "evidence_records",
    "provenance",
    "processing_jobs",
    "processing_transitions",
  ]);
  if (!allowed.has(table)) throw new Error(`Unexpected table ${table}`);
  const row = connection.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
  return Number(row?.count ?? -1);
}

describe("AnalysisIngestor integration", () => {
  it("persists the exact task-1 result as an isolated analysis and advances its versioned job", async () => {
    const input = await taskOneInput();
    const inputBefore = JSON.stringify(input);
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-analysis-ingestor" });
    try {
      runCatalogMigrations(temporary.connection);
      const ingestor = new AnalysisIngestor(temporary.connection, {
        now: () => NOW,
        nextId: deterministicIds(),
      });

      const ingested = ingestor.ingest(input);
      const analyses = new AnalysisRepository(temporary.connection);
      const evidence = new EvidenceRepository(temporary.connection);
      const jobs = new JobRepository(temporary.connection);
      const provenance = new ProvenanceRepository(temporary.connection);
      const stored = analyses.getById(ingested.analysis.analysis.id);

      expect(JSON.stringify(input)).toBe(inputBefore);
      expect(stored?.identificationInput.payload).toEqual(input);
      expect(stored?.identificationInput).toMatchObject({
        identification_schema_version: "1.0",
        payload_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(stored?.analysis).toMatchObject({
        status: "processing",
        catalog_entry_id: null,
        predecessor_id: null,
        rules_version: "analysis-ingestion/1.0",
      });
      expect(stored?.entities).toEqual([
        expect.objectContaining({
          kind: "board",
          parent_id: null,
          stable_key: "input-board",
          label: "Raspberry Pi 5",
        }),
      ]);

      const preserved = stored?.identificationInput.payload as typeof input & Record<string, unknown>;
      expect(preserved).toMatchObject({
        estado: "provisional",
        candidatos: (input as Record<string, unknown>).candidatos,
        candidatos_descartados: (input as Record<string, unknown>).candidatos_descartados,
        datos_pendientes: ["variante_fisica", "sku", "revision_hardware"],
        contradicciones: (input as Record<string, unknown>).contradicciones,
        consultas: (input as Record<string, unknown>).consultas,
        accesorios: (input as Record<string, unknown>).accesorios,
      });

      const claims = evidence.listClaims(ingested.analysis.analysis.id);
      expect(claims).toHaveLength(6);
      expect(claims.filter((claim) => claim.attribute.state === "model_asserted").map((claim) => claim.attribute.path).sort()).toEqual([
        "identity.commercial_model",
        "identity.family",
        "identity.manufacturer",
      ]);
      expect(claims.filter((claim) => claim.attribute.state === "unknown").map((claim) => claim.attribute.path).sort()).toEqual([
        "identity.pcb_revision",
        "identity.physical_variant",
        "identity.sku",
      ]);
      expect(claims.filter((claim) => claim.attribute.state === "model_asserted").every(
        (claim) => claim.evidenceRecords.every((record) => record.origin === "model_assertion" && record.source_id === null),
      )).toBe(true);

      expect(provenance.listByAnalysis(ingested.analysis.analysis.id)).toEqual([
        expect.objectContaining({
          kind: "model_assertion",
          transformations: [expect.objectContaining({
            kind: "identification_ingestion",
            input_checksums: [stored?.identificationInput.payload_sha256],
            parameters: expect.objectContaining({
              identification_result_id: "fff03199-2bf0-4636-af38-b49c3b0e51c0",
              query_record_count: 2,
            }),
          })],
        }),
      ]);

      expect(jobs.getById(ingested.job.id)).toMatchObject({
        analysis_version_id: ingested.analysis.analysis.id,
        state: "matching_catalog",
        current_step: "catalog_matching",
        catalog_entry_id: null,
        predecessor_analysis_version_id: null,
      });
      expect(jobs.listTransitions(ingested.job.id).map((transition) => ({
        from: transition.from_state,
        to: transition.to_state,
        reason: transition.reason_code,
      }))).toEqual([
        { from: null, to: "queued", reason: "identification_ingested" },
        { from: "queued", to: "matching_catalog", reason: "ingestion_completed" },
      ]);
    } finally {
      temporary.close();
    }
  });

  it("rejects an unsupported result before creating any analysis, entity, evidence, provenance, job, or transition", async () => {
    const supported = await taskOneInput() as Record<string, unknown>;
    const unsupported = structuredClone(supported);
    unsupported.schema_version = "99.0";
    const inputBefore = JSON.stringify(unsupported);
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-analysis-unsupported" });
    try {
      runCatalogMigrations(temporary.connection);
      const ingestor = new AnalysisIngestor(temporary.connection, {
        now: () => NOW,
        nextId: deterministicIds(),
      });

      expect(() => ingestor.ingest(unsupported)).toThrowError(expect.objectContaining({
        name: "AnalysisIngestionError",
        code: "unsupported_identification_version",
        identificationSchemaVersion: "99.0",
      }) as AnalysisIngestionError);
      expect(JSON.stringify(unsupported)).toBe(inputBefore);
      for (const table of [
        "analysis_versions",
        "identification_inputs",
        "entities",
        "technical_attributes",
        "evidence_records",
        "provenance",
        "processing_jobs",
        "processing_transitions",
      ]) {
        expect(tableCount(temporary.connection, table), table).toBe(0);
      }
    } finally {
      temporary.close();
    }
  });
});
