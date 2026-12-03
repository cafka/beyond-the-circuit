import {
  BudgetAuthorizationSchema,
  type BudgetAuthorization,
  type IsolationControls,
  type OperationLimits,
} from "@btc/shared";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BudgetGuard,
  OperationalRecorder,
  type BudgetedOperationRequest,
  type ProviderRateBasis,
} from "../src/catalog/application";
import {
  BudgetRepository,
  CreditRepository,
  OperationRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import {
  DeterministicIdGenerator,
  FakeClock,
  installDenyAllNetworkGuard,
  type DenyAllNetworkGuard,
} from "./support/deterministic";

const V = "1.0" as const;
const START = "2026-09-01T00:00:00.000Z";
const VALID_UNTIL = "2099-01-01T00:00:00.000Z";
const RESOURCE = "https://example.invalid/versioned-provider-operation";
const RESERVATION_AMOUNT = 10_000;
const NANO_AMOUNT_SCALE = 1_000_000_000;
// Regression counterexample: fast-check seed -1219979414 exposed zero converter
// limits in this fixture before the usage-cost behavior could be evaluated.
const COUNTEREXAMPLE_SEED = -1_219_979_414;
const ISOLATION: IsolationControls = {
  workspace_policy: "isolated",
  process_policy: "sandboxed",
  network_egress_policy: "allow-listed",
  credential_policy: "server-only",
};
const LIMITS: OperationLimits = {
  network_attempts: 4,
  conversion_attempts: 0,
  concurrent_operations: 1,
  redirects: 0,
  response_bytes: 1_000,
  decompressed_bytes: 1_000,
  operation_timeout_ms: 86_400_000,
  // Unused by this source-inspection property, but required by the complete
  // authorization contract and kept at restrictive positive bounds.
  converter_cpu_ms: 1,
  converter_output_bytes: 1,
};

type GeneratedMetric = Readonly<{
  name: string;
  unit: string;
  rateMicros: number;
  usageMillis: number;
  changedRateMicros: number;
  changedUsageMillis: number;
}>;

type GeneratedCostCase = Readonly<{
  currencyOrCredit: string;
  baseVersion: string;
  changedVersion: string;
  firstDurationMs: number;
  secondDurationMs: number;
  metrics: readonly GeneratedMetric[];
}>;

const currencyOrCreditArbitrary = fc.constantFrom(
  "USD",
  "EUR",
  "provider-credit",
  "gpu-second-credit",
);

const costCaseArbitrary: fc.Arbitrary<GeneratedCostCase> = fc.record({
  currencyOrCredit: currencyOrCreditArbitrary,
  baseVersion: fc.uuid().map((id) => `rates-${id}`),
  changedVersion: fc.uuid().map((id) => `rates-${id}`),
  firstDurationMs: fc.integer({ min: 0, max: 86_400_000 }),
  secondDurationMs: fc.integer({ min: 0, max: 86_400_000 }),
  metrics: fc.array(
    fc.record({
      unit: fc.constantFrom("token", "byte", "request", "compute-unit"),
      rateMicros: fc.integer({ min: 1, max: 500_000 }),
      usageMillis: fc.integer({ min: 0, max: 1_000_000 }),
      rateIncreaseMicros: fc.integer({ min: 1, max: 10_000 }),
      usageIncreaseMillis: fc.integer({ min: 1, max: 10_000 }),
    }),
    { minLength: 1, maxLength: 4 },
  ).map((metrics) => metrics.map((metric, index) => ({
    name: `metric-${index}`,
    unit: metric.unit,
    rateMicros: metric.rateMicros,
    usageMillis: metric.usageMillis,
    changedRateMicros: metric.rateMicros + metric.rateIncreaseMicros,
    changedUsageMillis: metric.usageMillis + metric.usageIncreaseMillis,
  }))),
});

let networkGuard: DenyAllNetworkGuard;

beforeEach(() => {
  networkGuard = installDenyAllNetworkGuard();
});

afterEach(() => {
  networkGuard.restore();
});

function authorization(id: string, currencyOrCredit: string): BudgetAuthorization {
  return BudgetAuthorizationSchema.parse({
    schema_version: V,
    id,
    kind: "paid_external",
    state: "active",
    preflight_manifest_id: null,
    preflight_manifest_version: null,
    preflight_manifest_sha256: null,
    reviewed_by_review_id: null,
    operation_kinds: ["source_inspection"],
    exact_resources: [RESOURCE],
    adapter_ids_and_versions: ["versioned-provider@1.0"],
    converter_id_and_version: null,
    allowed_formats: [],
    isolation: ISOLATION,
    limits: LIMITS,
    max_attempts: 3,
    max_amounts: [{ amount: RESERVATION_AMOUNT * 3, currency_or_credit: currencyOrCredit }],
    valid_from: START,
    valid_until: VALID_UNTIL,
    authorized_by: "property-test-owner",
    created_at: START,
  });
}

function operationRequest(
  authorizationId: string,
  operationId: string,
  currencyOrCredit: string,
): BudgetedOperationRequest {
  return {
    authorizationId,
    operationId,
    operationKind: "source_inspection",
    exactResource: RESOURCE,
    adapterIdAndVersion: "versioned-provider@1.0",
    converterIdAndVersion: null,
    format: null,
    conservativeAmount: RESERVATION_AMOUNT,
    currencyOrCredit,
    isolation: ISOLATION,
    limits: LIMITS,
    correlationId: `correlation-${operationId}`,
  };
}

function rateBasis(
  version: string,
  currencyOrCredit: string,
  metrics: readonly GeneratedMetric[],
  changed: boolean,
): ProviderRateBasis {
  return {
    version,
    currencyOrCredit,
    rates: metrics.map((metric) => ({
      metricName: metric.name,
      unit: metric.unit,
      amountPerUnit: (changed ? metric.changedRateMicros : metric.rateMicros) / 1_000_000,
    })),
  };
}

function providerUsage(metrics: readonly GeneratedMetric[], changed: boolean) {
  return metrics.map((metric) => ({
    name: metric.name,
    unit: metric.unit,
    quantity: (changed ? metric.changedUsageMillis : metric.usageMillis) / 1_000,
  }));
}

function exactFormulaAtNanoPrecision(metrics: readonly GeneratedMetric[], changed: boolean): number {
  const numerator = metrics.reduce(
    (total, metric) => total
      + BigInt(changed ? metric.changedRateMicros : metric.rateMicros)
        * BigInt(changed ? metric.changedUsageMillis : metric.usageMillis),
    0n,
  );
  return Number(numerator) / NANO_AMOUNT_SCALE;
}

function conservativelyRoundNanoAmount(amount: number): number {
  const scaled = amount * NANO_AMOUNT_SCALE;
  const floatingPointTolerance = Number.EPSILON * Math.max(1, Math.abs(scaled)) * 4;
  return Math.ceil(scaled - floatingPointTolerance) / NANO_AMOUNT_SCALE;
}

function createGuard(
  connection: ReturnType<typeof createTemporaryCatalogDatabase>["connection"],
  clock: FakeClock,
  idPrefix: string,
  basis: ProviderRateBasis,
): BudgetGuard {
  const ids = new DeterministicIdGenerator(idPrefix);
  return new BudgetGuard({
    connection,
    recorder: new OperationalRecorder({ repository: new OperationRepository(connection) }),
    now: clock.nowIso,
    nextId: ids.next,
    rateBases: [basis],
  });
}

describe("Feature: board-documentation-3d-catalog, Property 21: Cost depends on rates and usage, not duration", () => {
  it("derives charges only from versioned rates and usage while retaining unknown usage", async () => {
    // **Validates: Requirements 9.6**
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-usage-cost-property" });
    runCatalogMigrations(temporary.connection);
    const clock = new FakeClock(START);
    let caseNumber = 0;

    try {
      await fc.assert(
        fc.asyncProperty(costCaseArbitrary, async (generated) => {
          caseNumber += 1;
          clock.set(START);
          const baseAuthorizationId = `base-authorization-${caseNumber}`;
          const changedAuthorizationId = `changed-authorization-${caseNumber}`;
          const budgets = new BudgetRepository(temporary.connection);
          budgets.saveAuthorization(authorization(baseAuthorizationId, generated.currencyOrCredit));
          budgets.saveAuthorization(authorization(changedAuthorizationId, generated.currencyOrCredit));

          const baseGuard = createGuard(
            temporary.connection,
            clock,
            `base-${caseNumber}`,
            rateBasis(generated.baseVersion, generated.currencyOrCredit, generated.metrics, false),
          );
          const usage = providerUsage(generated.metrics, false);

          await baseGuard.invoke(
            operationRequest(baseAuthorizationId, `same-usage-a-${caseNumber}`, generated.currencyOrCredit),
            () => {
              clock.advanceBy(generated.firstDurationMs);
              return { value: null, providerUsage: usage };
            },
          );
          await baseGuard.invoke(
            operationRequest(baseAuthorizationId, `same-usage-b-${caseNumber}`, generated.currencyOrCredit),
            () => {
              clock.advanceBy(generated.secondDurationMs);
              return { value: null, providerUsage: usage };
            },
          );
          await baseGuard.invoke(
            operationRequest(baseAuthorizationId, `unknown-usage-${caseNumber}`, generated.currencyOrCredit),
            () => ({ value: null, providerUsage: null }),
          );

          const baseCredits = new CreditRepository(temporary.connection)
            .listByAuthorization(baseAuthorizationId);
          const firstSettlement = baseCredits.find(
            (record) => record.operation_id === `same-usage-a-${caseNumber}` && record.kind === "settlement",
          );
          const secondSettlement = baseCredits.find(
            (record) => record.operation_id === `same-usage-b-${caseNumber}` && record.kind === "settlement",
          );
          const retention = baseCredits.find(
            (record) => record.operation_id === `unknown-usage-${caseNumber}` && record.kind === "retention",
          );
          const expectedBaseCost = conservativelyRoundNanoAmount(
            exactFormulaAtNanoPrecision(generated.metrics, false),
          );

          expect(firstSettlement?.charged_amount).toBe(secondSettlement?.charged_amount);
          expect(conservativelyRoundNanoAmount(firstSettlement?.charged_amount ?? Number.NaN))
            .toBe(expectedBaseCost);
          expect(firstSettlement?.provider_usage_cost).toBe(firstSettlement?.charged_amount);
          expect(firstSettlement?.rate_basis_version).toBe(generated.baseVersion);
          expect(retention).toMatchObject({
            charged_amount: null,
            released_amount: null,
            provider_usage: null,
            provider_usage_cost: null,
            rate_basis_version: null,
            reserved_amount: RESERVATION_AMOUNT,
          });

          const changedGuard = createGuard(
            temporary.connection,
            clock,
            `changed-${caseNumber}`,
            rateBasis(generated.changedVersion, generated.currencyOrCredit, generated.metrics, true),
          );
          await changedGuard.invoke(
            operationRequest(changedAuthorizationId, `changed-${caseNumber}`, generated.currencyOrCredit),
            () => ({ value: null, providerUsage: providerUsage(generated.metrics, true) }),
          );
          const changedSettlement = new CreditRepository(temporary.connection)
            .listByAuthorization(changedAuthorizationId)
            .find((record) => record.kind === "settlement");
          const expectedChangedCost = conservativelyRoundNanoAmount(
            exactFormulaAtNanoPrecision(generated.metrics, true),
          );

          expect(conservativelyRoundNanoAmount(changedSettlement?.charged_amount ?? Number.NaN))
            .toBe(expectedChangedCost);
          expect(changedSettlement?.provider_usage_cost).toBe(changedSettlement?.charged_amount);
          expect(changedSettlement?.rate_basis_version).toBe(generated.changedVersion);
          expect(expectedChangedCost).toBeGreaterThan(expectedBaseCost);
        }),
        { numRuns: 100, seed: COUNTEREXAMPLE_SEED },
      );
    } finally {
      temporary.close();
    }
  });
});
