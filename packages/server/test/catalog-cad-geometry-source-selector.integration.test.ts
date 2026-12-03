import type {
  ApplicabilityScope,
  ArtifactRecord,
  ResourceAttempt,
  SourceCandidate,
} from "@btc/shared";
import { describe, expect, it } from "vitest";
import {
  CadGeometrySourceSelector,
  DocumentationPlanner,
  type ActiveArtifactIntegrityVerifier,
  type DocumentedGeometryFallbackInput,
  type PersistedSourceCandidate,
  type SourceCandidatePersistence,
} from "../src/catalog/application";
import type { PlannerIdentityScope } from "../src/catalog/application/identityVerifier";
import type { RetrievalResult } from "../src/catalog/ports/resourceRetriever";
import type { DiscoveryInput, SourceAdapter } from "../src/catalog/ports/sourceAdapter";
import type { SourceRecord } from "@btc/shared";

const NOW = "2026-12-05T12:00:00.000Z";
const SHA = "a".repeat(64);
const GLB_SHA = "b".repeat(64);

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

function boardScope(revision: string | null): ApplicabilityScope {
  return {
    ...EMPTY_SCOPE,
    manufacturer: "Acme Electronics",
    family: "Orbit",
    commercial_model: "Orbit Control 7",
    physical_variant: "Industrial",
    sku: "OC7-IND",
    pcb_revision: revision,
  };
}

function plannerIdentity(revision = "D2"): PlannerIdentityScope {
  return {
    schema_version: "1.0",
    rules_version: "identity-verification/1.0",
    analysis_version_id: "analysis-orbit-d2",
    board_entity_id: "board-orbit-d2",
    verification: "verified",
    applicability: boardScope(revision),
    dimensions: [],
    verified_dimensions: [
      "manufacturer",
      "family",
      "commercial_model",
      "physical_variant",
      "sku",
      "pcb_revision",
    ],
    provisional_dimensions: [],
    unknown_dimensions: ["software_identifier"],
    contradictions: [],
    decisive_contradictions: [],
    accessories: [],
    excluded_accessory_assertion_ids: [],
    inapplicable_source_assertion_ids: [],
  };
}

class RecordingSourcePersistence implements SourceCandidatePersistence {
  readonly records: SourceRecord[] = [];

  save(source: SourceRecord): SourceRecord {
    this.records.push(structuredClone(source));
    return source;
  }
}

function officialCadAdapter(
  discovered: readonly SourceCandidate[] | Error,
): SourceAdapter {
  return {
    id: "official-cad-descriptor",
    version: "2.1.0",
    official: true,
    resource_kinds: ["cad"],
    async discover(_input: DiscoveryInput) {
      if (discovered instanceof Error) throw discovered;
      return discovered;
    },
    async inspect() {
      throw new Error("CAD inspection is outside source selection");
    },
  };
}

function cadCandidate(id: string, applicability: ApplicabilityScope): SourceCandidate {
  return {
    schema_version: "1.0",
    id,
    publisher: "Acme Electronics",
    official: true,
    locator: `https://cad.example.invalid/${id}.step`,
    resource_kind: "cad",
    publication_date: null,
    applicability,
    discovery_basis: ["versioned official publisher descriptor"],
  };
}

async function plannedCad(
  candidates: readonly SourceCandidate[] | Error,
): Promise<{
  plan: ReturnType<DocumentationPlanner["createPlan"]>;
  persisted: readonly PersistedSourceCandidate[];
}> {
  const planner = new DocumentationPlanner(
    [officialCadAdapter(candidates)],
    new RecordingSourcePersistence(),
    { now: () => NOW, nextPlanId: () => "plan-cad-orbit" },
  );
  const plan = planner.createPlan(plannerIdentity(), ["cad"]);
  const execution = await planner.executeNextPhase(
    plan,
    "cad",
    new AbortController().signal,
  );
  return { plan, persisted: execution?.persisted_candidates ?? [] };
}

function artifact(id: string, sha256 = SHA): ArtifactRecord {
  return {
    schema_version: "1.0",
    id,
    sha256,
    byte_size: 4_096,
    media_type: "model/step",
    store_key: `sha256:${sha256}`,
    state: "active",
    created_at: NOW,
    quarantine_reason: null,
  };
}

