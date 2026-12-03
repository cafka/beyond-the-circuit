import { createHash } from "node:crypto";
import {
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  type AttemptReservation,
  type BudgetAuthorization,
  type CreditRecord,
  type IsolationControls,
  type OperationKind,
  type PreflightOperationLimits,
  type RequestHeaderProfileReference,
} from "@btc/shared";
import {
  BudgetRepository,
  CreditRepository,
  OperationRepository,
  OperationalRepositoryError,
} from "../infrastructure/sqlite/operationalRepositories";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../ports";
import { OperationalRecorder } from "./operationalRecorder";

type ProviderUsageMetric = {
  readonly name: string;
  readonly quantity: number;
  readonly unit: string;
};

const LIMIT_KEYS: ReadonlyArray<keyof PreflightOperationLimits> = [
  "network_attempts",
  "conversion_attempts",
  "concurrent_operations",
  "redirects",
  "response_bytes",
  "decompressed_bytes",
  "operation_timeout_ms",
  "converter_cpu_ms",
  "converter_output_bytes",
];

const CAPABILITY_BRAND: unique symbol = Symbol("BudgetGuardReservationCapability");

export type BudgetGuardErrorCode =
  | "authorization_required"
  | "authorization_inactive"
  | "authorization_mismatch"
  | "budget_exceeded"
  | "rate_unavailable"
  | "settlement_failed";

export class BudgetGuardError extends Error {
  constructor(
    readonly code: BudgetGuardErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "BudgetGuardError";
  }
}

export interface BudgetedOperationRequest {
  readonly authorizationId: string;
  readonly operationId: string;
  readonly operationKind: OperationKind;
  readonly exactResource: string;
  readonly adapterIdAndVersion: string | null;
  readonly converterIdAndVersion: string | null;
  readonly format: string | null;
  readonly requestHeaderProfile?: RequestHeaderProfileReference | null;
  readonly conservativeAmount: number;
  readonly currencyOrCredit: string;
  readonly isolation: IsolationControls;
  readonly limits: PreflightOperationLimits;
  readonly correlationId: string;
  readonly analysisVersionId?: string | null;
}

/**
 * Unforgeable compile-time capability passed only after the reservation and its
 * first credit record have committed. External adapters should accept this
 * capability rather than exposing an unguarded connect/execute method.
 */
export interface ReservedExternalOperationCapability {
  readonly authorizationId: string;
  readonly operationId: string;
  readonly reservationId: string;
  readonly operationKind: OperationKind;
  readonly exactResource: string;
  readonly reservedAmount: number;
  readonly currencyOrCredit: string;
  readonly [CAPABILITY_BRAND]: true;
}

export interface ExternalInvocationResult<T> {
  readonly value: T;
  /** null means the provider omitted usage and activates conservative retention. */
  readonly providerUsage: readonly ProviderUsageMetric[] | null;
}

export interface ProviderRate {
  readonly metricName: string;
  readonly unit: string;
  readonly amountPerUnit: number;
}

export interface ProviderRateBasis {
  readonly version: string;
  readonly currencyOrCredit: string;
  readonly rates: readonly ProviderRate[];
}

export interface BudgetGuardOptions {
  readonly connection: SqliteConnectionPort;
  readonly recorder: OperationalRecorder;
  readonly now: () => string;
  readonly nextId: () => string;
  readonly rateBases?: readonly ProviderRateBasis[];
  readonly unknownUsagePolicy?: "retain_reservation";
}

export interface BudgetInvocationGuard {
  invoke<T>(
    request: BudgetedOperationRequest,
    externalOperation: (
      capability: ReservedExternalOperationCapability,
    ) => Promise<ExternalInvocationResult<T>> | ExternalInvocationResult<T>,
  ): Promise<T>;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sameIsolation(left: IsolationControls, right: IsolationControls): boolean {
  return left.workspace_policy === right.workspace_policy
    && left.process_policy === right.process_policy
    && left.network_egress_policy === right.network_egress_policy
    && left.credential_policy === right.credential_policy;
}

function requestHeaderProfileKey(profile: RequestHeaderProfileReference): string {
  return `${profile.id}@${profile.version}:${profile.sha256}`;
}

function validateFiniteNonNegative(value: number, field: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new BudgetGuardError("authorization_mismatch", `${field} must be finite and non-negative`);
  }
}

