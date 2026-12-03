import { describe, expect, it } from "vitest";
import {
  AnalysisVersionSchema,
  ApplicabilityScopeSchema,
  ArtifactRecordSchema,
  CATALOG_SCHEMA_VERSION,
  ContradictionRecordSchema,
  EntityRecordSchema,
  EvidenceRecordSchema,
  IdentificationInputSnapshotSchema,
  IdentityDimensionsSchema,
  IdentityRecordSchema,
  ProvenanceRecordSchema,
  ResourceAttemptSchema,
  SourceRecordSchema,
  SupportedIdentificationInputSnapshotSchema,
  TECHNICAL_ATTRIBUTE_PATH_REGISTRIES,
  TECHNICAL_UNIT_REGISTRIES,
  TechnicalAttributeSchema,
} from "../src";

const now = "2026-12-03T12:00:00.000Z";
const sha256 = "a".repeat(64);
const applicability = {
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

const supportedIdentification = {
  schema_version: "1.0",
  id: "identification-1",
  ronda: 1,
  rondas_maximas: 2,
  rondas_agotadas: false,
  idioma: "es" as const,
  estado: "provisional" as const,
  motivos_parciales: [],
  identidad: {
    fabricante: "Raspberry Pi",
    familia: "Raspberry Pi",
    modelo_comercial: "Raspberry Pi 5",
    variante_fisica: null,
    sku: null,
    revision_hardware: null,
  },
  candidatos: [{
    id: "candidate-1",
    atributos: {
      fabricante: "Raspberry Pi",
      familia: "Raspberry Pi",
      modelo_comercial: "Raspberry Pi 5",
      variante_fisica: null,
      sku: null,
      revision_hardware: null,
    },
    origen: "afirmada_por_modelo" as const,
    fuentes: [{ valor: "Raspberry Pi 5", modelo: "model-a", imagen_id: "image-1", ronda: 1 }],
  }],
  candidatos_descartados: [{
    candidato: {
      id: "candidate-2",
      atributos: {
        fabricante: "Raspberry Pi",
        familia: "Raspberry Pi",
        modelo_comercial: "Raspberry Pi 4",
        variante_fisica: null,
        sku: null,
        revision_hardware: null,
      },
      origen: "afirmada_por_modelo" as const,
      fuentes: [{ valor: "Raspberry Pi 4", modelo: "model-b", imagen_id: "image-1", ronda: 1 }],
    },
    motivo: "contradicted by visible layout",
  }],
  observaciones: [],
  evidencias: [{
    rasgo: "visible model marking",
    ubicacion: "front",
    procedencias: [{ modelo: "model-a", imagen_id: "image-1" }],
    origen: "afirmada_por_modelo" as const,
  }],
  accesorios: [{
    nombre: "cooler",
    procedencias: [{ modelo: "model-a", imagen_id: "image-1" }],
  }],
  posible_cambio_de_placa: false,
  datos_pendientes: ["revision_hardware"],
  hallazgos: [],
  contradicciones: [{
    id: "visual-contradiction-1",
    atributo: "modelo_comercial" as const,
    tipo: "entre_modelos" as const,
    valores: [
      { valor: "Raspberry Pi 5", modelo: "model-a", imagen_id: "image-1", ronda: 1 },
      { valor: "Raspberry Pi 4", modelo: "model-b", imagen_id: "image-1", ronda: 1 },
    ],
    nivel: "identidad" as const,
    estado: "pendiente" as const,
  }],
  arbitraje: null,
  advertencias_imagen: [],
  advertencias_validacion: [],
  evidencia_solicitada: null,
  consultas: [],
};

const unknownWidth = {
  schema_version: CATALOG_SCHEMA_VERSION,
  id: "attribute-width",
  entity_id: "board-1",
  path: "dimensions.width" as const,
  value: null,
  value_type: "number" as const,
  unit: "mm" as const,
  state: "unknown" as const,
  quality: "unassessed" as const,
  applicability,
  evidence_ids: [],
  derivation: null,
};

describe("catalog evidence and identity contracts", () => {
  it("uses strict explicit-null applicability and keeps every identity dimension distinct", () => {
    expect(ApplicabilityScopeSchema.parse(applicability)).toEqual(applicability);
    expect(ApplicabilityScopeSchema.safeParse({ ...applicability, revision: null }).success).toBe(false);

    const dimensions = {
      manufacturer: "Maker",
      family: "Family",
      commercial_model: "Model",
      physical_variant: "Variant",
      sku: "SKU",
      pcb_revision: "1.2",
      software_identifier: "software-id",
    };
    expect(IdentityDimensionsSchema.parse(dimensions)).toEqual(dimensions);
    expect(IdentityRecordSchema.safeParse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "identity-1",
      board_entity_id: "board-1",
      dimensions,
      applicability,
      attribute_ids: [],
    }).success).toBe(true);

    expect(EntityRecordSchema.parse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "accessory-1",
      analysis_version_id: "analysis-1",
      kind: "accessory",
      parent_id: null,
      stable_key: "cooler",
      label: "Cooler",
    }).kind).toBe("accessory");
  });

  it("uses versioned path and unit registries and enforces canonical attribute shapes", () => {
    expect(TECHNICAL_ATTRIBUTE_PATH_REGISTRIES[CATALOG_SCHEMA_VERSION]["dimensions.width"].canonical_unit).toBe("mm");
    expect(TECHNICAL_UNIT_REGISTRIES[CATALOG_SCHEMA_VERSION]).toContain("mm");
    expect(TechnicalAttributeSchema.parse(unknownWidth)).toEqual(unknownWidth);
    expect(TechnicalAttributeSchema.safeParse({ ...unknownWidth, path: "board.special_case" }).success).toBe(false);
    expect(TechnicalAttributeSchema.safeParse({ ...unknownWidth, unit: null }).success).toBe(false);
    expect(TechnicalAttributeSchema.safeParse({ ...unknownWidth, value: 85 }).success).toBe(false);
    expect(TechnicalAttributeSchema.safeParse({ ...unknownWidth, state: "inferred", value: 85 }).success).toBe(false);
    expect(TechnicalAttributeSchema.safeParse({
      ...unknownWidth,
      state: "inferred",
      value: 85,
      quality: "derived",
      evidence_ids: ["evidence-1"],
      derivation: { rule_id: "sum", rule_version: "1", input_evidence_ids: ["evidence-1"] },
    }).success).toBe(true);
  });

  it("preserves model assertions without promoting them to documentation sources", () => {
    const modelAssertion = {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "evidence-1",
      attribute_id: "attribute-model",
      origin: "model_assertion" as const,
      source_id: null,
      artifact_id: null,
      polarity: "supports" as const,
      source_pointer: null,
      applicability,
      observed_value: "Raspberry Pi 5",
    };
    expect(EvidenceRecordSchema.parse(modelAssertion)).toEqual(modelAssertion);
    expect(EvidenceRecordSchema.safeParse({ ...modelAssertion, source_id: "source-1" }).success).toBe(false);
    expect(EvidenceRecordSchema.safeParse({ ...modelAssertion, origin: "source" }).success).toBe(false);
  });

  it("requires both incompatible claims and append-only resolution details", () => {
    const contradiction = {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "contradiction-1",
      analysis_version_id: "analysis-1",
      status: "unresolved" as const,
      affected_path: "identity.commercial_model" as const,
      affected_attribute_ids: ["attribute-1"],
      claim_evidence_ids: ["evidence-1", "evidence-2"],
      applicability,
      created_at: now,
      resolution_history: [],
    };
    expect(ContradictionRecordSchema.safeParse(contradiction).success).toBe(true);
    expect(ContradictionRecordSchema.safeParse({ ...contradiction, claim_evidence_ids: ["evidence-1"] }).success).toBe(false);
    expect(ContradictionRecordSchema.safeParse({ ...contradiction, status: "resolved" }).success).toBe(false);
    expect(ContradictionRecordSchema.safeParse({
      ...contradiction,
      status: "resolved",
      resolution_history: [{
        rationale: "official revision note resolves the conflict",
        resolving_evidence_id: "evidence-3",
        resolver: "catalog-maintainer",
        resolved_at: now,
      }],
    }).success).toBe(true);
  });
});

