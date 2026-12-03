import { randomUUID } from "node:crypto";
import {
  SourceCandidateSchema,
  SourceRecordSchema,
  type DiscoveryPhase,
  type ResourceKind,
  type SourceCandidate,
  type SourceRecord,
} from "@btc/shared";
import type { SourceAdapter } from "../ports/sourceAdapter";
import { bindAdapterProducedResourceLocator, normalizeSafeHttpsLocator, type AdapterProducedResourceLocator } from "../ports/resourceRetriever";
import type { PlannerIdentityScope } from "./identityVerifier";

/** BOM is the component-data resource in the current versioned resource registry. */
export const DOCUMENTATION_RESOURCE_KINDS = [
  "product_page",
  "schematic",
  "pinout",
  "bom",
  "mechanical",
  "image",
  "cad",
  "revision_note",
] as const satisfies readonly ResourceKind[];

export type DocumentationPhaseStatus = "pending" | "running" | "completed" | "skipped";
export type AdapterRunStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface DocumentationAdapterRun {
  readonly adapter_id: string;
  readonly adapter_version: string;
  status: AdapterRunStatus;
  candidate_ids: string[];
  failure: string | null;
}

export interface DocumentationPhasePlan {
  readonly phase: DiscoveryPhase;
  status: DocumentationPhaseStatus;
  readonly adapter_runs: DocumentationAdapterRun[];
}

export interface DocumentationResourcePlan {
  readonly resource_kind: ResourceKind;
  readonly phases: readonly [DocumentationPhasePlan, DocumentationPhasePlan];
}

export interface DocumentationPlan {
  readonly id: string;
  readonly analysis_version_id: string;
  readonly identity_scope: PlannerIdentityScope;
  readonly resource_plans: DocumentationResourcePlan[];
}

export interface PersistedSourceCandidate {
  readonly candidate: SourceCandidate;
  readonly source: SourceRecord;
  readonly adapter_id: string;
  readonly adapter_version: string;
  readonly retrieval_locator: AdapterProducedResourceLocator;
}

export interface DocumentationAdapterFailure {
  readonly adapter_id: string;
  readonly adapter_version: string;
  readonly message: string;
}

export interface DocumentationPhaseExecution {
  readonly resource_kind: ResourceKind;
  readonly phase: DiscoveryPhase;
  readonly persisted_candidates: readonly PersistedSourceCandidate[];
  readonly failures: readonly DocumentationAdapterFailure[];
}

/** Structurally implemented by the existing SQLite SourceRepository. */
export interface SourceCandidatePersistence {
  save(source: SourceRecord): SourceRecord;
}

export interface DocumentationPlannerOptions {
  readonly enableNonOfficial?: boolean;
  readonly now?: () => string;
  readonly nextPlanId?: () => string;
}

export type DocumentationPlannerErrorCode =
  | "duplicate_adapter"
  | "unknown_resource_kind"
  | "phase_in_progress"
  | "phase_order_violation";

export class DocumentationPlannerError extends Error {
  constructor(
    readonly code: DocumentationPlannerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DocumentationPlannerError";
  }
}

function adapterKey(adapter: Pick<SourceAdapter, "id" | "version">): string {
  return `${adapter.id}@${adapter.version}`;
}

function failureMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : "Source adapter failed";
}

function isTerminal(status: DocumentationPhaseStatus): boolean {
  return status === "completed" || status === "skipped";
}

/**
 * Creates and executes one phase at a time for each resource kind. The planner
 * never starts non-official work from the same call that completes official work.
 */
export class DocumentationPlanner {
  private readonly adaptersByKey = new Map<string, SourceAdapter>();
  private readonly enableNonOfficial: boolean;
  private readonly now: () => string;
  private readonly nextPlanId: () => string;

  constructor(
    adapters: readonly SourceAdapter[],
    private readonly sourcePersistence: SourceCandidatePersistence,
    options: DocumentationPlannerOptions = {},
  ) {
    for (const adapter of adapters) {
      const key = adapterKey(adapter);
      if (this.adaptersByKey.has(key)) {
        throw new DocumentationPlannerError("duplicate_adapter", `Duplicate source adapter ${key}`);
      }
      this.adaptersByKey.set(key, adapter);
    }
    this.enableNonOfficial = options.enableNonOfficial ?? false;
    this.now = options.now ?? (() => new Date().toISOString());
    this.nextPlanId = options.nextPlanId ?? randomUUID;
  }

  createPlan(
    identityScope: PlannerIdentityScope,
    resourceKinds: readonly ResourceKind[] = DOCUMENTATION_RESOURCE_KINDS,
  ): DocumentationPlan {
    const resourcePlans = resourceKinds.map((resourceKind) => {
      const official = this.phaseFor(resourceKind, "official", true);
      const nonofficial = this.phaseFor(resourceKind, "nonofficial", this.enableNonOfficial);
      return { resource_kind: resourceKind, phases: [official, nonofficial] } satisfies DocumentationResourcePlan;
    });

    return {
      id: this.nextPlanId(),
      analysis_version_id: identityScope.analysis_version_id,
      identity_scope: identityScope,
      resource_plans: resourcePlans,
    };
  }

  nextRunnablePhase(plan: DocumentationPlan, resourceKind: ResourceKind): DiscoveryPhase | null {
    const resourcePlan = this.requireResourcePlan(plan, resourceKind);
    const [official, nonofficial] = resourcePlan.phases;

    if (official.status === "running" || nonofficial.status === "running") return null;
    if (official.status === "pending") return "official";
    if (!isTerminal(official.status)) return null;
    if (nonofficial.status === "pending") return "nonofficial";
    return null;
  }