function repositoryErrorCode(error: unknown): BudgetGuardErrorCode {
  if (!(error instanceof OperationalRepositoryError)) return "authorization_mismatch";
  if (error.code === "authorization_inactive") return "authorization_inactive";
  if (error.code === "budget_exceeded") return "budget_exceeded";
  return "authorization_mismatch";
}

function settlementState(kind: CreditRecord["kind"]): AttemptReservation["state"] {
  if (kind === "settlement") return "settled";
  if (kind === "release") return "released";
  if (kind === "retention") return "retained";
  return "rejected";
}

export class BudgetGuard implements BudgetInvocationGuard {
  private readonly budgets: BudgetRepository;
  private readonly credits: CreditRepository;
  private readonly operations: OperationRepository;
  private readonly rateBases: readonly ProviderRateBasis[];
  private readonly unknownUsagePolicy: "retain_reservation";

  constructor(private readonly options: BudgetGuardOptions) {
    this.budgets = new BudgetRepository(options.connection);
    this.credits = new CreditRepository(options.connection, this.budgets);
    this.operations = new OperationRepository(options.connection);
    this.rateBases = options.rateBases ?? [];
    this.unknownUsagePolicy = options.unknownUsagePolicy ?? "retain_reservation";
    this.assertRateConfiguration();
  }

  async invoke<T>(
    request: BudgetedOperationRequest,
    externalOperation: (
      capability: ReservedExternalOperationCapability,
    ) => Promise<ExternalInvocationResult<T>> | ExternalInvocationResult<T>,
  ): Promise<T> {
    const reservation = this.reserve(request);
    const capability = Object.freeze({
      authorizationId: reservation.authorization_id,
      operationId: reservation.operation_id,
      reservationId: reservation.id,
      operationKind: reservation.operation_kind,
      exactResource: reservation.exact_resource,
      reservedAmount: reservation.reserved_amount,
      currencyOrCredit: reservation.currency_or_credit,
      [CAPABILITY_BRAND]: true as const,
    });

    let outcome: ExternalInvocationResult<T>;
    try {
      outcome = await externalOperation(capability);
    } catch (externalError) {
      try {
        this.settle(request, reservation, null);
      } catch (settlementError) {
        throw new BudgetGuardError(
          "settlement_failed",
          "External operation failed and conservative retention could not be persisted",
          {
            cause: new AggregateError(
              [externalError, settlementError],
              "External operation and conservative retention both failed",
            ),
          },
        );
      }
      throw externalError;
    }

    try {
      this.settle(request, reservation, outcome.providerUsage);
    } catch (error) {
      if (this.credits.listByReservation(reservation.id).length === 1) {
        this.settle(request, reservation, null);
      }
      throw error;
    }
    return outcome.value;
  }

