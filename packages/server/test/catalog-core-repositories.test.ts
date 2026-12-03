import { describe, expect, it } from "vitest";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CoreRepositoryError,
  EvidenceRepository,
  ProvenanceRepository,
  SourceRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type AnalysisAggregate,
} from "../src/catalog/infrastructure/sqlite";

const CREATED_AT = "2026-07-01T00:00:00.000Z";
const EMPTY_SCOPE = {
  manufacturer: null,
  family: null,
  commercial_model: null,
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
} as const;

const ORIGINAL_IDENTIFICATION_PAYLOAD = {
  schema_version: "1.0",
  id: "identification-original",
  estado: "provisional",
  identidad: { fabricante: "Maker", modelo_comercial: null },
  candidatos: [{ id: "candidate-current", fuentes: ["model-a"] }],
  candidatos_descartados: [{
    candidato: { id: "candidate-discarded", fuentes: ["model-b"] },
    motivo: "contradicts visible connector layout",
  }],
  evidencias: [{ rasgo: "Maker silkscreen", origen: "afirmada_por_modelo" }],
  datos_pendientes: ["pcb_revision"],
  contradicciones: [{ id: "visual-conflict", estado: "pendiente" }],
  accesorios: [{ nombre: "cooler" }],
  consultas: [{ modelo: "model-a", resultado: "tiempo_agotado" }],
} as const;

function analysisAggregate(id = "analysis-1"): AnalysisAggregate {
  return {
    analysis: {
      schema_version: "1.0",
      id,
      catalog_entry_id: null,
      predecessor_id: null,
      rules_version: "rules-1",
      status: "draft",
      identification_snapshot_id: `snapshot-${id}`,
      created_at: CREATED_AT,
      published_at: null,
      supersede_reason: null,
    },
    identificationInput: {
      schema_version: "1.0",
      id: `snapshot-${id}`,
      analysis_version_id: id,
      identification_schema_version: "1.0",
      payload: ORIGINAL_IDENTIFICATION_PAYLOAD,
      payload_sha256: "a".repeat(64),
      captured_at: CREATED_AT,
    },
    entities: [{
      schema_version: "1.0",
      id: `board-${id}`,
      analysis_version_id: id,
      kind: "board",
      parent_id: null,
      stable_key: "board",
      label: "Unverified board",
    }],
  };
}

function expectRepositoryCode(action: () => unknown, code: CoreRepositoryError["code"]): void {
  expect(action).toThrowError(expect.objectContaining({
    name: "CoreRepositoryError",
    code,
  }) as CoreRepositoryError);
}