  async executeNextPhase(
    plan: DocumentationPlan,
    resourceKind: ResourceKind,
    signal: AbortSignal,
  ): Promise<DocumentationPhaseExecution | null> {
    const resourcePlan = this.requireResourcePlan(plan, resourceKind);
    const [official, nonofficial] = resourcePlan.phases;

    if (official.status === "running" || nonofficial.status === "running") {
      throw new DocumentationPlannerError(
        "phase_in_progress",
        `A ${resourceKind} discovery phase is already running`,
      );
    }

    const nextPhase = this.nextRunnablePhase(plan, resourceKind);
    if (nextPhase === null) return null;
    if (nextPhase === "nonofficial" && !isTerminal(official.status)) {
      throw new DocumentationPlannerError(
        "phase_order_violation",
        `Non-official ${resourceKind} discovery cannot start before official discovery is terminal`,
      );
    }

    const phase = nextPhase === "official" ? official : nonofficial;
    phase.status = "running";
    for (const run of phase.adapter_runs) run.status = "running";

    const adapterResults = await Promise.all(phase.adapter_runs.map(async (run) => {
      const adapter = this.requireAdapter(run);
      try {
        const discovered = await adapter.discover({
          plan_id: plan.id,
          analysis_version_id: plan.analysis_version_id,
          resource_kind: resourceKind,
          phase: nextPhase,
          identity_scope: plan.identity_scope,
        }, signal);
        const persisted = discovered.map((candidate) => this.persistCandidate(
          candidate,
          adapter,
          plan,
          resourceKind,
          nextPhase,
        ));
        run.candidate_ids.push(...persisted.map((item) => item.source.id));
        run.status = "completed";
        return { persisted, failure: null };
      } catch (error) {
        const message = failureMessage(error);
        run.status = "failed";
        run.failure = message;
        return {
          persisted: [] as PersistedSourceCandidate[],
          failure: {
            adapter_id: run.adapter_id,
            adapter_version: run.adapter_version,
            message,
          } satisfies DocumentationAdapterFailure,
        };
      }
    }));

    phase.status = "completed";
    return {
      resource_kind: resourceKind,
      phase: nextPhase,
      persisted_candidates: adapterResults.flatMap((result) => result.persisted),
      failures: adapterResults.flatMap((result) => result.failure === null ? [] : [result.failure]),
    };
  }

  private phaseFor(
    resourceKind: ResourceKind,
    phase: DiscoveryPhase,
    enabled: boolean,
  ): DocumentationPhasePlan {
    const official = phase === "official";
    const adapters = [...this.adaptersByKey.values()].filter((adapter) =>
      adapter.official === official && adapter.resource_kinds.includes(resourceKind)
    );
    return {
      phase,
      status: enabled ? (adapters.length === 0 ? "completed" : "pending") : "skipped",
      adapter_runs: adapters.map((adapter) => ({
        adapter_id: adapter.id,
        adapter_version: adapter.version,
        status: enabled ? "pending" : "skipped",
        candidate_ids: [],
        failure: null,
      })),
    };
  }

  private persistCandidate(
    rawCandidate: SourceCandidate,
    adapter: SourceAdapter,
    plan: DocumentationPlan,
    resourceKind: ResourceKind,
    phase: DiscoveryPhase,
  ): PersistedSourceCandidate {
    const parsedCandidate = SourceCandidateSchema.parse(rawCandidate);
    const candidate = SourceCandidateSchema.parse({
      ...parsedCandidate,
      locator: normalizeSafeHttpsLocator(parsedCandidate.locator),
    });
    const expectedOfficial = phase === "official";
    if (candidate.official !== expectedOfficial || candidate.official !== adapter.official) {
      throw new Error(`Adapter ${adapterKey(adapter)} returned a candidate for the wrong source phase`);
    }
    if (candidate.resource_kind !== resourceKind) {
      throw new Error(`Adapter ${adapterKey(adapter)} returned ${candidate.resource_kind} during ${resourceKind} discovery`);
    }
    if (candidate.schema_version !== plan.identity_scope.schema_version) {
      throw new Error(`Candidate ${candidate.id} uses an incompatible catalog schema version`);
    }

    const source = SourceRecordSchema.parse({
      schema_version: candidate.schema_version,
      id: candidate.id,
      analysis_version_id: plan.analysis_version_id,
      publisher: candidate.publisher,
      official: candidate.official,
      locator: candidate.locator,
      resource_kind: candidate.resource_kind,
      publication_date: candidate.publication_date,
      applicability: candidate.applicability,
      created_at: this.now(),
      accessed_at: null,
      retrieval_result: null,
    });
    const persisted = this.sourcePersistence.save(source);
    return {
      candidate,
      source: persisted,
      adapter_id: adapter.id,
      adapter_version: adapter.version,
      retrieval_locator: bindAdapterProducedResourceLocator({
        candidate,
        source: persisted,
        adapterId: adapter.id,
        adapterVersion: adapter.version,
      }),
    };
  }

  private requireResourcePlan(plan: DocumentationPlan, resourceKind: ResourceKind): DocumentationResourcePlan {
    const found = plan.resource_plans.find((item) => item.resource_kind === resourceKind);
    if (found === undefined) {
      throw new DocumentationPlannerError(
        "unknown_resource_kind",
        `Resource kind ${resourceKind} is not present in plan ${plan.id}`,
      );
    }
    return found;
  }

  private requireAdapter(run: DocumentationAdapterRun): SourceAdapter {
    const adapter = this.adaptersByKey.get(`${run.adapter_id}@${run.adapter_version}`);
    if (adapter === undefined) {
      throw new Error(`Source adapter ${run.adapter_id}@${run.adapter_version} is unavailable`);
    }
    return adapter;
  }
}