  private reserve(request: BudgetedOperationRequest): AttemptReservation {
    const startedAt = this.options.now();
    const operationFingerprint = fingerprint({
      authorizationId: request.authorizationId,
      operationId: request.operationId,
      operationKind: request.operationKind,
      exactResource: request.exactResource,
      adapterIdAndVersion: request.adapterIdAndVersion,
      converterIdAndVersion: request.converterIdAndVersion,
      format: request.format,
      requestHeaderProfile: request.requestHeaderProfile ?? null,
      conservativeAmount: request.conservativeAmount,
      currencyOrCredit: request.currencyOrCredit,
      isolation: request.isolation,
      limits: request.limits,
    });
    try {
      validateFiniteNonNegative(request.conservativeAmount, "conservativeAmount");
      const result = this.options.connection.transaction("immediate", (transaction) => {
        const availability = this.budgets.getAvailability(
          request.authorizationId,
          request.currencyOrCredit,
          transaction,
        );
        this.assertApplicable(request, availability.authorization, startedAt);
        const reservation: AttemptReservation = {
          schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
          id: this.options.nextId(),
          authorization_id: request.authorizationId,
          operation_id: request.operationId,
          operation_kind: request.operationKind,
          exact_resource: request.exactResource,
          adapter_id_and_version: request.adapterIdAndVersion,
          ...(request.requestHeaderProfile == null ? {} : { request_header_profile: request.requestHeaderProfile }),
          converter_id_and_version: request.converterIdAndVersion,
          format: request.format,
          reserved_amount: request.conservativeAmount,
          currency_or_credit: request.currencyOrCredit,
          attempt_number: availability.usedAttempts + 1,
          state: "reserved",
          created_at: startedAt,
        };
        const operation = this.options.recorder.prepare({
          id: this.options.nextId(),
          analysisVersionId: request.analysisVersionId ?? null,
          kind: "budget_reservation",
          inputFingerprint: operationFingerprint,
          correlationId: request.correlationId,
          startedAt,
          durationMs: 0,
          result: "succeeded",
          metadata: {
            authorization_id: request.authorizationId,
            operation_id: request.operationId,
            reservation_id: reservation.id,
            operation_kind: request.operationKind,
            currency_or_credit: request.currencyOrCredit,
            conservative_amount: request.conservativeAmount,
            request_header_profile_id: request.requestHeaderProfile?.id ?? null,
            request_header_profile_version: request.requestHeaderProfile?.version ?? null,
            request_header_profile_sha256: request.requestHeaderProfile?.sha256 ?? null,
          },
        });
        this.operations.append(operation, transaction);
        this.budgets.reserveAttempt({ reservation, now: startedAt }, transaction);
        const afterReservation = this.budgets.getAvailability(
          request.authorizationId,
          request.currencyOrCredit,
          transaction,
        );
        const credit: CreditRecord = {
          schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
          id: this.options.nextId(),
          authorization_id: request.authorizationId,
          reservation_id: reservation.id,
          operation_id: request.operationId,
          kind: "reservation",
          reserved_amount: request.conservativeAmount,
          charged_amount: null,
          released_amount: null,
          currency_or_credit: request.currencyOrCredit,
          provider_usage: null,
          provider_usage_cost: null,
          rate_basis_version: null,
          remaining_amount: afterReservation.remainingAmount,
          remaining_attempts: afterReservation.remainingAttempts,
          operational_record_id: operation.id,
          created_at: startedAt,
        };
        this.credits.append(credit, transaction);
        return { reservation, operation };
      });
      this.options.recorder.summarizePersisted(result.operation);
      return result.reservation;
    } catch (error) {
      const code = error instanceof BudgetGuardError ? error.code : repositoryErrorCode(error);
      this.recordRejection(request, startedAt, operationFingerprint, code, error);
      if (error instanceof BudgetGuardError) throw error;
      throw new BudgetGuardError(code, "External operation authorization was rejected", { cause: error });
    }
  }