describe("catalog source, artifact, and analysis contracts", () => {
  it("records exact source scope and retrieval failures", () => {
    expect(SourceRecordSchema.safeParse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "source-1",
      analysis_version_id: "analysis-1",
      publisher: "Board maker",
      official: true,
      locator: "https://example.test/board",
      resource_kind: "product_page",
      publication_date: null,
      applicability,
      created_at: now,
      accessed_at: now,
      retrieval_result: "timeout",
    }).success).toBe(true);

    const failedAttempt = {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "attempt-1",
      source_id: "source-1",
      operation_id: "operation-1",
      started_at: now,
      duration_ms: 500,
      result: "timeout" as const,
      failure: { category: "timeout" as const, http_status: null, code: "ETIMEDOUT", message: "Timed out", retryable: true },
      artifact_id: null,
    };
    expect(ResourceAttemptSchema.safeParse(failedAttempt).success).toBe(true);
    expect(ResourceAttemptSchema.safeParse({ ...failedAttempt, failure: null }).success).toBe(false);
  });

  it("keeps artifact metadata separate from bytes and validates provenance", () => {
    expect(ArtifactRecordSchema.safeParse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "artifact-1",
      sha256,
      byte_size: 42,
      media_type: "application/pdf",
      store_key: "opaque-key",
      state: "active",
      created_at: now,
      quarantine_reason: null,
    }).success).toBe(true);
    expect(ArtifactRecordSchema.safeParse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "artifact-1",
      sha256,
      byte_size: 42,
      media_type: "application/pdf",
      store_key: "opaque-key",
      state: "quarantined",
      created_at: now,
      quarantine_reason: null,
    }).success).toBe(false);

    expect(ProvenanceRecordSchema.safeParse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "provenance-1",
      analysis_version_id: "analysis-1",
      kind: "retrieval",
      source_ids: ["source-1"],
      source_locators: ["https://example.test/board.pdf"],
      resource_attempt_ids: ["attempt-1"],
      artifact_ids: ["artifact-1"],
      artifact_checksums: [sha256],
      transformations: [],
      adapters: [{ id: "adapter-1", version: "1.0" }],
      created_at: now,
    }).success).toBe(true);
  });

  it("validates immutable analysis publication metadata", () => {
    const draft = {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "analysis-1",
      catalog_entry_id: null,
      predecessor_id: null,
      rules_version: "1.0",
      status: "draft" as const,
      identification_snapshot_id: "snapshot-1",
      created_at: now,
      published_at: null,
      supersede_reason: null,
    };
    expect(AnalysisVersionSchema.safeParse(draft).success).toBe(true);
    expect(AnalysisVersionSchema.safeParse({ ...draft, status: "published" }).success).toBe(false);
    expect(AnalysisVersionSchema.safeParse({ ...draft, status: "published", published_at: now }).success).toBe(true);
  });
});

