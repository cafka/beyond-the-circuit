import type {
  ApplicabilityScope,
  ContradictionRecord,
  EvidenceRecord,
  SourceRecord,
  TechnicalAttribute,
} from "@btc/shared";
import {
  EducationalCardCompiler,
  type EducationalCardCompilationInput,
} from "../src/catalog/domain";

const SCOPE: ApplicabilityScope = {
  manufacturer: "Example Devices",
  family: "Orbit",
  commercial_model: "Orbit Board",
  physical_variant: null,
  sku: null,
  pcb_revision: "A2",
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

function source(id: string, official = true): SourceRecord {
  return {
    schema_version: "1.0",
    id,
    analysis_version_id: "analysis-1",
    publisher: official ? "Example Devices" : "Independent Lab",
    official,
    locator: `https://example.test/${id}`,
    resource_kind: "product_page",
    publication_date: null,
    applicability: SCOPE,
    created_at: "2026-12-03T12:00:00.000Z",
    accessed_at: "2026-12-03T12:00:00.000Z",
    retrieval_result: "ok",
  };
}

function evidence(
  id: string,
  attributeId: string,
  sourceId: string,
  value: unknown,
  pointer = "section 2 / table A",
): EvidenceRecord {
  return {
    schema_version: "1.0",
    id,
    attribute_id: attributeId,
    origin: "source",
    source_id: sourceId,
    artifact_id: `artifact-${id}`,
    polarity: "supports",
    source_pointer: pointer,
    applicability: SCOPE,
    observed_value: value,
  };
}

function attribute(
  id: string,
  path: TechnicalAttribute["path"],
  state: TechnicalAttribute["state"],
  value: TechnicalAttribute["value"],
  evidenceIds: string[] = [],
  unit: TechnicalAttribute["unit"] = null,
): TechnicalAttribute {
  const valueType = typeof value === "number"
    ? "number"
    : typeof value === "boolean"
      ? "boolean"
      : Array.isArray(value)
        ? "string_list"
        : path === "dimensions.width"
          ? "number"
          : "string";
  return {
    schema_version: "1.0",
    id,
    entity_id: "component-1",
    path,
    value,
    value_type: valueType,
    unit,
    state,
    quality: state === "inferred" ? "derived" : state === "unknown" ? "unassessed" : "direct_exact",
    applicability: SCOPE,
    evidence_ids: evidenceIds,
    derivation: state === "inferred"
      ? { rule_id: "verified-function-copy", rule_version: "1.0", input_evidence_ids: evidenceIds }
      : null,
  };
}

function compile(overrides: Partial<EducationalCardCompilationInput> = {}) {
  return new EducationalCardCompiler().compile({
    schemaVersion: "1.0",
    cardId: "card-1",
    componentId: "component-1",
    componentName: "Orbit Controller OC-1",
    locale: "es",
    activeAttributes: [],
    evidenceRecords: [],
    sources: [],
    contradictions: [],
    ...overrides,
  });
}

describe("EducationalCardCompiler", () => {
  it("compiles bilingual official cards from the same active documented function", () => {
    const functionAttribute = attribute(
      "attribute-function",
      "component.function",
      "officially_verified",
      "Controls the USB-C PD interface",
      ["evidence-function"],
    );
    const input = {
      activeAttributes: [functionAttribute],
      evidenceRecords: [evidence(
        "evidence-function",
        functionAttribute.id,
        "source-official",
        functionAttribute.value,
        "datasheet §4.2",
      )],
      sources: [source("source-official")],
    };

    const spanish = compile(input);
    const english = compile({ ...input, cardId: "card-2", locale: "en" });

    expect(spanish.sections.officially_verified[0]).toMatchObject({
      text: "Función documentada: Controls the USB-C PD interface.",
      applicability: SCOPE,
      evidence_links: [{
        evidence_id: "evidence-function",
        source_id: "source-official",
        artifact_id: "artifact-evidence-function",
        source_pointer: "datasheet §4.2",
        applicability: SCOPE,
      }],
    });
    expect(english.sections.officially_verified[0]?.text)
      .toBe("Documented function: Controls the USB-C PD interface.");
    expect(spanish.source_links).toEqual([{
      source_id: "source-official",
      label: "Example Devices",
      locator: "https://example.test/source-official",
      applicability: SCOPE,
    }]);
  });

  it("labels inferred claims without presenting them as official", () => {
    const inferredAttribute = attribute(
      "attribute-inferred",
      "component.function",
      "inferred",
      "Routes the documented signal",
      ["evidence-input"],
    );
    const projection = compile({
      locale: "en",
      activeAttributes: [inferredAttribute],
      evidenceRecords: [evidence("evidence-input", "attribute-input", "source-official", "signal route")],
      sources: [source("source-official")],
    });

    expect(projection.sections.inferred[0]?.text)
      .toBe("Inferred: Documented function: Routes the documented signal.");
    expect(projection.sections.officially_verified).toEqual([]);
    expect(projection.card.claim_ids).toEqual(["attribute-inferred"]);
  });

  it("partitions contradictions and unknowns without turning either into claim text", () => {
    const contradicted = attribute(
      "attribute-contradicted",
      "component.function",
      "contradicted",
      null,
      ["evidence-a", "evidence-b"],
    );
    const unknown = attribute("attribute-unknown", "component.part_number", "unknown", null);
    const contradiction: ContradictionRecord = {
      schema_version: "1.0",
      id: "contradiction-1",
      analysis_version_id: "analysis-1",
      status: "unresolved",
      affected_path: "component.function",
      affected_attribute_ids: [contradicted.id],
      claim_evidence_ids: ["evidence-a", "evidence-b"],
      applicability: SCOPE,
      created_at: "2026-12-03T12:00:00.000Z",
      resolution_history: [],
    };
    const projection = compile({
      activeAttributes: [contradicted, unknown],
      evidenceRecords: [
        evidence("evidence-a", contradicted.id, "source-a", "Function A"),
        evidence("evidence-b", contradicted.id, "source-b", "Function B"),
      ],
      sources: [source("source-a"), source("source-b", false)],
      contradictions: [contradiction],
    });

    expect(projection.card.claim_ids).toEqual([]);
    expect(projection.sections.contradictions).toHaveLength(1);
    expect(projection.sections.contradictions[0]).toMatchObject({
      contradiction_id: "contradiction-1",
      applicability: SCOPE,
      evidence_ids: ["evidence-a", "evidence-b"],
    });
    expect(projection.sections.unknowns).toEqual([expect.objectContaining({
      attribute_id: "attribute-unknown",
      description: "Sin datos documentados: Número de pieza.",
      applicability: SCOPE,
    })]);
    expect(projection.card.summary).toContain("Cobertura parcial");
  });

  it("preserves protected names, identifiers, numeric values, and units exactly", () => {
    const partNumber = attribute(
      "attribute-part",
      "component.part_number",
      "officially_verified",
      "RP1™-A2 / PCIe 2.0",
      ["evidence-part"],
    );
    const width = attribute(
      "attribute-width",
      "dimensions.width",
      "officially_verified",
      2.54,
      ["evidence-width"],
      "mm",
    );
    const projection = compile({
      componentName: "RP1™ / USB-C",
      locale: "en",
      activeAttributes: [partNumber, width],
      evidenceRecords: [
        evidence("evidence-part", partNumber.id, "source-official", partNumber.value),
        evidence("evidence-width", width.id, "source-official", width.value),
      ],
      sources: [source("source-official")],
    });

    expect(projection.card.title).toBe("RP1™ / USB-C");
    const texts = projection.sections.officially_verified.map((claim) => claim.text);
    expect(texts).toContain("Part number: RP1™-A2 / PCIe 2.0.");
    expect(texts).toContain("Width: 2.54 mm.");
  });

  it("produces an explicit partial card when no active evidence is available", () => {
    const projection = compile({ locale: "en", coverageIsPartial: true });

    expect(projection.card.summary)
      .toBe("Partial coverage: no supported active technical claims are available for this component.");
    expect(projection.card.claim_ids).toEqual([]);
    expect(projection.card.source_ids).toEqual([]);
    expect(projection.sections).toEqual({
      officially_verified: [],
      nonofficially_supported: [],
      inferred: [],
      contradictions: [],
      unknowns: [],
    });
  });
});