  private assertApplicable(
    request: BudgetedOperationRequest,
    authorization: BudgetAuthorization,
    now: string,
  ): void {
    if (authorization.state !== "active"
      || Date.parse(now) < Date.parse(authorization.valid_from)
      || Date.parse(now) >= Date.parse(authorization.valid_until)) {
      throw new BudgetGuardError("authorization_inactive", "Authorization is inactive or outside its validity period");
    }
    const adapterMatches = request.adapterIdAndVersion === null
      ? true
      : authorization.adapter_ids_and_versions.includes(request.adapterIdAndVersion);
    const converterMatches = request.converterIdAndVersion === null
      ? true
      : request.converterIdAndVersion === authorization.converter_id_and_version;
    const hasExactlyOneExternalIdentity = (request.adapterIdAndVersion === null)
      !== (request.converterIdAndVersion === null);
    const formatMatches = authorization.allowed_formats.length === 0
      ? request.format === null
      : request.format !== null && authorization.allowed_formats.includes(request.format);
    const authorizedProfiles = authorization.request_header_profiles ?? [];
    const requestedProfile = request.requestHeaderProfile ?? null;
    const requestHeaderProfileMatches = request.adapterIdAndVersion === null
      ? requestedProfile === null
      : requestedProfile === null || authorizedProfiles.some((profile) =>
        requestHeaderProfileKey(profile) === requestHeaderProfileKey(requestedProfile));
    const scopeMatches = authorization.operation_kinds.includes(request.operationKind)
      && authorization.exact_resources.includes(request.exactResource)
      && adapterMatches
      && converterMatches
      && requestHeaderProfileMatches
      && formatMatches
      && sameIsolation(request.isolation, authorization.isolation)
      && LIMIT_KEYS.every((key) => {
        const requested = request.limits[key];
        const authorized = authorization.limits[key];
        return requested === undefined || (authorized !== undefined && requested <= authorized);
      });
    if (!scopeMatches || !hasExactlyOneExternalIdentity) {
      throw new BudgetGuardError("authorization_mismatch", "Operation scope, identity, format, isolation, or limits do not match authorization");
    }
  }

  private settle(
    request: BudgetedOperationRequest,
    reservation: AttemptReservation,
    providerUsage: readonly ProviderUsageMetric[] | null,
  ): void {
    const startedAt = this.options.now();
    const knownCost = providerUsage === null ? null : this.calculateUsageCost(reservation, providerUsage);
    const kind: CreditRecord["kind"] = knownCost === null ? "retention" : "settlement";
    const releasedAmount = knownCost === null ? null : reservation.reserved_amount - knownCost.amount;
    if (releasedAmount !== null && releasedAmount < -Number.EPSILON) {
      throw new BudgetGuardError("settlement_failed", "Provider usage exceeded the conservative reservation");
    }
    const operationFingerprint = fingerprint({
      reservationId: reservation.id,
      providerUsage,
      rateBasisVersion: knownCost?.rateBasisVersion ?? null,
      unknownUsagePolicy: this.unknownUsagePolicy,
    });
    try {
      const result = this.options.connection.transaction("immediate", (transaction) => {
        const availability = this.budgets.getAvailability(
          reservation.authorization_id,
          reservation.currency_or_credit,
          transaction,
        );
        const operation = this.options.recorder.prepare({
          id: this.options.nextId(),
          analysisVersionId: request.analysisVersionId ?? null,
          kind: "budget_settlement",
          inputFingerprint: operationFingerprint,
          correlationId: request.correlationId,
          startedAt,
          durationMs: 0,
          result: "succeeded",
          metadata: {
            authorization_id: reservation.authorization_id,
            operation_id: reservation.operation_id,
            reservation_id: reservation.id,
            settlement_kind: kind,
            reservation_state: settlementState(kind),
            usage_known: providerUsage !== null,
          },
        });
        this.operations.append(operation, transaction);
        const credit: CreditRecord = {
          schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
          id: this.options.nextId(),
          authorization_id: reservation.authorization_id,
          reservation_id: reservation.id,
          operation_id: reservation.operation_id,
          kind,
          reserved_amount: reservation.reserved_amount,
          charged_amount: knownCost?.amount ?? null,
          released_amount: releasedAmount === null ? null : Math.max(0, releasedAmount),
          currency_or_credit: reservation.currency_or_credit,
          provider_usage: providerUsage === null ? null : [...providerUsage],
          provider_usage_cost: knownCost?.amount ?? null,
          rate_basis_version: knownCost?.rateBasisVersion ?? null,
          remaining_amount: knownCost === null
            ? availability.remainingAmount
            : availability.remainingAmount + reservation.reserved_amount - knownCost.amount,
          remaining_attempts: availability.remainingAttempts,
          operational_record_id: operation.id,
          created_at: startedAt,
        };
        this.credits.append(credit, transaction);
        return operation;
      });
      this.options.recorder.summarizePersisted(result);
    } catch (error) {
      if (error instanceof BudgetGuardError) throw error;
      throw new BudgetGuardError("settlement_failed", "Atomic credit settlement failed", { cause: error });
    }
  }

