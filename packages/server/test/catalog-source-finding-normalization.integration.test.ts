import { describe, expect, it } from "vitest";
import type {
  ApplicabilityScope,
  ArtifactState,
  SourceFindings,
  TechnicalAttributePath,
  TechnicalAttributeValue,
  TechnicalUnit,
} from "@btc/shared";
import {
  SourceFindingNormalizationError,
  SourceFindingNormalizationService,
  type SourceFindingNormalizationIdKind,
} from "../src/catalog/application";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  ProvenanceRepository,
  SourceRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type AnalysisAggregate,
  type TemporaryCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";

const NOW = "2026-12-03T12:00:00.000Z";
const CHECKSUM = "a".repeat(64);
const STALE_CHECKSUM = "b".repeat(64);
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
      payload_sha256: "f".repeat(64),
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

function ids(): (kind: SourceFindingNormalizationIdKind) => string {
  let next = 1;
  return (kind) => `${kind}-normalized-${next++}`;
}

interface Harness {
  readonly database: TemporaryCatalogDatabase;
  readonly analysisId: string;
  readonly boardId: string;
  readonly sourceId: string;
  readonly artifactId: string;
  readonly adapter: SourceFindings["adapter"];
  readonly service: SourceFindingNormalizationService;
  close(): void;
}

function setup(options: {
  official?: boolean;
  artifactState?: ArtifactState;
  applicability?: ApplicabilityScope;
  name: string;
}): Harness {
  const database = createTemporaryCatalogDatabase({ prefix: options.name });
  runCatalogMigrations(database.connection);
  const analysisId = `analysis-${options.name}`;
  const boardId = `board-${analysisId}`;
  const sourceId = `source-${options.name}`;
  const artifactId = `artifact-${options.name}`;
  const applicability = options.applicability ?? EMPTY_SCOPE;
  const adapter = { id: `adapter-${options.name}`, version: "2.4.1" } as const;
  new AnalysisRepository(database.connection).save(analysisAggregate(analysisId));
  const sources = new SourceRepository(database.connection);
  sources.save({
    schema_version: "1.0",
    id: sourceId,
    analysis_version_id: analysisId,
    publisher: options.official === false ? "Independent Lab" : "Board Manufacturer",
    official: options.official !== false,
    locator: `https://source.example/${options.name}`,
    resource_kind: "mechanical",
    publication_date: null,
    applicability,
    created_at: NOW,
    accessed_at: null,
    retrieval_result: null,
  });
  const artifacts = new ArtifactMetadataRepository(database.connection);
  artifacts.save({
    schema_version: "1.0",
    id: artifactId,
    sha256: CHECKSUM,
    byte_size: 128,
    media_type: "application/pdf",
    store_key: `sha256/${CHECKSUM}`,
    state: options.artifactState ?? "active",
    created_at: NOW,
    quarantine_reason: null,
  });
  const attemptId = `attempt-${options.name}`;
  sources.recordAttempt({
    schema_version: "1.0",
    id: attemptId,
    source_id: sourceId,
    operation_id: `operation-${options.name}`,
    started_at: NOW,
    duration_ms: 10,
    result: "ok",
    failure: null,
    artifact_id: artifactId,
  });
  const provenanceId = `provenance-retrieval-${options.name}`;
  new ProvenanceRepository(database.connection).save({
    schema_version: "1.0",
    id: provenanceId,
    analysis_version_id: analysisId,
    kind: "retrieval",
    source_ids: [sourceId],
    source_locators: [`https://source.example/${options.name}`],
    resource_attempt_ids: [attemptId],
    artifact_ids: [artifactId],
    artifact_checksums: [CHECKSUM],
    transformations: [],
    adapters: [adapter],
    created_at: NOW,
  });
  artifacts.addLink({
    schema_version: "1.0",
    id: `artifact-link-${options.name}`,
    artifact_id: artifactId,
    analysis_version_id: analysisId,
    role: "source_resource",
    provenance_id: provenanceId,
  });
  return {
    database,
    analysisId,
    boardId,
    sourceId,
    artifactId,
    adapter,
    service: new SourceFindingNormalizationService(database.connection, {
      now: () => NOW,
      nextId: ids(),
    }),
    close: () => database.close(),
  };
}