function attempt(
  sourceId: string,
  artifactId: string | null,
  result: ResourceAttempt["result"] = "ok",
): ResourceAttempt {
  return {
    schema_version: "1.0",
    id: `attempt-${sourceId}-${result}`,
    source_id: sourceId,
    operation_id: `operation-${sourceId}`,
    started_at: NOW,
    duration_ms: 7,
    result,
    failure: result === "ok" ? null : {
      category: result,
      http_status: result === "http_error" ? 503 : null,
      code: "fixture_failure",
      message: "Deterministic retrieval failure",
      retryable: true,
    },
    artifact_id: artifactId,
  };
}

function retrievalSuccess(
  planned: PersistedSourceCandidate,
  retrievedArtifact: ArtifactRecord,
): RetrievalResult {
  return {
    ok: true,
    source: planned.source,
    attempt: attempt(planned.source.id, retrievedArtifact.id),
    artifact: retrievedArtifact,
    safeLocator: planned.source.locator,
    mediaType: retrievedArtifact.media_type,
    redirectCount: 0,
  };
}

function retrievalFailure(planned: PersistedSourceCandidate): RetrievalResult {
  return {
    ok: false,
    source: planned.source,
    attempt: attempt(planned.source.id, null, "timeout"),
    artifact: null,
    safeLocator: planned.source.locator,
    redirectCount: 0,
  };
}

class DeterministicIntegrityVerifier implements ActiveArtifactIntegrityVerifier {
  constructor(private readonly artifacts: ReadonlyMap<string, ArtifactRecord>) {}

  async verifyActive(artifactId: string): Promise<ArtifactRecord> {
    const found = this.artifacts.get(artifactId);
    if (found === undefined || found.state !== "active") throw new Error("integrity_failed");
    return found;
  }
}

function selector(...artifacts: ArtifactRecord[]): CadGeometrySourceSelector {
  return new CadGeometrySourceSelector(
    new DeterministicIntegrityVerifier(new Map(artifacts.map((item) => [item.id, item]))),
  );
}

function evidenceFallback(overrides: Partial<DocumentedGeometryFallbackInput> = {}): DocumentedGeometryFallbackInput {
  return {
    id: "fallback-mechanical-d2",
    source_kind: "evidence_fallback",
    source_id: "official-mechanical-d2",
    applicability: boardScope("D2"),
    evidence_ids: ["evidence-board-outline-d2"],
    artifact: null,
    integrity: "not_applicable",
    contradicted: false,
    ...overrides,
  };
}

