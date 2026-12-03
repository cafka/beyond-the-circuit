import type {
  OperationKind,
  ProcessingJob,
  ProcessingJobState,
} from "@btc/shared";
import { describe, expect, it } from "vitest";
import {
  CatalogAnalysisOrchestrator,
  type ApplicationStagePlan,
  type CatalogAnalysisOrchestratorPorts,
  type ExecutedApplicationOperation,
  type OrchestrationContext,
  type OrchestrationJobPort,
  type PlannedApplicationOperation,
  type StageOutcome,
} from "../src/catalog/application/catalogAnalysisOrchestrator";
import type {
  BudgetInvocationGuard,
  BudgetedOperationRequest,
  ExternalInvocationResult,
  ReservedExternalOperationCapability,
} from "../src/catalog/application/budgetGuard";

const NOW = "2026-12-02T12:00:00.000Z";

function outcome(referenceId: string): StageOutcome {
  return { referenceId, partial: false, warnings: [] };
}

function localPlan<T>(value: T): ApplicationStagePlan<T> {
  return { operations: [], complete: async () => value };
}

class FakeJobs implements OrchestrationJobPort {
  job: ProcessingJob | null = null;
  readonly transitions: ProcessingJobState[] = [];

  create(): void {
    this.job = {
      schema_version: "1.0",
      id: "job-1",
      analysis_version_id: "analysis-1",
      predecessor_analysis_version_id: null,
      kind: "initial_analysis",
      fingerprint: "a".repeat(64),
      state: "matching_catalog",
      current_step: "catalog_matching",
      lease_owner: null,
      lease_until: null,
      catalog_entry_id: null,
      created_at: NOW,
      updated_at: NOW,
    };
  }

  get(jobId: string): ProcessingJob | null {
    return this.job?.id === jobId ? this.job : null;
  }

  transition(input: {
    readonly jobId: string;
    readonly from: ProcessingJobState;
    readonly to: ProcessingJobState;
    readonly reasonCode: string;
    readonly occurredAt: string;
    readonly currentStep: ProcessingJobState | null;
    readonly catalogEntryId?: string | null;
  }): ProcessingJob {
    if (this.job === null || this.job.id !== input.jobId || this.job.state !== input.from) {
      throw new Error("Fake job transition did not match current state");
    }
    this.transitions.push(input.to);
    this.job = {
      ...this.job,
      state: input.to,
      current_step: input.currentStep,
      catalog_entry_id: input.catalogEntryId === undefined
        ? this.job.catalog_entry_id
        : input.catalogEntryId,
      updated_at: input.occurredAt,
    };
    return this.job;
  }
}

class RecordingBudgetGuard implements BudgetInvocationGuard {
  constructor(private readonly calls: string[]) {}

  async invoke<T>(
    request: BudgetedOperationRequest,
    externalOperation: (
      capability: ReservedExternalOperationCapability,
    ) => Promise<ExternalInvocationResult<T>> | ExternalInvocationResult<T>,
  ): Promise<T> {
    this.calls.push(`reserve:${request.operationId}`);
    const result = await externalOperation({
      authorizationId: request.authorizationId,
      operationId: request.operationId,
      reservationId: "reservation-1",
      operationKind: request.operationKind,
      exactResource: request.exactResource,
      reservedAmount: request.conservativeAmount,
      currencyOrCredit: request.currencyOrCredit,
    } as ReservedExternalOperationCapability);
    return result.value;
  }
}

const LIMITS = {
  network_attempts: 1,
  conversion_attempts: 1,
  concurrent_operations: 1,
  redirects: 0,
  response_bytes: 1024,
  decompressed_bytes: 1024,
  operation_timeout_ms: 1000,
  converter_cpu_ms: 1000,
  converter_output_bytes: 1024,
} as const;

const ISOLATION = {
  workspace_policy: "isolated",
  process_policy: "isolated",
  network_egress_policy: "allow-listed",
  credential_policy: "server-only",
} as const;

function externalRetrieval(
  context: OrchestrationContext,
  calls: string[],
): PlannedApplicationOperation {
  const operationId = "source-download-1";
  const budgetRequest: BudgetedOperationRequest | null = context.authorizationId === null ? null : {
    authorizationId: context.authorizationId,
    operationId,
    operationKind: "resource_retrieval",
    exactResource: "https://docs.example.test/board",
    adapterIdAndVersion: "official-test@1",
    converterIdAndVersion: null,
    format: null,
    conservativeAmount: 0,
    currencyOrCredit: "USD",
    isolation: ISOLATION,
    limits: LIMITS,
    correlationId: context.correlationId,
    analysisVersionId: context.analysisVersionId,
  };
  return {
    id: operationId,
    kind: "resource_retrieval",
    execution: "real_network",
    adapterMode: "production",
    budgetRequest,
    execute: async () => {
      calls.push(`execute:${operationId}`);
      return { value: { stored: true }, providerUsage: null };
    },
  };
}

