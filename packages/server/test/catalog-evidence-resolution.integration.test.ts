import { describe, expect, it } from "vitest";
import type { ApplicabilityScope, SourceRecord } from "@btc/shared";
import {
  EvidenceResolutionService,
  type EvidenceResolutionServiceOptions,
  type EvidenceServiceIdKind,
} from "../src/catalog/application";
import {
  AnalysisRepository,
  SourceRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type AnalysisAggregate,
} from "../src/catalog/infrastructure/sqlite";

const NOW = "2026-12-03T12:00:00.000Z";
const EMPTY_SCOPE: ApplicabilityScope = {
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

function scope(pcbRevision: string | null = null): ApplicabilityScope {
  return { ...EMPTY_SCOPE, pcb_revision: pcbRevision };
}

function analysisAggregate(id: string): AnalysisAggregate {
  return {
    analysis: {
      schema_version: "1.0",
      id,
      catalog_entry_id: null,
      predecessor_id: null,
      rules_version: "test-rules/1.0",
      status: "draft",
      identification_snapshot_id: `snapshot-${id}`,
      created_at: NOW,
      published_at: null,
      supersede_reason: null,
    },
    identificationInput: {
      schema_version: "1.0",
      id: `snapshot-${id}`,
      analysis_version_id: id,
      identification_schema_version: "1.0",
      payload: { schema_version: "1.0", fixture: id },
      payload_sha256: "a".repeat(64),
      captured_at: NOW,
    },
    entities: [{
      schema_version: "1.0",
      id: `board-${id}`,
      analysis_version_id: id,
      kind: "board",
      parent_id: null,
      stable_key: "board",
      label: null,
    }],
  };
}

function ids(): (kind: EvidenceServiceIdKind) => string {
  let next = 1;
  return (kind) => `${kind}-${next++}`;
}

function source(
  analysisId: string,
  id: string,
  official: boolean,
  applicability: ApplicabilityScope = EMPTY_SCOPE,
): SourceRecord {
  return {
    schema_version: "1.0",
    id,
    analysis_version_id: analysisId,
    publisher: official ? "Official manufacturer" : "Independent reference",
    official,
    locator: `https://example.test/${id}`,
    resource_kind: "mechanical",
    publication_date: null,
    applicability,
    created_at: NOW,
    accessed_at: NOW,
    retrieval_result: "ok",
  };
}

function withCatalog(
  name: string,
  run: (context: {
    analysisId: string;
    boardId: string;
    sources: SourceRepository;
    service: EvidenceResolutionService;
  }) => void,
  inferenceRules: EvidenceResolutionServiceOptions["inferenceRules"] = [],
): void {
  const temporary = createTemporaryCatalogDatabase({ prefix: name });
  try {
    runCatalogMigrations(temporary.connection);
    const analysisId = `analysis-${name}`;
    new AnalysisRepository(temporary.connection).save(analysisAggregate(analysisId));
    run({
      analysisId,
      boardId: `board-${analysisId}`,
      sources: new SourceRepository(temporary.connection),
      service: new EvidenceResolutionService(temporary.connection, {
        now: () => NOW,
        nextId: ids(),
        inferenceRules,
      }),
    });
  } finally {
    temporary.close();
  }
}

describe("EvidenceNormalizer and EvidenceResolver integration", () => {
  it("keeps a model assertion while an applicable official finding becomes the eligible active view", () => {
    withCatalog("evidence-official-model", ({ analysisId, boardId, sources, service }) => {
      const target = { entityId: boardId, path: "dimensions.width" as const, applicability: EMPTY_SCOPE };
      service.appendFindingAndResolve({
        kind: "model_assertion",
        analysisVersionId: analysisId,
        entityId: boardId,
        path: target.path,
        value: 80,
        applicability: EMPTY_SCOPE,
        sourcePointer: "visual assertion",
        artifactId: null,
      }, [target]);
      sources.save(source(analysisId, "source-official", true));

      const resolved = service.appendFindingAndResolve({
        kind: "documented_finding",
        analysisVersionId: analysisId,
        entityId: boardId,
        path: target.path,
        value: 85,
        applicability: EMPTY_SCOPE,
        sourcePointer: "mechanical drawing dimension A",
        artifactId: null,
        sourceId: "source-official",
      }, [target]);

      expect(resolved.claims).toHaveLength(1);
      expect(resolved.claims[0]?.attribute).toMatchObject({
        value: 85,
        state: "officially_verified",
      });
      expect(resolved.claims[0]?.evidenceRecords).toEqual(expect.arrayContaining([
        expect.objectContaining({
          origin: "model_assertion",
          source_id: null,
          observed_value: 80,
        }),
        expect.objectContaining({
          origin: "source",
          source_id: "source-official",
          observed_value: 85,
        }),
      ]));
      expect(resolved.activeAttributes).toEqual([
        expect.objectContaining({ value: 85, state: "officially_verified" }),
      ]);
      expect(resolved.geometryEligibleAttributes).toHaveLength(1);
      expect(resolved.cardEligibleAttributes).toHaveLength(1);
      expect(resolved.contradictions).toEqual([
        expect.objectContaining({
          status: "resolved",
          resolution_history: [expect.objectContaining({
            resolving_evidence_id: expect.stringMatching(/^evidence-/),
            resolver: "EvidenceResolver/evidence-resolution/1.0",
          })],
        }),
      ]);
    });
  });

  it("does not create a contradiction between findings scoped to different PCB revisions", () => {
    withCatalog("evidence-scoped", ({ analysisId, boardId, sources, service }) => {
      sources.save(source(analysisId, "source-rev-a", true, scope("A")));
      sources.save(source(analysisId, "source-rev-b", true, scope("B")));
      const targetA = { entityId: boardId, path: "dimensions.width" as const, applicability: scope("A") };
      const targetB = { entityId: boardId, path: "dimensions.width" as const, applicability: scope("B") };

      service.appendFindingAndResolve({
        kind: "documented_finding",
        analysisVersionId: analysisId,
        entityId: boardId,
        path: "dimensions.width",
        value: 85,
        applicability: scope("A"),
        sourcePointer: "revision A drawing",
        artifactId: null,
        sourceId: "source-rev-a",
      }, [targetA]);
      service.appendFindingAndResolve({
        kind: "documented_finding",
        analysisVersionId: analysisId,
        entityId: boardId,
        path: "dimensions.width",
        value: 90,
        applicability: scope("B"),
        sourcePointer: "revision B drawing",
        artifactId: null,
        sourceId: "source-rev-b",
      }, [targetB]);

      const resolved = service.resolve(analysisId, [targetA, targetB]);
      expect(resolved.activeAttributes.map((attribute) => attribute.value)).toEqual([85, 90]);
      expect(resolved.activeAttributes.every((attribute) => attribute.state === "officially_verified")).toBe(true);
      expect(resolved.contradictions).toEqual([]);
    });
  });

  it("exposes explicit unknowns and derives only from documented source inputs with rule provenance", () => {
    withCatalog("evidence-unknown-inference", ({ analysisId, boardId, sources, service }) => {
      const target = { entityId: boardId, path: "dimensions.length" as const, applicability: EMPTY_SCOPE };
      expect(service.resolve(analysisId, [target]).activeAttributes).toEqual([
        expect.objectContaining({ value: null, state: "unknown", evidence_ids: [] }),
      ]);

      service.appendFindingAndResolve({
        kind: "model_assertion",
        analysisVersionId: analysisId,
        entityId: boardId,
        path: "dimensions.width",
        value: 42,
        applicability: EMPTY_SCOPE,
        sourcePointer: "model estimate",
        artifactId: null,
      }, [target]);
      expect(service.resolve(analysisId, [target]).activeAttributes[0]).toMatchObject({
        value: null,
        state: "unknown",
      });

      sources.save(source(analysisId, "source-dimension", true));
      const inferred = service.appendFindingAndResolve({
        kind: "documented_finding",
        analysisVersionId: analysisId,
        entityId: boardId,
        path: "dimensions.width",
        value: 42,
        applicability: EMPTY_SCOPE,
        sourcePointer: "square board side",
        artifactId: null,
        sourceId: "source-dimension",
      }, [target]);
      expect(inferred.activeAttributes[0]).toMatchObject({
        value: 42,
        state: "inferred",
        derivation: {
          rule_id: "square-board-equal-sides",
          rule_version: "1.0",
          input_evidence_ids: [expect.stringMatching(/^evidence-/)],
        },
      });
      expect(inferred.geometryEligibleAttributes).toHaveLength(1);
    }, [{
      id: "square-board-equal-sides",
      version: "1.0",
      documentation: "For an explicitly documented square outline, length equals width.",
      outputPath: "dimensions.length",
      inputPaths: ["dimensions.width"],
      operation: "copy",
    }]);
  });

  it("keeps unresolved conflicts ineligible, then appends one resolution without deleting claims", () => {
    withCatalog("evidence-append-only", ({ analysisId, boardId, sources, service }) => {
      sources.save(source(analysisId, "source-community-a", false));
      sources.save(source(analysisId, "source-community-b", false));
      sources.save(source(analysisId, "source-official-final", true));
      const target = { entityId: boardId, path: "dimensions.width" as const, applicability: EMPTY_SCOPE };
      const finding = (sourceId: string, value: number) => ({
        kind: "documented_finding" as const,
        analysisVersionId: analysisId,
        entityId: boardId,
        path: "dimensions.width" as const,
        value,
        applicability: EMPTY_SCOPE,
        sourcePointer: `${sourceId} dimension`,
        artifactId: null,
        sourceId,
      });

      service.appendFindingAndResolve(finding("source-community-a", 85), [target]);
      const conflicted = service.appendFindingAndResolve(finding("source-community-b", 90), [target]);
      expect(conflicted.activeAttributes[0]).toMatchObject({ value: null, state: "contradicted" });
      expect(conflicted.geometryEligibleAttributes).toEqual([]);
      expect(conflicted.cardEligibleAttributes).toEqual([]);
      expect(conflicted.contradictions).toEqual([
        expect.objectContaining({ status: "unresolved", resolution_history: [] }),
      ]);
      const contradictionId = conflicted.contradictions[0]!.id;

      const resolved = service.appendFindingAndResolve(finding("source-official-final", 85), [target]);
      expect(resolved.claims).toHaveLength(1);
      expect(resolved.claims[0]?.evidenceRecords).toHaveLength(3);
      expect(resolved.claims[0]?.evidenceRecords.map((record) => ({
        sourceId: record.source_id,
        value: record.observed_value,
      }))).toEqual(expect.arrayContaining([
        { sourceId: "source-community-a", value: 85 },
        { sourceId: "source-community-b", value: 90 },
        { sourceId: "source-official-final", value: 85 },
      ]));
      expect(resolved.activeAttributes).toHaveLength(1);
      expect(resolved.activeAttributes[0]).toMatchObject({ value: 85, state: "officially_verified" });
      expect(resolved.contradictions).toEqual([
        expect.objectContaining({
          id: contradictionId,
          status: "resolved",
          resolution_history: [expect.objectContaining({ resolver: "EvidenceResolver/evidence-resolution/1.0" })],
        }),
      ]);

      const repeated = service.resolve(analysisId, [target]);
      expect(repeated.claims).toHaveLength(1);
      expect(repeated.claims[0]?.evidenceRecords).toHaveLength(3);
      expect(repeated.contradictions[0]?.resolution_history).toHaveLength(1);
      expect(repeated.appendedResolutions).toEqual([]);
    });
  });
});
