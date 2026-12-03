import { createHash, randomUUID } from "node:crypto";
import type {
  CadStatus,
  FailureCategory,
  OperationKind,
  ProcessingJob,
  ProcessingJobState,
  ProcessingTransition,
} from "@btc/shared";
import {
  BudgetGuardError,
  type BudgetInvocationGuard,
  type BudgetedOperationRequest,
  type ExternalInvocationResult,
  type ReservedExternalOperationCapability,
} from "./budgetGuard";
import type {
  OperationalRecordInput,
  OperationalRecorder,
  OperationWarningInput,
} from "./operationalRecorder";

export const CATALOG_ANALYSIS_ORCHESTRATOR_VERSION = "catalog-analysis-orchestrator/1.0" as const;

export type AdapterExecutionMode = "production" | "fixture" | "simulated";
export type PlannedOperationExecution = "local" | "real_network" | "paid_external";
export type ExecutedOperationOrigin = "local" | "fixture" | "simulated" | "real";

export interface PlannedApplicationOperation {
  readonly id: string;
  readonly kind: OperationKind;
  readonly execution: PlannedOperationExecution;
  readonly adapterMode: AdapterExecutionMode;
  readonly budgetRequest: BudgetedOperationRequest | null;
  execute(
    capability: ReservedExternalOperationCapability | null,
    signal: AbortSignal,
  ): Promise<ExternalInvocationResult<unknown>>;
}

export interface ExecutedApplicationOperation {
  readonly id: string;
  readonly kind: OperationKind;
  readonly origin: ExecutedOperationOrigin;
  readonly value: unknown;
}

/**
 * A stage first declares all external work, then receives only orchestrator-executed results.
 * This prevents a stage adapter from opening a connection before BudgetGuard reserves it.
 */
export interface ApplicationStagePlan<T> {
  readonly operations: readonly PlannedApplicationOperation[];
  complete(
    operations: readonly ExecutedApplicationOperation[],
    signal: AbortSignal,
  ): Promise<T>;
}

export interface OrchestrationContext {
  readonly analysisVersionId: string;
  readonly jobId: string;
  readonly correlationId: string;
  readonly authorizationId: string | null;
}

export interface StageOutcome {
  readonly referenceId: string;
  readonly partial: boolean;
  readonly warnings: readonly OperationWarningInput[];
}

export interface IdentityVerificationOutcome extends StageOutcome {
  readonly verification: "verified" | "provisional";
}

export interface CatalogMatchStageOutcome extends StageOutcome {
  readonly decision: "reuse" | "fresh";
  readonly catalogEntryId: string | null;
}

export interface CadDiscoveryStageOutcome extends StageOutcome {
  readonly next: "retrieve" | "fallback";
  readonly cadStatus: Extract<CadStatus, "candidate_found" | "not_searched" | "no_official_resource_found">;
}

export interface CadRetrievalStageOutcome extends StageOutcome {
  readonly next: "convert" | "fallback";
  readonly cadStatus: Extract<CadStatus, "retrieved" | "retrieval_failed" | "no_official_resource_found">;
}

export interface CadConversionStageOutcome extends StageOutcome {
  readonly next: "validate" | "fallback";
  readonly cadStatus: Extract<CadStatus, "retrieved" | "conversion_failed">;
}

export interface PublicationStageOutcome extends StageOutcome {
  readonly state: "ready" | "partial";
  readonly catalogEntryId: string;
}

export interface AnalysisIngestionPort {
  ingest(input: unknown): {
    readonly analysis: { readonly analysis: { readonly id: string } };
    readonly job: Pick<ProcessingJob, "id">;
  };
}