  private calculateUsageCost(
    reservation: AttemptReservation,
    providerUsage: readonly ProviderUsageMetric[],
  ): { readonly amount: number; readonly rateBasisVersion: string } {
    const basis = this.rateBases.find((candidate) => candidate.currencyOrCredit === reservation.currency_or_credit);
    if (providerUsage.length === 0) {
      return { amount: 0, rateBasisVersion: basis?.version ?? "zero-usage" };
    }
    if (basis === undefined) {
      throw new BudgetGuardError("rate_unavailable", "No versioned provider rate basis matches reported usage");
    }
    let amount = 0;
    for (const usage of providerUsage) {
      const rate = basis.rates.find(
        (candidate) => candidate.metricName === usage.name && candidate.unit === usage.unit,
      );
      if (rate === undefined) {
        throw new BudgetGuardError("rate_unavailable", `No configured rate matches ${usage.name}/${usage.unit}`);
      }
      amount += usage.quantity * rate.amountPerUnit;
    }
    validateFiniteNonNegative(amount, "calculated usage cost");
    return { amount, rateBasisVersion: basis.version };
  }

  private recordRejection(
    request: BudgetedOperationRequest,
    startedAt: string,
    inputFingerprint: string,
    code: BudgetGuardErrorCode,
    error: unknown,
  ): void {
    this.options.recorder.record({
      id: this.options.nextId(),
      analysisVersionId: request.analysisVersionId ?? null,
      kind: "budget_reservation",
      inputFingerprint,
      correlationId: request.correlationId,
      startedAt,
      durationMs: 0,
      result: "blocked",
      failure: {
        category: "authorization_rejected",
        code,
        message: error instanceof Error ? error.message : "Authorization rejected",
        retryable: code !== "authorization_mismatch",
      },
      metadata: {
        authorization_id: request.authorizationId,
        operation_id: request.operationId,
        operation_kind: request.operationKind,
      },
    });
  }

  private assertRateConfiguration(): void {
    const basisKeys = new Set<string>();
    for (const basis of this.rateBases) {
      if (basis.version.trim().length === 0 || basis.currencyOrCredit.trim().length === 0) {
        throw new TypeError("Provider rate basis identifiers cannot be empty");
      }
      if (basisKeys.has(basis.currencyOrCredit)) {
        throw new TypeError(`Duplicate provider rate basis for ${basis.currencyOrCredit}`);
      }
      basisKeys.add(basis.currencyOrCredit);
      const rateKeys = new Set<string>();
      for (const rate of basis.rates) {
        validateFiniteNonNegative(rate.amountPerUnit, "amountPerUnit");
        const key = `${rate.metricName}\u0000${rate.unit}`;
        if (rateKeys.has(key)) throw new TypeError(`Duplicate provider rate ${rate.metricName}/${rate.unit}`);
        rateKeys.add(key);
      }
    }
  }
}

/** Deterministic test/default capability that cannot invoke its callback. */
export class DenyAllBudgetGuard implements BudgetInvocationGuard {
  async invoke<T>(
    _request: BudgetedOperationRequest,
    _externalOperation: (
      capability: ReservedExternalOperationCapability,
    ) => Promise<ExternalInvocationResult<T>> | ExternalInvocationResult<T>,
  ): Promise<T> {
    throw new BudgetGuardError("authorization_required", "Real external operations are disabled");
  }
}
