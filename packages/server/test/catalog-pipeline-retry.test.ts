import { describe, expect, it } from "vitest";
import { GenericCatalogPipeline } from "../src/catalog/application/genericCatalogPipeline";

type Internals = {
  jobs: unknown;
  states: Map<string, unknown>;
  now: () => string;
  publish(ctx: { analysisVersionId: string }): Promise<unknown>;
  rewindEvidencelessJob(jobId: string): void;
};

function pipelineWith(job: unknown, transitions: unknown[], state: unknown): Internals {
  const pipeline = Object.create(GenericCatalogPipeline.prototype) as Internals;
  pipeline.jobs = { getById: () => job, appendTransition: (t: unknown, o: unknown) => transitions.push({ t, o }) };
  pipeline.states = new Map([["a1", state]]);
  pipeline.now = () => "2026-12-04T10:00:00.000Z";
  return pipeline;
}

const emptyState = () => ({
  scope: { applicability: {} }, candidates: [], retrieved: new Map(), byLocator: new Map([["https://x.test/", null]]),
  failures: [{ locator: "https://x.test/" }], texts: new Map(), validation: null, mappings: [], reuse: null,
  views: { es: { catalog_entry_id: "e" }, en: {} }, metrics: {},
});

describe("publishing without geometry or documents", () => {
  it("ends with the explicit no_geometry_available failure instead of a generic one", async () => {
    const pipeline = pipelineWith(null, [], emptyState());
    await expect(pipeline.publish({ analysisVersionId: "a1" })).rejects.toMatchObject({
      code: "no_geometry_available", retryable: true,
    });
  });

  it("retry rewinds to source retrieval and drops cached locator failures", () => {
    const transitions: unknown[] = [];
    const state = emptyState();
    const pipeline = pipelineWith(
      { id: "j1", analysis_version_id: "a1", state: "retryable_failure", current_step: "publishing" }, transitions, state);
    pipeline.rewindEvidencelessJob("j1");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      t: { from_state: "retryable_failure", to_state: "retrieving_sources" }, o: { currentStep: "retrieving_sources" },
    });
    expect(state.byLocator.size).toBe(0);
    expect(state.failures).toHaveLength(0);
  });

  it("retry keeps publishing as the resume stage when evidence exists", () => {
    const transitions: unknown[] = [];
    const state = { ...emptyState(), retrieved: new Map([["s", {}]]) };
    const pipeline = pipelineWith(
      { id: "j1", analysis_version_id: "a1", state: "retryable_failure", current_step: "publishing" }, transitions, state);
    pipeline.rewindEvidencelessJob("j1");
    expect(transitions).toHaveLength(0);
  });
});