export interface IdentityVerificationPort {
  plan(
    context: OrchestrationContext,
    phase: "catalog_match" | "post_evidence",
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<IdentityVerificationOutcome>>;
}

export interface CatalogMatchOrchestrationPort {
  plan(
    context: OrchestrationContext,
    identity: IdentityVerificationOutcome,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<CatalogMatchStageOutcome>>;
}

export interface DocumentationPlanningPort {
  /** Persists an official-first plan and completes each official phase before optional non-official work. */
  planOfficialFirst(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<StageOutcome>>;
}

export interface SourceRetrievalOrchestrationPort {
  plan(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<StageOutcome>>;
}

export interface FindingInspectionPort {
  plan(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<StageOutcome>>;
}

export interface EvidenceNormalizationPort {
  plan(
    context: OrchestrationContext,
    inspection: StageOutcome,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<StageOutcome>>;
}

export interface CadSelectionOrchestrationPort {
  planAfterDiscovery(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<CadDiscoveryStageOutcome>>;
  planAfterRetrieval(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<CadRetrievalStageOutcome>>;
}

export interface CadRetrievalOrchestrationPort {
  plan(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<StageOutcome>>;
}

export interface CadConversionOrchestrationPort {
  plan(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<CadConversionStageOutcome>>;
}

export interface FallbackGeometryOrchestrationPort {
  /** Reads the retained CAD status; failure remains failure and is never rewritten as absence. */
  plan(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<StageOutcome>>;
}

export interface GeometryValidationOrchestrationPort {
  plan(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<StageOutcome>>;
}

export interface LearningProjectionOrchestrationPort {
  /** Persists component mappings, cards, and the viewer projection from active evidence only. */
  plan(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<StageOutcome>>;
}

export interface AtomicCatalogPublicationPort {
  /** Uses one transaction and leaves the prior active version unchanged on failure. */
  plan(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<ApplicationStagePlan<PublicationStageOutcome>>;
}

export interface OrchestrationJobPort {
  get(jobId: string): ProcessingJob | null;
  transition(input: {
    readonly jobId: string;
    readonly from: ProcessingJobState;
    readonly to: ProcessingJobState;
    readonly reasonCode: string;
    readonly occurredAt: string;
    readonly currentStep: ProcessingJobState | null;
    readonly catalogEntryId?: string | null;
  }): ProcessingJob;
}

export interface CatalogAnalysisOrchestratorPorts {
  readonly ingestion: AnalysisIngestionPort;
  readonly jobs: OrchestrationJobPort;
  readonly identityVerification: IdentityVerificationPort;
  readonly catalogMatching: CatalogMatchOrchestrationPort;
  readonly documentationPlanning: DocumentationPlanningPort;
  readonly sourceRetrieval: SourceRetrievalOrchestrationPort;
  readonly findingInspection: FindingInspectionPort;
  readonly evidenceNormalization: EvidenceNormalizationPort;
  readonly cadSelection: CadSelectionOrchestrationPort;
  readonly cadRetrieval: CadRetrievalOrchestrationPort;
  readonly cadConversion: CadConversionOrchestrationPort;
  readonly fallbackGeometry: FallbackGeometryOrchestrationPort;
  readonly geometryValidation: GeometryValidationOrchestrationPort;
  readonly learningProjection: LearningProjectionOrchestrationPort;
  readonly publication: AtomicCatalogPublicationPort;
  readonly budgetGuard: BudgetInvocationGuard;
  readonly operationalRecorder: Pick<OperationalRecorder, "record">;
}

export interface CatalogAnalysisOrchestratorOptions {
  readonly now?: () => string;
  readonly monotonicNowMs?: () => number;
  readonly nextId?: () => string;
}

export interface OrchestrationFailure {
  readonly category: FailureCategory;
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface CatalogAnalysisRunResult {
  readonly analysisVersionId: string;
  readonly jobId: string;
  readonly state: ProcessingJobState;
  readonly currentStep: string | null;
  readonly catalogEntryId: string | null;
  readonly failure: OrchestrationFailure | null;
}

export class OrchestrationStageError extends Error {
  constructor(
    readonly category: FailureCategory,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "OrchestrationStageError";
  }
}

const TERMINAL_STATES = new Set<ProcessingJobState>(["ready", "partial", "failed", "superseded"]);
const RESUMABLE_STATES = new Set<ProcessingJobState>([
  "matching_catalog",
  "discovering_sources",
  "retrieving_sources",
  "normalizing_evidence",
  "verifying_identity",
  "discovering_cad",
  "retrieving_cad",
  "converting_cad",
  "building_fallback",
  "validating_geometry",
  "compiling_cards",
  "publishing",
]);

const OPERATION_KIND_BY_STATE: Readonly<Record<Exclude<ProcessingJobState,
  "queued" | "blocked_authorization" | "retryable_failure" | "failed" | "ready" | "partial" | "superseded">, OperationKind>> = {
  matching_catalog: "catalog_match",
  discovering_sources: "documentation_discovery",
  retrieving_sources: "resource_retrieval",
  normalizing_evidence: "source_inspection",
  verifying_identity: "source_inspection",
  discovering_cad: "documentation_discovery",
  retrieving_cad: "resource_retrieval",
  converting_cad: "cad_conversion",
  building_fallback: "geometry_build",
  validating_geometry: "geometry_validation",
  compiling_cards: "catalog_publication",
  publishing: "catalog_publication",
};

function stableJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function operationOrigin(operation: PlannedApplicationOperation): ExecutedOperationOrigin {
  if (operation.adapterMode === "fixture") return "fixture";
  if (operation.adapterMode === "simulated") return "simulated";
  return operation.execution === "local" ? "local" : "real";
}

function budgetFailure(error: BudgetGuardError): OrchestrationFailure {
  if (error.code === "authorization_required") {
    return { category: "authorization_required", code: error.code, message: error.message, retryable: true };
  }
  if (error.code === "budget_exceeded") {
    return { category: "budget_exceeded", code: error.code, message: error.message, retryable: true };
  }
  if (error.code === "authorization_inactive" || error.code === "authorization_mismatch") {
    return { category: "authorization_rejected", code: error.code, message: error.message, retryable: true };
  }
  return { category: "internal_error", code: error.code, message: error.message, retryable: true };
}

function failureOf(error: unknown): OrchestrationFailure {
  if (error instanceof BudgetGuardError) return budgetFailure(error);
  if (error instanceof OrchestrationStageError) {
    return {
      category: error.category,
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    };
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return { category: "interrupted", code: "operation_aborted", message: error.message, retryable: true };
  }
  return {
    category: "internal_error",
    code: "unhandled_stage_failure",
    message: error instanceof Error ? error.message : "Unhandled orchestration stage failure",
    retryable: false,
  };
}

function isAuthorizationBlock(error: unknown): boolean {
  return error instanceof BudgetGuardError
    && ["authorization_required", "authorization_inactive", "authorization_mismatch", "budget_exceeded"]
      .includes(error.code);
}

/**
 * Coordinates one board-neutral C-G application run. Stage ports own domain persistence;
 * this service owns ordering, guarded invocation, job transitions, pause/resume, and audit.
 */
export class CatalogAnalysisOrchestrator {
  private readonly now: () => string;
  private readonly monotonicNowMs: () => number;
  private readonly nextId: () => string;

  constructor(
    private readonly ports: CatalogAnalysisOrchestratorPorts,
    options: CatalogAnalysisOrchestratorOptions = {},
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.monotonicNowMs = options.monotonicNowMs ?? (() => Date.now());
    this.nextId = options.nextId ?? randomUUID;
  }

  async start(
    identificationResult: unknown,
    input: { readonly correlationId: string; readonly authorizationId?: string | null },
    signal: AbortSignal = new AbortController().signal,
  ): Promise<CatalogAnalysisRunResult> {
    const ingested = this.ports.ingestion.ingest(identificationResult);
    return this.run({
      analysisVersionId: ingested.analysis.analysis.id,
      jobId: ingested.job.id,
      correlationId: input.correlationId,
      authorizationId: input.authorizationId ?? null,
    }, signal);
  }

  async resume(
    input: {
      readonly jobId: string;
      readonly correlationId: string;
      readonly authorizationId?: string | null;
    },
    signal: AbortSignal = new AbortController().signal,
  ): Promise<CatalogAnalysisRunResult> {
    const job = this.requireJob(input.jobId);
    return this.run({
      analysisVersionId: job.analysis_version_id,
      jobId: job.id,
      correlationId: input.correlationId,
      authorizationId: input.authorizationId ?? null,
    }, signal);
  }

  private async run(
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<CatalogAnalysisRunResult> {
    let job = this.requireJob(context.jobId);
    if (TERMINAL_STATES.has(job.state)) return this.result(job, null);
    if (job.state === "queued") {
      job = this.transition(job, "matching_catalog", "orchestration_started", "matching_catalog");
    } else if (job.state === "blocked_authorization" || job.state === "retryable_failure") {
      job = this.restoreResumableStage(job);
    }

    while (!TERMINAL_STATES.has(job.state)) {
      if (job.state === "blocked_authorization" || job.state === "retryable_failure") {
        job = this.restoreResumableStage(job);
      }
      const stage = job.state;
      if (!RESUMABLE_STATES.has(stage)) {
        throw new OrchestrationStageError(
          "conflict",
          "unsupported_job_state",
          `Job ${job.id} cannot run from ${stage}`,
          false,
        );
      }

      const startedAt = this.now();
      const startedMs = this.monotonicNowMs();
      try {
        const completed = await this.executeStage(stage, context, signal);
        const durationMs = Math.max(0, Math.round(this.monotonicNowMs() - startedMs));
        this.recordStage(context, stage, startedAt, durationMs, completed.outcome, null);
        job = this.transition(
          this.requireJob(job.id),
          completed.nextState,
          completed.reasonCode,
          completed.nextState === "ready" || completed.nextState === "partial" ? null : completed.nextState,
          completed.catalogEntryId,
        );
      } catch (error) {
        const failure = failureOf(error);
        const blocked = isAuthorizationBlock(error);
        const failureState: ProcessingJobState = blocked
          ? "blocked_authorization"
          : failure.retryable ? "retryable_failure" : "failed";
        const durationMs = Math.max(0, Math.round(this.monotonicNowMs() - startedMs));
        this.recordStage(context, stage, startedAt, durationMs, null, failure);
        job = this.transition(
          this.requireJob(job.id),
          failureState,
          failure.code,
          failureState === "failed" ? null : stage,
        );
        return this.result(job, failure);
      }
    }
    return this.result(job, null);
  }

  private async executeStage(
    stage: ProcessingJobState,
    context: OrchestrationContext,
    signal: AbortSignal,
  ): Promise<{
    readonly nextState: ProcessingJobState;
    readonly reasonCode: string;
    readonly catalogEntryId?: string | null;
    readonly outcome: StageOutcome;
  }> {
    switch (stage) {
      case "matching_catalog": {
        const identity = await this.executePlan(
          await this.ports.identityVerification.plan(context, "catalog_match", signal),
          signal,
        );
        const match = await this.executePlan(await this.ports.catalogMatching.plan(context, identity, signal), signal);
        return {
          nextState: match.decision === "reuse" ? "publishing" : "discovering_sources",
          reasonCode: match.decision === "reuse" ? "catalog_reuse_accepted" : "catalog_reuse_not_accepted",
          ...(match.catalogEntryId === null ? {} : { catalogEntryId: match.catalogEntryId }),
          outcome: match,
        };
      }
      case "discovering_sources": {
        const outcome = await this.executePlan(await this.ports.documentationPlanning.planOfficialFirst(context, signal), signal);
        return { nextState: "retrieving_sources", reasonCode: "official_first_plan_completed", outcome };
      }
      case "retrieving_sources": {
        const outcome = await this.executePlan(await this.ports.sourceRetrieval.plan(context, signal), signal);
        return { nextState: "normalizing_evidence", reasonCode: "source_retrieval_completed", outcome };
      }
      case "normalizing_evidence": {
        const inspection = await this.executePlan(await this.ports.findingInspection.plan(context, signal), signal);
        const outcome = await this.executePlan(
          await this.ports.evidenceNormalization.plan(context, inspection, signal),
          signal,
        );
        return { nextState: "verifying_identity", reasonCode: "evidence_resolution_completed", outcome };
      }
      case "verifying_identity": {
        const outcome = await this.executePlan(
          await this.ports.identityVerification.plan(context, "post_evidence", signal),
          signal,
        );
        return { nextState: "discovering_cad", reasonCode: "identity_verification_completed", outcome };
      }
      case "discovering_cad": {
        const outcome = await this.executePlan(await this.ports.cadSelection.planAfterDiscovery(context, signal), signal);
        return {
          nextState: outcome.next === "retrieve" ? "retrieving_cad" : "building_fallback",
          reasonCode: `cad_${outcome.cadStatus}`,
          outcome,
        };
      }
      case "retrieving_cad": {
        await this.executePlan(await this.ports.cadRetrieval.plan(context, signal), signal);
        const outcome = await this.executePlan(await this.ports.cadSelection.planAfterRetrieval(context, signal), signal);
        return {
          nextState: outcome.next === "convert" ? "converting_cad" : "building_fallback",
          reasonCode: `cad_${outcome.cadStatus}`,
          outcome,
        };
      }
      case "converting_cad": {
        const outcome = await this.executePlan(await this.ports.cadConversion.plan(context, signal), signal);
        return {
          nextState: outcome.next === "validate" ? "validating_geometry" : "building_fallback",
          reasonCode: `cad_${outcome.cadStatus}`,
          outcome,
        };
      }
      case "building_fallback": {
        const outcome = await this.executePlan(await this.ports.fallbackGeometry.plan(context, signal), signal);
        return { nextState: "validating_geometry", reasonCode: "evidence_backed_fallback_built", outcome };
      }
      case "validating_geometry": {
        const outcome = await this.executePlan(await this.ports.geometryValidation.plan(context, signal), signal);
        return { nextState: "compiling_cards", reasonCode: "geometry_validation_completed", outcome };
      }
      case "compiling_cards": {
        const outcome = await this.executePlan(await this.ports.learningProjection.plan(context, signal), signal);
        return { nextState: "publishing", reasonCode: "learning_projection_completed", outcome };
      }
      case "publishing": {
        const outcome = await this.executePlan(await this.ports.publication.plan(context, signal), signal);
        return {
          nextState: outcome.state,
          reasonCode: outcome.state === "ready" ? "catalog_publication_ready" : "catalog_publication_partial",
          catalogEntryId: outcome.catalogEntryId,
          outcome,
        };
      }
      default:
        throw new OrchestrationStageError(
          "conflict",
          "unsupported_job_state",
          `Job stage ${stage} is not executable`,
          false,
        );
    }
  }

  private async executePlan<T>(
    plan: ApplicationStagePlan<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const ids = new Set<string>();
    const executed: ExecutedApplicationOperation[] = [];
    for (const operation of plan.operations) {
      if (ids.has(operation.id)) {
        throw new OrchestrationStageError("conflict", "duplicate_operation_id", `Duplicate operation ${operation.id}`, false);
      }
      ids.add(operation.id);
      if (signal.aborted) throw new DOMException("Operation aborted", "AbortError");
      const external = operation.execution !== "local";
      if (!external) {
        if (operation.budgetRequest !== null) {
          throw new OrchestrationStageError(
            "conflict",
            "local_operation_has_budget_request",
            `Local operation ${operation.id} cannot consume a reservation`,
            false,
          );
        }
        const result = await operation.execute(null, signal);
        executed.push({ id: operation.id, kind: operation.kind, origin: operationOrigin(operation), value: result.value });
        continue;
      }
      if (operation.adapterMode !== "production") {
        throw new OrchestrationStageError(
          "conflict",
          "fake_external_operation_forbidden",
          `Fixture or simulated operation ${operation.id} cannot be presented as real external work`,
          false,
        );
      }
      const budget = operation.budgetRequest;
      if (budget === null) {
        throw new BudgetGuardError(
          "authorization_required",
          `External operation ${operation.id} requires an applicable Budget_Authorization`,
        );
      }
      if (budget.operationId !== operation.id || budget.operationKind !== operation.kind) {
        throw new OrchestrationStageError(
          "authorization_required",
          "external_operation_without_exact_reservation_request",
          `External operation ${operation.id} lacks an exact BudgetGuard request`,
          true,
        );
      }
      const value = await this.ports.budgetGuard.invoke(budget, async (capability) =>
        operation.execute(capability, signal));
      executed.push({ id: operation.id, kind: operation.kind, origin: "real", value });
    }
    return plan.complete(executed, signal);
  }

  private restoreResumableStage(job: ProcessingJob): ProcessingJob {
    const target = job.current_step;
    if (target === null || !RESUMABLE_STATES.has(target as ProcessingJobState)) {
      throw new OrchestrationStageError(
        "conflict",
        "resume_stage_missing",
        `Job ${job.id} does not retain a resumable stage`,
        false,
      );
    }
    let current = job;
    if (current.state === "blocked_authorization") {
      current = this.transition(current, "retryable_failure", "authorization_resume_requested", target as ProcessingJobState);
    }
    return this.transition(current, target as ProcessingJobState, "retry_started", target as ProcessingJobState);
  }

  private transition(
    job: ProcessingJob,
    to: ProcessingJobState,
    reasonCode: string,
    currentStep: ProcessingJobState | null,
    catalogEntryId?: string | null,
  ): ProcessingJob {
    return this.ports.jobs.transition({
      jobId: job.id,
      from: job.state,
      to,
      reasonCode,
      occurredAt: this.now(),
      currentStep,
      ...(catalogEntryId === undefined ? {} : { catalogEntryId }),
    });
  }

  private requireJob(jobId: string): ProcessingJob {
    const job = this.ports.jobs.get(jobId);
    if (job === null) {
      throw new OrchestrationStageError("not_found", "job_not_found", `Job ${jobId} was not found`, false);
    }
    return job;
  }

  private recordStage(
    context: OrchestrationContext,
    stage: ProcessingJobState,
    startedAt: string,
    durationMs: number,
    outcome: StageOutcome | null,
    failure: OrchestrationFailure | null,
  ): void {
    if (!(stage in OPERATION_KIND_BY_STATE)) return;
    const kind = OPERATION_KIND_BY_STATE[stage as keyof typeof OPERATION_KIND_BY_STATE];
    const input: OperationalRecordInput = {
      id: this.nextId(),
      analysisVersionId: context.analysisVersionId,
      kind,
      inputFingerprint: fingerprint({
        orchestrator: CATALOG_ANALYSIS_ORCHESTRATOR_VERSION,
        analysisVersionId: context.analysisVersionId,
        jobId: context.jobId,
        stage,
      }),
      correlationId: context.correlationId,
      startedAt,
      durationMs,
      result: failure === null ? (outcome?.partial === true ? "partial" : "succeeded") : (
        failure.category === "authorization_required"
        || failure.category === "authorization_rejected"
        || failure.category === "budget_exceeded"
          ? "blocked"
          : "failed"
      ),
      warnings: outcome?.warnings ?? [],
      failure: failure === null ? null : {
        category: failure.category,
        code: failure.code,
        message: failure.message,
        retryable: failure.retryable,
        context: { stage },
      },
      relatedVersionIds: [context.analysisVersionId],
      metadata: {
        job_id: context.jobId,
        stage,
        output_reference_id: outcome?.referenceId ?? null,
      },
    };
    this.ports.operationalRecorder.record(input);
  }

  private result(job: ProcessingJob, failure: OrchestrationFailure | null): CatalogAnalysisRunResult {
    return {
      analysisVersionId: job.analysis_version_id,
      jobId: job.id,
      state: job.state,
      currentStep: job.current_step,
      catalogEntryId: job.catalog_entry_id,
      failure,
    };
  }
}

/** Adapter used by task 17.2 to connect JobRepository without exposing repositories to the coordinator. */
export interface ProcessingJobRepositoryPort {
  getById(id: string): ProcessingJob | null;
  appendTransition(
    transition: ProcessingTransition,
    options: { readonly currentStep: string | null; readonly catalogEntryId?: string | null },
  ): ProcessingTransition;
}

export class RepositoryOrchestrationJobPort implements OrchestrationJobPort {
  constructor(
    private readonly repository: ProcessingJobRepositoryPort,
    private readonly nextTransitionId: () => string = randomUUID,
  ) {}

  get(jobId: string): ProcessingJob | null {
    return this.repository.getById(jobId);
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
    this.repository.appendTransition({
      schema_version: "1.0",
      id: this.nextTransitionId(),
      job_id: input.jobId,
      from_state: input.from,
      to_state: input.to,
      reason_code: input.reasonCode,
      occurred_at: input.occurredAt,
    }, {
      currentStep: input.currentStep,
      ...(input.catalogEntryId === undefined ? {} : { catalogEntryId: input.catalogEntryId }),
    });
    const job = this.repository.getById(input.jobId);
    if (job === null) throw new Error(`Transitioned job ${input.jobId} was not found`);
    return job;
  }
}
