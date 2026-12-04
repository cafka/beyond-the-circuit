import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ApplicabilityScope, IdentificationResult } from "@btc/shared";
import { describe, expect, it } from "vitest";
import { AnalysisIngestor, type IngestionIdKind } from "../src/catalog/application/analysisIngestor";
import {
  IdentityVerifier,
  normalizeIdentityForComparison,
  type IdentitySourceAssertion,
} from "../src/catalog/application/identityVerifier";
import {
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";

const FIXTURE_PATH = fileURLToPath(new URL(
  "../../../.kiro/specs/board-documentation-3d-catalog/inputs/raspberry-pi-5-identification-result.v1.json",
  import.meta.url,
));
const NOW = "2026-12-03T00:00:00.000Z";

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

async function fixture(): Promise<IdentificationResult> {
  return JSON.parse(await readFile(FIXTURE_PATH, "utf8")) as IdentificationResult;
}

function deterministicIds(): (kind: IngestionIdKind) => string {
  let next = 1;
  return (kind) => `${kind}-${next++}`;
}

function withIngested<T>(input: IdentificationResult, run: (ingested: ReturnType<AnalysisIngestor["ingest"]>) => T): T {
  const temporary = createTemporaryCatalogDatabase({ prefix: "btc-identity-verifier" });
  try {
    runCatalogMigrations(temporary.connection);
    const ingested = new AnalysisIngestor(temporary.connection, {
      now: () => NOW,
      nextId: deterministicIds(),
    }).ingest(input);
    return run(ingested);
  } finally {
    temporary.close();
  }
}

function assertion(
  value: Omit<IdentitySourceAssertion, "applicability"> & { applicability?: Partial<ApplicabilityScope> },
): IdentitySourceAssertion {
  return {
    ...value,
    applicability: { ...EMPTY_SCOPE, ...value.applicability },
  };
}

function dimension(
  result: ReturnType<IdentityVerifier["verify"]>,
  name: string,
) {
  const found = result.dimensions.find((candidate) => candidate.dimension === name);
  if (found === undefined) throw new Error(`Missing identity dimension ${name}`);
  return found;
}

describe("IdentityVerifier", () => {
  it("turns the existing ingestor output into a seven-dimension provisional planner scope", async () => {
    const input = await fixture();
    const before = JSON.stringify(input);

    const verified = withIngested(input, (ingested) => new IdentityVerifier().verify(ingested));

    expect(JSON.stringify(input)).toBe(before);
    expect(verified).toMatchObject({
      schema_version: "1.0",
      rules_version: "identity-verification/1.0",
      verification: "provisional",
      contradictions: [],
      decisive_contradictions: [],
      accessories: [],
    });
    expect(verified.dimensions.map((item) => item.dimension)).toEqual([
      "manufacturer",
      "family",
      "commercial_model",
      "physical_variant",
      "sku",
      "pcb_revision",
      "software_identifier",
    ]);
    expect(dimension(verified, "manufacturer")).toMatchObject({
      value: "Raspberry Pi",
      comparison_value: "raspberry pi",
      state: "model_asserted",
    });
    expect(dimension(verified, "commercial_model")).toMatchObject({
      value: "Raspberry Pi 5",
      state: "model_asserted",
    });
    expect(verified.unknown_dimensions).toEqual([
      "physical_variant",
      "sku",
      "pcb_revision",
      "software_identifier",
    ]);
    expect(verified.applicability).toMatchObject({
      manufacturer: "Raspberry Pi",
      family: "Raspberry Pi",
      commercial_model: "Raspberry Pi 5",
      physical_variant: null,
      sku: null,
      pcb_revision: null,
      software_identifier: null,
    });
  });

  it("compares configured separators without rewriting source spelling and keeps official and non-official support distinct", async () => {
    const input = await fixture();
    const assertions = [
      assertion({
        id: "official-product",
        source_id: "source-official",
        official: true,
        entity_kind: "board",
        dimensions: {
          manufacturer: "RASPBERRY_PI",
          family: "Raspberry-Pi",
          commercial_model: "Raspberry_Pi_5",
        },
        applicability: {
          manufacturer: "Raspberry Pi",
          commercial_model: "Raspberry-Pi-5",
        },
      }),
      assertion({
        id: "community-variant",
        source_id: "source-community",
        official: false,
        entity_kind: "board",
        dimensions: { physical_variant: "Memory 8GB" },
        applicability: {
          manufacturer: "raspberry_pi",
          commercial_model: "Raspberry Pi 5",
        },
      }),
    ] satisfies IdentitySourceAssertion[];

    const results = withIngested(input, (ingested) => ({
      verified: new IdentityVerifier().verify(ingested, assertions),
      officialOnly: new IdentityVerifier().verify(ingested, [assertions[0]!]),
    }));
    const verified = results.verified;

    expect(results.officialOnly.verification).toBe("verified");
    expect(verified.verification).toBe("provisional");
    expect(dimension(verified, "manufacturer")).toMatchObject({
      value: "RASPBERRY_PI",
      comparison_value: "raspberry pi",
      state: "officially_verified",
    });
    expect(dimension(verified, "commercial_model")).toMatchObject({
      value: "Raspberry_Pi_5",
      comparison_value: "raspberry pi 5",
      state: "officially_verified",
    });
    expect(dimension(verified, "physical_variant")).toMatchObject({
      value: "Memory 8GB",
      state: "nonofficially_supported",
    });
    expect(verified.verified_dimensions).toEqual(["manufacturer", "family", "commercial_model"]);
    expect(verified.provisional_dimensions).toEqual(["physical_variant"]);
    expect(normalizeIdentityForComparison("Control-Board 5")).toBe("control board 5");
    expect(normalizeIdentityForComparison("Control Board 4")).not.toBe(
      normalizeIdentityForComparison("Control-Board 5"),
    );
  });

  it("reports a generic numeric near-match as a decisive contradiction rather than an unknown", async () => {
    const input = await fixture();
    input.identidad = {
      fabricante: "Acme Labs",
      familia: "Orbit",
      modelo_comercial: "Control-Board 5",
      variante_fisica: null,
      sku: null,
      revision_hardware: null,
    };

    const assertions = [assertion({
      id: "official-near-match",
      source_id: "source-near-match",
      official: true,
      entity_kind: "board",
      dimensions: { commercial_model: "Control Board 4" },
      applicability: { manufacturer: "ACME_LABS", family: "orbit" },
    })];

    const verified = withIngested(input, (ingested) => new IdentityVerifier().verify(ingested, assertions));

    expect(dimension(verified, "commercial_model")).toMatchObject({
      value: null,
      comparison_value: null,
      state: "contradicted",
    });
    expect(verified.unknown_dimensions).not.toContain("commercial_model");
    expect(verified.decisive_contradictions).toEqual([
      expect.objectContaining({
        dimension: "commercial_model",
        decisive: true,
        kind: "incompatible_values",
      }),
    ]);
    expect(verified.verification).toBe("provisional");
  });

  it("keeps accessory identity assertions outside board scope", async () => {
    const input = await fixture();
    input.identidad = {
      fabricante: null,
      familia: null,
      modelo_comercial: null,
      variante_fisica: null,
      sku: null,
      revision_hardware: null,
    };
    input.accesorios = [{
      nombre: "Control Board 9 enclosure",
      procedencias: [{ modelo: "fixture-model", imagen_id: "fixture-image" }],
    }];

    const accessoryAssertion = assertion({
      id: "accessory-label",
      source_id: "source-accessory",
      official: true,
      entity_kind: "accessory",
      dimensions: {
        manufacturer: "Acme Labs",
        commercial_model: "Control Board 9",
        sku: "CB9-CASE",
      },
    });

    const verified = withIngested(input, (ingested) => new IdentityVerifier().verify(ingested, [accessoryAssertion]));

    expect(verified.excluded_accessory_assertion_ids).toEqual(["accessory-label"]);
    expect(verified.accessories).toEqual([
      expect.objectContaining({ label: "Control Board 9 enclosure" }),
    ]);
    expect(dimension(verified, "manufacturer").state).toBe("unknown");
    expect(dimension(verified, "commercial_model").state).toBe("unknown");
    expect(dimension(verified, "sku").state).toBe("unknown");
    expect(verified.contradictions).toEqual([]);
    expect(verified.verification).toBe("provisional");
  });
});

describe("IdentityVerifier manufacturer-aware model comparison", () => {
  async function verifyWith(modelAsserted: string, officialModel: string) {
    const base = await fixture();
    const input: IdentificationResult = {
      ...base,
      identidad: {
        fabricante: "Acme", familia: null, modelo_comercial: modelAsserted,
        variante_fisica: null, sku: null, revision_hardware: null,
      },
      contradicciones: [],
      posible_cambio_de_placa: false,
    };
    return withIngested(input, (ingested) => new IdentityVerifier().verify(ingested, [assertion({
      id: "official-1",
      source_id: "source-1",
      official: true,
      entity_kind: "board",
      dimensions: { commercial_model: officialModel },
    })]));
  }

  it("treats a model with and without the manufacturer prefix as equivalent and shows the fuller form", async () => {
    const verified = await verifyWith("Acme Uno R3", "Uno R3");
    expect(verified.contradictions).toEqual([]);
    expect(dimension(verified, "commercial_model").value).toBe("Acme Uno R3");
    expect(dimension(verified, "commercial_model").state).toBe("officially_verified");
  });

  it("also matches when the unqualified form comes from the model and the qualified from the source", async () => {
    const verified = await verifyWith("Uno R3", "Acme Uno R3");
    expect(verified.decisive_contradictions).toEqual([]);
    expect(dimension(verified, "commercial_model").value).toBe("Acme Uno R3");
  });

  it("keeps revision and variant tokens as contradictions", async () => {
    for (const [asserted, official] of [["Acme Uno R3", "Uno R4"], ["Acme Uno R3 SMD", "Uno R3 DIP"]] as const) {
      const verified = await verifyWith(asserted, official);
      expect(verified.decisive_contradictions).toEqual([
        expect.objectContaining({ dimension: "commercial_model", kind: "incompatible_values" }),
      ]);
    }
  });
});