describe("CadGeometrySourceSelector deterministic integration", () => {
  it("selects applicable integrity-valid official CAD and exposes its validated usable GLB", async () => {
    const { plan, persisted } = await plannedCad([
      cadCandidate("orbit-d2-step", boardScope("D2")),
    ]);
    const planned = persisted[0]!;
    const inputArtifact = artifact("artifact-orbit-d2-step");

    const result = await selector(inputArtifact).select({
      plan,
      candidates: [{
        planned,
        retrieval: retrievalSuccess(planned, inputArtifact),
        conversion: {
          state: "usable",
          input_artifact_id: inputArtifact.id,
          input_sha256: inputArtifact.sha256,
          active_glb_artifact: {
            id: "artifact-orbit-d2-glb",
            checksum: GLB_SHA,
            media_type: "model/gltf-binary",
          },
        },
      }],
      fallback_inputs: [evidenceFallback()],
    });

    expect(result).toMatchObject({
      cad_status: "usable",
      source_kind: "official_cad",
      official_search_completed: true,
      conversion_input: {
        source_id: "orbit-d2-step",
        artifact_id: inputArtifact.id,
        sha256: inputArtifact.sha256,
        adapter: { id: "official-cad-descriptor", version: "2.1.0" },
      },
      active_glb_artifact: { id: "artifact-orbit-d2-glb", checksum: GLB_SHA },
    });
    expect(result.fallback_decisions).toEqual([
      expect.objectContaining({ eligible: true, input: expect.objectContaining({ id: "fallback-mechanical-d2" }) }),
    ]);
  });

  it("does not select CAD scoped to a different PCB revision", async () => {
    const { plan, persisted } = await plannedCad([
      cadCandidate("orbit-d1-step", boardScope("D1")),
    ]);

    const result = await selector().select({
      plan,
      candidates: [{ planned: persisted[0]!, retrieval: null, conversion: null }],
      fallback_inputs: [evidenceFallback()],
    });

    expect(result.cad_status).toBe("candidate_found");
    expect(result.conversion_input).toBeNull();
    expect(result.candidate_decisions).toEqual([
      expect.objectContaining({
        source_id: "orbit-d1-step",
        applicable: false,
        state: "inapplicable",
        exclusion_reasons: ["applicability_mismatch"],
      }),
    ]);
    expect(result.cad_status).not.toBe("no_official_resource_found");
  });

  it("preserves retrieval and conversion failures without turning either into CAD absence", async () => {
    const { plan, persisted } = await plannedCad([
      cadCandidate("orbit-d2-step", boardScope("D2")),
    ]);
    const planned = persisted[0]!;
    const inputArtifact = artifact("artifact-orbit-d2-step");
    const sourceSelector = selector(inputArtifact);

    const retrievalFailed = await sourceSelector.select({
      plan,
      candidates: [{ planned, retrieval: retrievalFailure(planned), conversion: null }],
      fallback_inputs: [evidenceFallback()],
    });
    expect(retrievalFailed).toMatchObject({
      cad_status: "retrieval_failed",
      source_kind: "evidence_fallback",
      conversion_input: null,
    });

    const conversionFailed = await sourceSelector.select({
      plan,
      candidates: [{
        planned,
        retrieval: retrievalSuccess(planned, inputArtifact),
        conversion: {
          state: "conversion_failed",
          input_artifact_id: inputArtifact.id,
          input_sha256: inputArtifact.sha256,
          failure_code: "unsupported_step_entity",
          failure_message: "Deterministic converter fixture rejected one entity",
        },
      }],
      fallback_inputs: [evidenceFallback()],
    });
    expect(conversionFailed).toMatchObject({
      cad_status: "conversion_failed",
      source_kind: "evidence_fallback",
      conversion_input: null,
    });
    expect([retrievalFailed.cad_status, conversionFailed.cad_status]).not.toContain(
      "no_official_resource_found",
    );
  });

  it("retains applicable and excluded documented fallback inputs with observable reasons", async () => {
    const { plan, persisted } = await plannedCad([
      cadCandidate("orbit-d2-step", boardScope("D2")),
    ]);
    const invalidAlternative = artifact("artifact-community-cad");

    const result = await selector().select({
      plan,
      candidates: [{
        planned: persisted[0]!,
        retrieval: retrievalFailure(persisted[0]!),
        conversion: null,
      }],
      fallback_inputs: [
        evidenceFallback(),
        evidenceFallback({
          id: "fallback-alternative-cad",
          source_kind: "alternative_cad",
          source_id: "community-cad-d2",
          artifact: invalidAlternative,
          integrity: "failed",
          evidence_ids: ["evidence-community-cad-d2"],
        }),
      ],
    });

    expect(result.fallback_decisions).toHaveLength(2);
    expect(result.fallback_decisions[0]).toMatchObject({ eligible: true, exclusion_reasons: [] });
    expect(result.fallback_decisions[1]).toMatchObject({
      eligible: false,
      exclusion_reasons: ["integrity_failed"],
    });
    expect(result.source_kind).toBe("evidence_fallback");
  });

  it("emits explicit no-resource only after a clean terminal official search", async () => {
    const completed = await plannedCad([]);
    const completedResult = await selector().select({
      plan: completed.plan,
      candidates: [],
      fallback_inputs: [],
    });
    expect(completedResult).toMatchObject({
      cad_status: "no_official_resource_found",
      official_search_completed: true,
      source_kind: "none",
      searched_official_adapters: ["official-cad-descriptor@2.1.0"],
    });

    const failed = await plannedCad(new Error("descriptor unavailable"));
    const failedResult = await selector().select({
      plan: failed.plan,
      candidates: [],
      fallback_inputs: [],
    });
    expect(failedResult.cad_status).toBe("not_searched");
    expect(failedResult.official_search_completed).toBe(false);
  });
});
