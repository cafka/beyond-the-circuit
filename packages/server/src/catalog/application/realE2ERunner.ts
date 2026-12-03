import { randomUUID } from "node:crypto";
import type {
  BudgetAuthorization,
  OperationKind,
  PreflightManifest,
  PreflightReview,
} from "@btc/shared";
import type { CatalogAnalysisRunResult } from "./catalogAnalysisOrchestrator";
import {
  type OfflinePreflightContext,
  type RealE2EAdmissionResult,
  RealE2EPreflightCoordinator,
} from "./realE2EPreflightCoordinator";

export type RealE2EStepClassification = "real" | "fixture" | "simulated" | "skipped" | "unauthorized" | "failed";

export interface RealE2EOperationEvidence {
  readonly operationKind: OperationKind;
  readonly exactResource: string;
  readonly classification: Exclude<RealE2EStepClassification, "skipped">;
  readonly succeeded: boolean;
  readonly reservationId: string | null;
  readonly detail: string | null;
}

export interface RealE2EStepReport {
  readonly operationKind: OperationKind | "catalog_result";
  readonly exactResource: string | null;
  readonly requiredAttempts: number;
  readonly completedAttempts: number;
  readonly classification: RealE2EStepClassification;
  readonly detail: string | null;
}

export interface RealCatalogOrchestratorPort {
  start(
    identificationResult: unknown,
    input: { readonly correlationId: string; readonly authorizationId: string },
    signal?: AbortSignal,
  ): Promise<CatalogAnalysisRunResult>;
}

/** Reads persisted operation/reservation evidence after orchestration; it performs no operation itself. */
export interface RealE2EOperationEvidencePort {
  listForRun(input: {
    readonly analysisVersionId: string;
    readonly authorizationId: string;
    readonly manifest: PreflightManifest;
  }): readonly RealE2EOperationEvidence[] | Promise<readonly RealE2EOperationEvidence[]>;
}

export interface RealE2ERunReport {
  readonly admission: RealE2EAdmissionResult;
  readonly orchestration: CatalogAnalysisRunResult;
  readonly classification: "real" | "unvalidated" | "failed";
  readonly catalogUrl: string | null;
  readonly viewerUrl: string | null;
  readonly steps: readonly RealE2EStepReport[];
}

export interface RealE2ERunnerOptions {
  readonly preflight: RealE2EPreflightCoordinator;
  readonly orchestrator: RealCatalogOrchestratorPort;
  readonly operationEvidence: RealE2EOperationEvidencePort;
  readonly publicBaseUrl: string;
  readonly nextCorrelationId?: () => string;
}

function resultStep(result: CatalogAnalysisRunResult, requiredOperationsAreReal: boolean): RealE2EStepReport {
  const succeeded = result.failure === null && (result.state === "ready" || result.state === "partial");
  const catalogIsReal = result.state === "ready" && result.failure === null && requiredOperationsAreReal;
  return {
    operationKind: "catalog_result",
    exactResource: null,
    requiredAttempts: 1,
    completedAttempts: succeeded ? 1 : 0,
    classification: catalogIsReal ? "real" : "failed",
    detail: result.failure?.message
      ?? (result.state === "partial"
        ? "Catalog orchestration completed only partially"
        : requiredOperationsAreReal ? null : "Catalog output includes a non-real, skipped, failed, or unauthorized required operation"),
  };
}

function operationStep(
  operation: PreflightManifest["operations"][number],
  evidence: readonly RealE2EOperationEvidence[],
): RealE2EStepReport {
  const matching = evidence.filter((item) =>
    item.operationKind === operation.operation_kind && item.exactResource === operation.exact_resource
  );
  if (matching.length === 0) {
    return {
      operationKind: operation.operation_kind,
      exactResource: operation.exact_resource,
      requiredAttempts: operation.required_attempts,
      completedAttempts: 0,
      classification: "skipped",
      detail: "No persisted operation evidence was found",
    };
  }
  const completed = matching.filter((item) => item.succeeded).length;
  const failed = matching.find((item) => !item.succeeded);
  const nonReal = matching.find((item) => item.classification !== "real");
  const missingReservation = matching.find((item) => item.reservationId === null);
  let classification: RealE2EStepClassification = "real";
  let detail: string | null = null;
  if (failed !== undefined) {
    classification = "failed";
    detail = failed.detail ?? "The operation failed";
  } else if (nonReal !== undefined) {
    classification = nonReal.classification;
    detail = nonReal.detail ?? "The operation did not use a real resource";
  } else if (missingReservation !== undefined) {
    classification = "unauthorized";
    detail = "The real operation has no persisted attempt reservation";
  } else if (matching.length !== operation.required_attempts) {
    classification = "skipped";
    detail = "Completed attempt count does not match the reviewed manifest";
  }
  return {
    operationKind: operation.operation_kind,
    exactResource: operation.exact_resource,
    requiredAttempts: operation.required_attempts,
    completedAttempts: completed,
    classification,
    detail,
  };
}

/** Runs the existing catalog orchestrator only after complete offline admission. */
export class RealE2ERunner {
  private readonly nextCorrelationId: () => string;

  constructor(private readonly options: RealE2ERunnerOptions) {
    this.nextCorrelationId = options.nextCorrelationId ?? (() => `real-e2e-${randomUUID()}`);
  }

  async run(input: {
    readonly manifest: PreflightManifest;
    readonly review: PreflightReview;
    readonly authorization: BudgetAuthorization;
    readonly context: OfflinePreflightContext;
    readonly requestedAt?: string;
    readonly signal?: AbortSignal;
  }): Promise<RealE2ERunReport> {
    const admission = await this.options.preflight.admit({
      manifest: input.manifest,
      review: input.review,
      authorization: input.authorization,
      context: input.context,
      ...(input.requestedAt === undefined ? {} : { requestedAt: input.requestedAt }),
    });
    const orchestration = await this.options.orchestrator.start(
      admission.identificationResult,
      {
        correlationId: this.nextCorrelationId(),
        authorizationId: admission.authorization.id,
      },
      input.signal,
    );
    const evidence = await this.options.operationEvidence.listForRun({
      analysisVersionId: orchestration.analysisVersionId,
      authorizationId: admission.authorization.id,
      manifest: admission.manifest,
    });
    const operationSteps = admission.manifest.operations.map((operation) => operationStep(operation, evidence));
    const requiredOperationsAreReal = operationSteps.every((step) => step.classification === "real");
    const steps = [
      ...operationSteps,
      resultStep(orchestration, requiredOperationsAreReal),
    ];
    const allReal = orchestration.state === "ready"
      && orchestration.failure === null
      && requiredOperationsAreReal;
    const classification = allReal
      ? "real" as const
      : orchestration.failure === null ? "unvalidated" as const : "failed" as const;
    const base = new URL(this.options.publicBaseUrl);
    const catalogUrl = orchestration.catalogEntryId === null
      ? null
      : new URL(`/catalog/${encodeURIComponent(orchestration.catalogEntryId)}?version=${encodeURIComponent(orchestration.analysisVersionId)}`, base).href;
    const viewerUrl = catalogUrl;
    return { admission, orchestration, classification, catalogUrl, viewerUrl, steps };
  }
}
