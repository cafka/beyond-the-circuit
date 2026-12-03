import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  ApplicabilityScope,
  ArtifactRecord,
  ResourceKind,
  SourceRecord,
} from "@btc/shared";
import { describe, expect, it } from "vitest";
import {
  DocumentationPlanner,
  type SourceCandidatePersistence,
} from "../src/catalog/application/documentationPlanner";
import type { PlannerIdentityScope } from "../src/catalog/application/identityVerifier";
import {
  ConfigurableOfficialPublisherAdapter,
  type DescriptorInspectionParser,
} from "../src/catalog/infrastructure/retrieval/adapters/officialPublisherAdapter";

const NOW = "2026-12-05T10:00:00.000Z";
const FIXTURE_ROOT = new URL("../../../fixtures/catalog/", import.meta.url);

function loadDescriptor(path: string): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL(path, FIXTURE_ROOT)), "utf8"));
}

function identityScope(applicability: ApplicabilityScope): PlannerIdentityScope {
  return {
    schema_version: "1.0",
    rules_version: "identity-verification/1.0",
    analysis_version_id: `analysis-${applicability.commercial_model ?? "unknown"}`,
    board_entity_id: `board-${applicability.commercial_model ?? "unknown"}`,
    verification: "provisional",
    applicability,
    dimensions: [],
    verified_dimensions: [],
    provisional_dimensions: ["manufacturer", "family", "commercial_model"],
    unknown_dimensions: ["physical_variant", "sku", "pcb_revision", "software_identifier"],
    contradictions: [],
    decisive_contradictions: [],
    accessories: [],
    excluded_accessory_assertion_ids: [],
    inapplicable_source_assertion_ids: [],
  };
}

class RecordingPersistence implements SourceCandidatePersistence {
  readonly records: SourceRecord[] = [];

  save(source: SourceRecord): SourceRecord {
    this.records.push(structuredClone(source));
    return source;
  }
}

async function executeOfficialPlan(
  descriptor: unknown,
  applicability: ApplicabilityScope,
  kinds: readonly ResourceKind[],
): Promise<SourceRecord[]> {
  const persistence = new RecordingPersistence();
  const adapter = new ConfigurableOfficialPublisherAdapter(descriptor, { now: () => NOW });
  const planner = new DocumentationPlanner([adapter], persistence, {
    now: () => NOW,
    nextPlanId: () => "descriptor-plan",
  });
  const plan = planner.createPlan(identityScope(applicability), kinds);
  for (const kind of kinds) {
    const result = await planner.executeNextPhase(plan, kind, new AbortController().signal);
    expect(result?.phase).toBe("official");
    expect(result?.failures).toEqual([]);
  }
  return persistence.records;
}

const raspberryPiScope: ApplicabilityScope = {
  manufacturer: "Raspberry Pi",
  family: "Raspberry Pi",
  commercial_model: "Raspberry Pi 5",
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

const orbitScope: ApplicabilityScope = {
  manufacturer: "Example Devices",
  family: "Orbit",
  commercial_model: "Orbit Control 7",
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

describe("ConfigurableOfficialPublisherAdapter", () => {
  it("plans Raspberry Pi 5 official candidates from the versioned descriptor without accessing them", async () => {
    const kinds: ResourceKind[] = [
      "product_page",
      "schematic",
      "pinout",
      "bom",
      "mechanical",
      "cad",
      "image",
      "revision_note",
    ];
    const sources = await executeOfficialPlan(
      loadDescriptor("raspberry-pi-5/official-publisher-descriptor.v1.json"),
      raspberryPiScope,
      kinds,
    );

    expect(sources.map((source) => source.resource_kind)).toEqual(kinds);
    expect(sources.every((source) => source.official)).toBe(true);
    expect(sources.every((source) => source.accessed_at === null)).toBe(true);
    expect(sources.every((source) => source.retrieval_result === null)).toBe(true);
    expect(new Set(sources.map((source) => new URL(source.locator).hostname))).toEqual(
      new Set(["www.raspberrypi.com"]),
    );
  });

  it("plans a second board by changing only descriptor data", async () => {
    const kinds: ResourceKind[] = [
      "product_page",
      "mechanical",
      "cad",
      "bom",
      "image",
      "revision_note",
    ];
    const sources = await executeOfficialPlan(
      loadDescriptor("generic-orbit-board/official-publisher-descriptor.v1.json"),
      orbitScope,
      kinds,
    );

    expect(sources).toHaveLength(kinds.length);
    expect(sources.map((source) => source.publisher)).toEqual(
      kinds.map(() => "Example Devices"),
    );
    expect(sources.map((source) => source.resource_kind)).toEqual(kinds);
  });

  it("drives inspection through descriptor selectors and returns unverified findings", async () => {
    let parserContract: { parser: string; selector: string } | null = null;
    const parser: DescriptorInspectionParser = {
      async parse(input) {
        parserContract = {
          parser: input.parser,
          selector: input.selectors[0]!.expression,
        };
        return [{
          selector_id: input.selectors[0]!.id,
          value: "Raspberry Pi 5",
          source_pointer: "main h1",
        }];
      },
    };
    const adapter = new ConfigurableOfficialPublisherAdapter(
      loadDescriptor("raspberry-pi-5/official-publisher-descriptor.v1.json"),
      { inspectionParser: parser, now: () => NOW },
    );
    const discovered = await adapter.discover({
      plan_id: "plan-inspection",
      analysis_version_id: "analysis-rpi5",
      resource_kind: "product_page",
      phase: "official",
      identity_scope: identityScope(raspberryPiScope),
    }, new AbortController().signal);
    const candidate = discovered[0]!;
    const source: SourceRecord = {
      schema_version: "1.0",
      id: candidate.id,
      analysis_version_id: "analysis-rpi5",
      publisher: candidate.publisher,
      official: candidate.official,
      locator: candidate.locator,
      resource_kind: candidate.resource_kind,
      publication_date: candidate.publication_date,
      applicability: candidate.applicability,
      created_at: NOW,
      accessed_at: null,
      retrieval_result: null,
    };
    const artifact: ArtifactRecord = {
      schema_version: "1.0",
      id: "artifact-product-page",
      sha256: "a".repeat(64),
      byte_size: 512,
      media_type: "text/html; charset=utf-8",
      store_key: "sha256:a",
      state: "active",
      created_at: NOW,
      quarantine_reason: null,
    };

    const findings = await adapter.inspect({
      identity_scope: identityScope(raspberryPiScope),
      source,
      artifact,
    }, new AbortController().signal);

    expect(parserContract).toEqual({ parser: "html-css/1.0", selector: "main h1" });
    expect(findings.result).toBe("ok");
    expect(findings.verification).toBe("not_performed");
    expect(findings.unverified_findings).toEqual([
      expect.objectContaining({
        entity_id: "board-Raspberry Pi 5",
        path: "identity.commercial_model",
        observed_value: "Raspberry Pi 5",
        source_pointer: "main h1",
      }),
    ]);
  });
});