function inspectedFindings(
  harness: Harness,
  options: {
    value: TechnicalAttributeValue;
    path: TechnicalAttributePath;
    sourceUnit: TechnicalUnit | null;
    sourcePointer: string;
    applicability?: ApplicabilityScope;
    checksum?: string;
  },
): SourceFindings {
  return {
    schema_version: "1.0",
    source_id: harness.sourceId,
    adapter: harness.adapter,
    artifact: {
      id: harness.artifactId,
      sha256: options.checksum ?? CHECKSUM,
      byte_size: 128,
      media_type: "application/pdf",
    },
    inspected_at: NOW,
    result: "ok",
    verification: "not_performed",
    unverified_findings: [{
      id: `finding-${harness.analysisId}`,
      entity_id: harness.boardId,
      path: options.path,
      observed_value: options.value,
      source_unit: options.sourceUnit,
      polarity: "supports",
      source_pointer: options.sourcePointer,
      applicability: options.applicability ?? EMPTY_SCOPE,
    }],
    warnings: [],
  };
}

describe("SourceFindingNormalizationService integration", () => {
  it("normalizes a valid official retrieval chain and returns downstream-eligible attributes", () => {
    const harness = setup({ name: "official-chain" });
    try {
      const result = harness.service.normalize(harness.analysisId, inspectedFindings(harness, {
        value: 85,
        path: "dimensions.width",
        sourceUnit: "mm",
        sourcePointer: "mechanical drawing page 3, dimension A",
      }));

      expect(result.geometryEligibleAttributes).toEqual([
        expect.objectContaining({ value: 85, unit: "mm", state: "officially_verified" }),
      ]);
      expect(result.cardEligibleAttributes).toEqual(result.geometryEligibleAttributes);
      expect(result.normalizationProvenance).toMatchObject({
        source_ids: [harness.sourceId],
        resource_attempt_ids: ["attempt-official-chain"],
        artifact_ids: [harness.artifactId],
        artifact_checksums: [CHECKSUM],
        adapters: [harness.adapter],
      });
    } finally {
      harness.close();
    }
  });

  it("preserves non-official classification and exact applicability", () => {
    const applicability = { ...EMPTY_SCOPE, pcb_revision: "Rev B" };
    const harness = setup({ name: "nonofficial-chain", official: false, applicability });
    try {
      const result = harness.service.normalize(harness.analysisId, inspectedFindings(harness, {
        value: 84.9,
        path: "dimensions.width",
        sourceUnit: "mm",
        sourcePointer: "measurement table row 4",
        applicability,
      }));

      expect(result.geometryEligibleAttributes).toEqual([
        expect.objectContaining({
          value: 84.9,
          state: "nonofficially_supported",
          applicability,
        }),
      ]);
      expect(result.source.official).toBe(false);
    } finally {
      harness.close();
    }
  });

  it("rejects stale checksums and inactive artifact integrity before persisting claims", () => {
    const stale = setup({ name: "stale-checksum" });
    const inactive = setup({ name: "inactive-artifact", artifactState: "pending" });
    try {
      expect(() => stale.service.normalize(stale.analysisId, inspectedFindings(stale, {
        value: 85,
        path: "dimensions.width",
        sourceUnit: "mm",
        sourcePointer: "page 1",
        checksum: STALE_CHECKSUM,
      }))).toThrowError(expect.objectContaining<Partial<SourceFindingNormalizationError>>({
        code: "artifact_checksum_mismatch",
      }));
      expect(() => inactive.service.normalize(inactive.analysisId, inspectedFindings(inactive, {
        value: 85,
        path: "dimensions.width",
        sourceUnit: "mm",
        sourcePointer: "page 1",
      }))).toThrowError(expect.objectContaining<Partial<SourceFindingNormalizationError>>({
        code: "artifact_inactive",
      }));
      expect(stale.database.connection.prepare("SELECT COUNT(*) AS count FROM evidence_records").get()).toEqual({ count: 0 });
      expect(inactive.database.connection.prepare("SELECT COUNT(*) AS count FROM evidence_records").get()).toEqual({ count: 0 });
    } finally {
      stale.close();
      inactive.close();
    }
  });

  it("preserves the source pointer and original inspected value in evidence and provenance", () => {
    const harness = setup({ name: "original-value" });
    const originalValue = "Raspberry Pi 5 — 8 GB";
    const sourcePointer = "product sheet §2 / exact heading";
    try {
      const result = harness.service.normalize(harness.analysisId, inspectedFindings(harness, {
        value: originalValue,
        path: "identity.commercial_model",
        sourceUnit: null,
        sourcePointer,
      }));

      expect(result.claims[0]?.evidenceRecords).toEqual([
        expect.objectContaining({
          source_id: harness.sourceId,
          artifact_id: harness.artifactId,
          source_pointer: sourcePointer,
          observed_value: originalValue,
        }),
      ]);
      expect(result.normalizationProvenance.transformations[0]?.parameters).toMatchObject({
        source_pointer: sourcePointer,
        original_value: originalValue,
      });
    } finally {
      harness.close();
    }
  });
});