describe("catalog core aggregate repositories", () => {
  it("preserves identification uncertainty, claims, retrieval failures, provenance, and artifact metadata", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-core-repositories" });
    try {
      runCatalogMigrations(temporary.connection);
      const analyses = new AnalysisRepository(temporary.connection);
      const sources = new SourceRepository(temporary.connection);
      const artifacts = new ArtifactMetadataRepository(temporary.connection);
      const evidence = new EvidenceRepository(temporary.connection);
      const provenance = new ProvenanceRepository(temporary.connection);

      temporary.connection.transaction("immediate", (transaction) => {
        analyses.save(analysisAggregate(), transaction);
        artifacts.save({
          schema_version: "1.0",
          id: "artifact-1",
          sha256: "b".repeat(64),
          byte_size: 128,
          media_type: "application/pdf",
          store_key: "sha256/bb",
          state: "pending",
          created_at: CREATED_AT,
          quarantine_reason: null,
        }, transaction);
        sources.save({
          schema_version: "1.0",
          id: "source-1",
          analysis_version_id: "analysis-1",
          publisher: "Maker",
          official: true,
          locator: "https://example.test/manual.pdf",
          resource_kind: "schematic",
          publication_date: null,
          applicability: EMPTY_SCOPE,
          created_at: CREATED_AT,
          accessed_at: "2026-07-01T00:00:01.000Z",
          retrieval_result: "timeout",
        }, transaction);
        sources.appendAttempt({
          schema_version: "1.0",
          id: "attempt-timeout",
          source_id: "source-1",
          operation_id: "operation-1",
          started_at: "2026-07-01T00:00:01.000Z",
          duration_ms: 1200,
          result: "timeout",
          failure: {
            category: "timeout",
            http_status: null,
            code: "DEADLINE",
            message: "Configured deadline elapsed",
            retryable: true,
          },
          artifact_id: null,
        }, transaction);
        sources.appendAttempt({
          schema_version: "1.0",
          id: "attempt-denied",
          source_id: "source-1",
          operation_id: "operation-2",
          started_at: "2026-07-01T00:00:02.000Z",
          duration_ms: 25,
          result: "access_denied",
          failure: {
            category: "access_denied",
            http_status: 403,
            code: "HTTP_403",
            message: "Publisher denied access",
            retryable: false,
          },
          artifact_id: null,
        }, transaction);

        evidence.saveClaim({
          analysisVersionId: "analysis-1",
          attribute: {
            schema_version: "1.0",
            id: "attribute-maker",
            entity_id: "board-analysis-1",
            path: "identity.manufacturer",
            value: "Maker",
            value_type: "string",
            unit: null,
            state: "model_asserted",
            quality: "unassessed",
            applicability: EMPTY_SCOPE,
            evidence_ids: ["evidence-model"],
            derivation: null,
          },
          evidenceRecords: [{
            schema_version: "1.0",
            id: "evidence-model",
            attribute_id: "attribute-maker",
            origin: "model_assertion",
            source_id: null,
            artifact_id: null,
            polarity: "supports",
            source_pointer: "visual assertion 1",
            applicability: EMPTY_SCOPE,
            observed_value: "Maker",
          }],
        }, transaction);
        evidence.saveClaim({
          analysisVersionId: "analysis-1",
          attribute: {
            schema_version: "1.0",
            id: "attribute-revision",
            entity_id: "board-analysis-1",
            path: "identity.pcb_revision",
            value: null,
            value_type: "string",
            unit: null,
            state: "contradicted",
            quality: "limited",
            applicability: EMPTY_SCOPE,
            evidence_ids: ["evidence-rev-a", "evidence-rev-b"],
            derivation: null,
          },
          evidenceRecords: [{
            schema_version: "1.0",
            id: "evidence-rev-a",
            attribute_id: "attribute-revision",
            origin: "source",
            source_id: "source-1",
            artifact_id: "artifact-1",
            polarity: "supports",
            source_pointer: "page 2",
            applicability: EMPTY_SCOPE,
            observed_value: "Rev A",
          }, {
            schema_version: "1.0",
            id: "evidence-rev-b",
            attribute_id: "attribute-revision",
            origin: "model_assertion",
            source_id: null,
            artifact_id: null,
            polarity: "contradicts",
            source_pointer: "visible silkscreen",
            applicability: EMPTY_SCOPE,
            observed_value: "Rev B",
          }],
        }, transaction);
        evidence.createContradiction({
          schema_version: "1.0",
          id: "contradiction-revision",
          analysis_version_id: "analysis-1",
          status: "unresolved",
          affected_path: "identity.pcb_revision",
          affected_attribute_ids: ["attribute-revision"],
          claim_evidence_ids: ["evidence-rev-a", "evidence-rev-b"],
          applicability: EMPTY_SCOPE,
          created_at: "2026-07-01T00:00:03.000Z",
          resolution_history: [],
        }, transaction);
        evidence.appendResolution({
          id: "resolution-1",
          contradictionId: "contradiction-revision",
          resolution: {
            rationale: "The scoped official schematic resolves the revision",
            resolving_evidence_id: "evidence-rev-a",
            resolver: "catalog-maintainer",
            resolved_at: "2026-07-01T00:00:04.000Z",
          },
        }, transaction);

        provenance.save({
          schema_version: "1.0",
          id: "provenance-1",
          analysis_version_id: "analysis-1",
          kind: "retrieval",
          source_ids: ["source-1"],
          source_locators: ["https://example.test/manual.pdf"],
          resource_attempt_ids: ["attempt-timeout", "attempt-denied"],
          artifact_ids: ["artifact-1"],
          artifact_checksums: ["b".repeat(64)],
          transformations: [],
          adapters: [{ id: "official-maker", version: "1.0" }],
          created_at: "2026-07-01T00:00:05.000Z",
        }, transaction);
        artifacts.addLink({
          schema_version: "1.0",
          id: "artifact-link-1",
          artifact_id: "artifact-1",
          analysis_version_id: "analysis-1",
          role: "supporting_document",
          provenance_id: "provenance-1",
        }, transaction);
        artifacts.activate("artifact-1", transaction);
      });

      const storedAnalysis = analyses.getById("analysis-1");
      expect(storedAnalysis?.identificationInput.payload).toEqual(ORIGINAL_IDENTIFICATION_PAYLOAD);
      expect(storedAnalysis?.identificationInput).not.toHaveProperty("payload_json");
      expect(storedAnalysis?.entities).toEqual(analysisAggregate().entities);

      const sourceAggregate = sources.getAggregate("source-1");
      expect(sourceAggregate?.source.retrieval_result).toBe("timeout");
      expect(sourceAggregate?.attempts.map((attempt) => attempt.failure?.category)).toEqual([
        "timeout",
        "access_denied",
      ]);
      expect(sourceAggregate?.attempts[1]?.failure).toMatchObject({ http_status: 403, retryable: false });

      expect(evidence.getClaim("attribute-maker")?.attribute.state).toBe("model_asserted");
      expect(evidence.getClaim("attribute-revision")?.evidenceRecords.map((record) => record.id)).toEqual([
        "evidence-rev-a",
        "evidence-rev-b",
      ]);
      expect(evidence.getContradiction("contradiction-revision")).toMatchObject({
        status: "resolved",
        claim_evidence_ids: ["evidence-rev-a", "evidence-rev-b"],
        resolution_history: [{ resolving_evidence_id: "evidence-rev-a" }],
      });

      expect(provenance.getById("provenance-1")).toMatchObject({
        resource_attempt_ids: ["attempt-timeout", "attempt-denied"],
        artifact_checksums: ["b".repeat(64)],
      });
      expect(artifacts.getAggregate("artifact-1")).toMatchObject({
        artifact: { state: "active", sha256: "b".repeat(64) },
        links: [{ id: "artifact-link-1", provenance_id: "provenance-1" }],
      });
      expect(artifacts.getActiveByChecksum("b".repeat(64))?.id).toBe("artifact-1");

      const quarantined = artifacts.quarantine("artifact-1", "checksum mismatch");
      expect(quarantined).toMatchObject({ state: "quarantined", quarantine_reason: "checksum mismatch" });
      expect(artifacts.getActiveByChecksum("b".repeat(64))).toBeNull();
      expect(artifacts.listLinks("artifact-1")).toHaveLength(1);

      temporary.connection.prepare(
        "UPDATE analysis_versions SET status = 'published', published_at = ? WHERE id = ?",
      ).run(["2026-07-02T00:00:00.000Z", "analysis-1"]);
      expectRepositoryCode(() => sources.appendAttempt({
        schema_version: "1.0",
        id: "attempt-late",
        source_id: "source-1",
        operation_id: "operation-late",
        started_at: "2026-07-02T00:00:01.000Z",
        duration_ms: 1,
        result: "timeout",
        failure: {
          category: "timeout",
          http_status: null,
          code: null,
          message: "late",
          retryable: true,
        },
        artifact_id: null,
      }), "analysis_immutable");
      expect(sources.listAttempts("source-1")).toHaveLength(2);
    } finally {
      temporary.close();
    }
  });

  it("uses caller-owned transaction contexts and rolls back the whole aggregate", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-core-repository-rollback" });
    try {
      runCatalogMigrations(temporary.connection);
      const repository = new AnalysisRepository(temporary.connection);

      expect(() => temporary.connection.transaction("immediate", (transaction) => {
        repository.save(analysisAggregate("analysis-rollback"), transaction);
        expect(repository.getById("analysis-rollback", transaction)?.entities).toHaveLength(1);
        throw new Error("abort aggregate transaction");
      })).toThrow("abort aggregate transaction");

      expect(repository.getById("analysis-rollback")).toBeNull();
      expect(temporary.connection.prepare(
        "SELECT COUNT(*) AS count FROM identification_inputs WHERE analysis_version_id = ?",
      ).get(["analysis-rollback"])).toMatchObject({ count: 0 });
      expect(temporary.connection.prepare(
        "SELECT COUNT(*) AS count FROM entities WHERE analysis_version_id = ?",
      ).get(["analysis-rollback"])).toMatchObject({ count: 0 });
    } finally {
      temporary.close();
    }
  });

  it("keeps failed artifact metadata inactive and rejects unsafe reactivation", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-artifact-failure" });
    try {
      runCatalogMigrations(temporary.connection);
      const repository = new ArtifactMetadataRepository(temporary.connection);
      repository.save({
        schema_version: "1.0",
        id: "artifact-failed",
        sha256: "c".repeat(64),
        byte_size: 0,
        media_type: "application/octet-stream",
        store_key: "pending/failed",
        state: "pending",
        created_at: CREATED_AT,
        quarantine_reason: null,
      });

      expect(repository.markFailed("artifact-failed").state).toBe("failed");
      expectRepositoryCode(() => repository.activate("artifact-failed"), "invalid_artifact_transition");
      expect(repository.getActiveByChecksum("c".repeat(64))).toBeNull();
    } finally {
      temporary.close();
    }
  });
});