function harness(blockRetrievalUntilAuthorized: boolean): {
  readonly orchestrator: CatalogAnalysisOrchestrator;
  readonly jobs: FakeJobs;
  readonly stages: string[];
  readonly externalCalls: string[];
} {
  const jobs = new FakeJobs();
  const stages: string[] = [];
  const externalCalls: string[] = [];
  let id = 0;
  const stage = <T>(name: string, value: T): Promise<ApplicationStagePlan<T>> => {
    stages.push(name);
    return Promise.resolve(localPlan(value));
  };

  const ports: CatalogAnalysisOrchestratorPorts = {
    ingestion: {
      ingest: () => {
        jobs.create();
        return { analysis: { analysis: { id: "analysis-1" } }, job: { id: "job-1" } };
      },
    },
    jobs,
    identityVerification: {
      plan: (_context, phase) => stage(`identity:${phase}`, {
        ...outcome(`identity:${phase}`),
        verification: phase === "post_evidence" ? "verified" as const : "provisional" as const,
      }),
    },
    catalogMatching: {
      plan: () => stage("catalog-match", {
        ...outcome("match-1"),
        decision: "fresh" as const,
        catalogEntryId: null,
      }),
    },
    documentationPlanning: {
      planOfficialFirst: () => stage("official-first-planning", outcome("plan-1")),
    },
    sourceRetrieval: {
      plan: async (context) => {
        stages.push("source-retrieval");
        if (!blockRetrievalUntilAuthorized) return localPlan(outcome("sources-1"));
        return {
          operations: [externalRetrieval(context, externalCalls)],
          complete: async (_operations: readonly ExecutedApplicationOperation[]) => outcome("sources-1"),
        };
      },
    },
    findingInspection: {
      plan: () => stage("source-inspection", outcome("inspection-1")),
    },
    evidenceNormalization: {
      plan: () => stage("evidence-normalization", outcome("evidence-1")),
    },
    cadSelection: {
      planAfterDiscovery: () => stage("cad-selection:discovery", {
        ...outcome("cad-discovery-1"),
        next: "retrieve" as const,
        cadStatus: "candidate_found" as const,
      }),
      planAfterRetrieval: () => stage("cad-selection:retrieval", {
        ...outcome("cad-retrieval-selection-1"),
        next: "convert" as const,
        cadStatus: "retrieved" as const,
      }),
    },
    cadRetrieval: {
      plan: () => stage("cad-retrieval", outcome("cad-artifact-1")),
    },
    cadConversion: {
      plan: () => stage("cad-conversion", {
        ...outcome("converted-glb-1"),
        next: "validate" as const,
        cadStatus: "retrieved" as const,
      }),
    },
    fallbackGeometry: {
      plan: () => stage("fallback-geometry", outcome("fallback-1")),
    },
    geometryValidation: {
      plan: () => stage("glb-validation", outcome("validated-glb-1")),
    },
    learningProjection: {
      plan: () => stage("mappings-cards-viewer", outcome("viewer-1")),
    },
    publication: {
      plan: () => stage("atomic-publication", {
        ...outcome("publication-1"),
        state: "ready" as const,
        catalogEntryId: "catalog-1",
      }),
    },
    budgetGuard: new RecordingBudgetGuard(externalCalls),
    operationalRecorder: {
      record: (input) => {
        externalCalls.push(`record:${input.kind}:${input.result}`);
        return undefined as never;
      },
    },
  };
  return {
    orchestrator: new CatalogAnalysisOrchestrator(ports, {
      now: () => NOW,
      monotonicNowMs: () => 0,
      nextId: () => `operation-record-${++id}`,
    }),
    jobs,
    stages,
    externalCalls,
  };
}

describe("CatalogAnalysisOrchestrator", () => {
  it("orders the vertical stages and resumes an authorization block without unguarded work", async () => {
    const complete = harness(false);
    const ready = await complete.orchestrator.start(
      { schema_version: "test" },
      { correlationId: "correlation-ready" },
    );

    expect(ready.state).toBe("ready");
    expect(complete.stages).toEqual([
      "identity:catalog_match",
      "catalog-match",
      "official-first-planning",
      "source-retrieval",
      "source-inspection",
      "evidence-normalization",
      "identity:post_evidence",
      "cad-selection:discovery",
      "cad-retrieval",
      "cad-selection:retrieval",
      "cad-conversion",
      "glb-validation",
      "mappings-cards-viewer",
      "atomic-publication",
    ]);
    expect(complete.jobs.transitions).toEqual([
      "discovering_sources",
      "retrieving_sources",
      "normalizing_evidence",
      "verifying_identity",
      "discovering_cad",
      "retrieving_cad",
      "converting_cad",
      "validating_geometry",
      "compiling_cards",
      "publishing",
      "ready",
    ]);

    const blockedHarness = harness(true);
    const blocked = await blockedHarness.orchestrator.start(
      { schema_version: "test" },
      { correlationId: "correlation-blocked" },
    );
    expect(blocked).toMatchObject({
      state: "blocked_authorization",
      currentStep: "retrieving_sources",
      failure: { category: "authorization_required", code: "authorization_required", retryable: true },
    });
    expect(blockedHarness.externalCalls).not.toContain("execute:source-download-1");

    const resumed = await blockedHarness.orchestrator.resume({
      jobId: blocked.jobId,
      correlationId: "correlation-resumed",
      authorizationId: "authorization-1",
    });
    expect(resumed.state).toBe("ready");
    const reservation = blockedHarness.externalCalls.indexOf("reserve:source-download-1");
    const execution = blockedHarness.externalCalls.indexOf("execute:source-download-1");
    expect(reservation).toBeGreaterThanOrEqual(0);
    expect(execution).toBeGreaterThan(reservation);
    expect(blockedHarness.jobs.transitions.slice(2, 4)).toEqual([
      "blocked_authorization",
      "retryable_failure",
    ]);
    expect(blockedHarness.stages.filter((name) => name === "source-retrieval")).toHaveLength(2);
  });
});
