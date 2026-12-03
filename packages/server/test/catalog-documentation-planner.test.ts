import type {
  ApplicabilityScope,
  ResourceKind,
  SourceCandidate,
  SourceRecord,
} from "@btc/shared";
import { describe, expect, it } from "vitest";
import {
  DocumentationPlanner,
  type SourceCandidatePersistence,
} from "../src/catalog/application/documentationPlanner";
import type { PlannerIdentityScope } from "../src/catalog/application/identityVerifier";
import type { DiscoveryInput, SourceAdapter } from "../src/catalog/ports/sourceAdapter";

const NOW = "2026-12-04T12:00:00.000Z";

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

function plannerScope(overrides: Partial<ApplicabilityScope> = {}): PlannerIdentityScope {
  return {
    schema_version: "1.0",
    rules_version: "identity-verification/1.0",
    analysis_version_id: "analysis-generic-board",
    board_entity_id: "board-generic",
    verification: "provisional",
    applicability: {
      ...EMPTY_SCOPE,
      manufacturer: "Acme Electronics",
      family: "Orbit",
      commercial_model: "Orbit Control 7",
      ...overrides,
    },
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

function candidate(input: {
  id: string;
  official: boolean;
  resourceKind?: ResourceKind;
  applicability?: ApplicabilityScope;
}): SourceCandidate {
  return {
    schema_version: "1.0",
    id: input.id,
    publisher: input.official ? "Acme Electronics" : "Independent Board Archive",
    official: input.official,
    locator: `https://example.invalid/${input.id}`,
    resource_kind: input.resourceKind ?? "schematic",
    publication_date: null,
    applicability: input.applicability ?? plannerScope().applicability,
    discovery_basis: ["configured publisher descriptor"],
  };
}

function sourceAdapter(input: {
  id: string;
  official: boolean;
  resourceKind?: ResourceKind;
  discover: (request: DiscoveryInput) => Promise<readonly SourceCandidate[]>;
}): SourceAdapter {
  return {
    id: input.id,
    version: "1.0.0",
    official: input.official,
    resource_kinds: [input.resourceKind ?? "schematic"],
    discover: input.discover,
    async inspect() {
      throw new Error("Inspection is outside this planner test");
    },
  };
}

class RecordingSourcePersistence implements SourceCandidatePersistence {
  readonly records: SourceRecord[] = [];

  save(source: SourceRecord): SourceRecord {
    this.records.push(structuredClone(source));
    return source;
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

describe("DocumentationPlanner", () => {
  it("schedules the official phase before an explicitly enabled non-official phase", async () => {
    const calls: string[] = [];
    const persistence = new RecordingSourcePersistence();
    const planner = new DocumentationPlanner([
      sourceAdapter({
        id: "official-descriptor",
        official: true,
        discover: async () => {
          calls.push("official");
          return [candidate({ id: "official-schematic", official: true })];
        },
      }),
      sourceAdapter({
        id: "community-descriptor",
        official: false,
        discover: async () => {
          calls.push("nonofficial");
          return [candidate({ id: "community-schematic", official: false })];
        },
      }),
    ], persistence, {
      enableNonOfficial: true,
      now: () => NOW,
      nextPlanId: () => "plan-official-first",
    });
    const plan = planner.createPlan(plannerScope(), ["schematic"]);

    expect(planner.nextRunnablePhase(plan, "schematic")).toBe("official");
    const first = await planner.executeNextPhase(plan, "schematic", new AbortController().signal);
    expect(first?.phase).toBe("official");
    expect(calls).toEqual(["official"]);
    expect(planner.nextRunnablePhase(plan, "schematic")).toBe("nonofficial");

    const second = await planner.executeNextPhase(plan, "schematic", new AbortController().signal);
    expect(second?.phase).toBe("nonofficial");
    expect(calls).toEqual(["official", "nonofficial"]);
  });

  it("starts all official adapters in parallel within one resource phase", async () => {
    const firstGate = deferred();
    const secondGate = deferred();
    const started: string[] = [];
    const planner = new DocumentationPlanner([
      sourceAdapter({
        id: "official-primary",
        official: true,
        discover: async () => {
          started.push("primary");
          await firstGate.promise;
          return [candidate({ id: "primary-pinout", official: true, resourceKind: "pinout" })];
        },
        resourceKind: "pinout",
      }),
      sourceAdapter({
        id: "official-secondary",
        official: true,
        discover: async () => {
          started.push("secondary");
          await secondGate.promise;
          return [candidate({ id: "secondary-pinout", official: true, resourceKind: "pinout" })];
        },
        resourceKind: "pinout",
      }),
    ], new RecordingSourcePersistence(), {
      now: () => NOW,
      nextPlanId: () => "plan-parallel-official",
    });
    const plan = planner.createPlan(plannerScope(), ["pinout"]);

    const execution = planner.executeNextPhase(plan, "pinout", new AbortController().signal);
    await Promise.resolve();
    expect(started).toEqual(["primary", "secondary"]);

    firstGate.resolve();
    secondGate.resolve();
    const result = await execution;
    expect(result?.persisted_candidates.map((item) => item.source.id).sort()).toEqual([
      "primary-pinout",
      "secondary-pinout",
    ]);
  });

  it("persists the candidate's exact applicability without widening it to the planner scope", async () => {
    const exactApplicability: ApplicabilityScope = {
      manufacturer: "Acme Electronics",
      family: "Orbit",
      commercial_model: "Orbit Control 7",
      physical_variant: "Industrial",
      sku: "OC7-IND-EU",
      pcb_revision: "D2",
      software_identifier: null,
      valid_from: "2026-01-01",
      valid_to: "2026-12-31",
    };
    const persistence = new RecordingSourcePersistence();
    const planner = new DocumentationPlanner([
      sourceAdapter({
        id: "official-mechanical",
        official: true,
        resourceKind: "mechanical",
        discover: async (request) => {
          expect(request.identity_scope).toBe(plannerIdentityScope);
          return [candidate({
            id: "mechanical-d2",
            official: true,
            resourceKind: "mechanical",
            applicability: exactApplicability,
          })];
        },
      }),
    ], persistence, {
      now: () => NOW,
      nextPlanId: () => "plan-exact-scope",
    });
    const plannerIdentityScope = plannerScope({ physical_variant: null, pcb_revision: null });
    const plan = planner.createPlan(plannerIdentityScope, ["mechanical"]);

    await planner.executeNextPhase(plan, "mechanical", new AbortController().signal);

    expect(persistence.records).toHaveLength(1);
    expect(persistence.records[0]).toMatchObject({
      analysis_version_id: plannerIdentityScope.analysis_version_id,
      official: true,
      resource_kind: "mechanical",
      accessed_at: null,
      retrieval_result: null,
    });
    expect(persistence.records[0]?.applicability).toEqual(exactApplicability);
  });

  it("does not start or fall through to non-official work while official work is pending", async () => {
    const officialGate = deferred();
    let nonofficialCalls = 0;
    const planner = new DocumentationPlanner([
      sourceAdapter({
        id: "official-cad-catalog",
        official: true,
        resourceKind: "cad",
        discover: async () => {
          await officialGate.promise;
          return [candidate({ id: "official-step", official: true, resourceKind: "cad" })];
        },
      }),
      sourceAdapter({
        id: "community-cad-index",
        official: false,
        resourceKind: "cad",
        discover: async () => {
          nonofficialCalls += 1;
          return [candidate({ id: "community-step", official: false, resourceKind: "cad" })];
        },
      }),
    ], new RecordingSourcePersistence(), {
      enableNonOfficial: true,
      now: () => NOW,
      nextPlanId: () => "plan-no-fallthrough",
    });
    const plan = planner.createPlan(plannerScope(), ["cad"]);

    const officialExecution = planner.executeNextPhase(plan, "cad", new AbortController().signal);
    expect(planner.nextRunnablePhase(plan, "cad")).toBeNull();
    await expect(
      planner.executeNextPhase(plan, "cad", new AbortController().signal),
    ).rejects.toMatchObject({ code: "phase_in_progress" });
    expect(nonofficialCalls).toBe(0);

    officialGate.resolve();
    await officialExecution;
    expect(nonofficialCalls).toBe(0);
    expect(planner.nextRunnablePhase(plan, "cad")).toBe("nonofficial");
  });
});