describe("unchanged identification input snapshots", () => {
  it("preserves candidates, discarded candidates, model assertions, accessories, contradictions, and state", () => {
    const snapshot = {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "snapshot-1",
      analysis_version_id: "analysis-1",
      identification_schema_version: "1.0" as const,
      payload: supportedIdentification,
      payload_sha256: sha256,
      captured_at: now,
    };
    const parsed = SupportedIdentificationInputSnapshotSchema.parse(snapshot);
    expect(parsed.payload).toEqual(supportedIdentification);
    expect(parsed.payload.estado).toBe("provisional");
    expect(parsed.payload.candidatos).toHaveLength(1);
    expect(parsed.payload.candidatos_descartados).toHaveLength(1);
    expect(parsed.payload.evidencias[0]?.origen).toBe("afirmada_por_modelo");
    expect(parsed.payload.accesorios[0]?.nombre).toBe("cooler");
    expect(parsed.payload.contradicciones).toHaveLength(1);
    expect(SupportedIdentificationInputSnapshotSchema.safeParse({
      ...snapshot,
      identification_schema_version: "1.0",
      payload: { ...supportedIdentification, schema_version: "2.0" },
    }).success).toBe(false);
  });

  it("retains an unsupported JSON payload unchanged for version-specific rejection", () => {
    const unsupportedPayload = {
      schema_version: "99.0",
      future_candidates: [{ id: "future-1", unknown: null }],
    };
    const parsed = IdentificationInputSnapshotSchema.parse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "snapshot-unsupported",
      analysis_version_id: null,
      identification_schema_version: "99.0",
      payload: unsupportedPayload,
      payload_sha256: sha256,
      captured_at: now,
    });
    expect(parsed.payload).toEqual(unsupportedPayload);
    expect(SupportedIdentificationInputSnapshotSchema.safeParse(parsed).success).toBe(false);
  });
});
