import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BudgetAuthorization, IsolationControls, OperationLimits } from "@btc/shared";
import {
  BudgetGuard,
  BudgetGuardError,
  DenyAllBudgetGuard,
  OperationalRecorder,
  type BudgetedOperationRequest,
  type ExternalInvocationResult,
  type ReservedExternalOperationCapability,
} from "../src/catalog/application";
import {
  BudgetRepository,
  CreditRepository,
  OperationRepository,
  createTemporaryCatalogDatabase,
  openCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import type { SqliteConnectionPort } from "../src/catalog/ports";
import {
  DeterministicIdGenerator,
  FakeClock,
  installDenyAllNetworkGuard,
  type DenyAllNetworkGuard as NetworkGuard,
} from "./support/deterministic";

const V = "1.0" as const;
const NOW = "2026-09-01T12:00:00.000Z";
const VALID_FROM = "2026-09-01T00:00:00.000Z";
const VALID_UNTIL = "2026-09-02T00:00:00.000Z";
const USD = "USD";
const CREDITS = "provider-credits";

const ISOLATION: IsolationControls = {
  workspace_policy: "isolated",
  process_policy: "sandboxed",
  network_egress_policy: "allow-listed",
  credential_policy: "server-only",
};

const LIMITS: OperationLimits = {
  network_attempts: 16,
  conversion_attempts: 4,
  concurrent_operations: 16,
  redirects: 2,
  response_bytes: 8_192,
  decompressed_bytes: 16_384,
  operation_timeout_ms: 5_000,
  converter_cpu_ms: 5_000,
  converter_output_bytes: 32_768,
};

const FREE_RESOURCES = Array.from(
  { length: 6 },
  (_, index) => `https://example.invalid/free/${index}`,
);
const PAID_RESOURCES = Array.from(
  { length: 8 },
  (_, index) => `provider://catalog-query/${index}`,
);
const KNOWN_RESOURCE = "provider://known-settlement";
const UNKNOWN_RESOURCE = "provider://unknown-settlement";
const CONVERTER_RESOURCE = "artifact://input-board-step";

interface GeneratedScenario {
  readonly freeAttemptLimit: number;
  readonly paidAttemptLimit: number;
  readonly paidMaximum: number;
  readonly paidItems: readonly {
    readonly estimateSeed: number;
    readonly chargeSeed: number;
    readonly outcome: "known" | "unknown" | "failure";
  }[];
  readonly knownReservation: number;
  readonly knownChargeSeed: number;
  readonly unknownReservation: number;
  readonly converterReservation: number;
}

interface PlannedInvocation {
  readonly boundary: "adapter" | "retriever" | "provider" | "external_converter";
  readonly request: BudgetedOperationRequest;
  readonly outcome: "known" | "unknown" | "failure";
  readonly charge: number;
  readonly applicable: boolean;
  readonly externalFailure: Error;
}

interface BoundaryInvocation {
  readonly boundary: PlannedInvocation["boundary"];
  readonly operationId: string;
  readonly reservationId: string;
}

const scenarioArbitrary: fc.Arbitrary<GeneratedScenario> = fc.record({
  freeAttemptLimit: fc.integer({ min: 1, max: 4 }),
  paidAttemptLimit: fc.integer({ min: 1, max: 4 }),
  paidMaximum: fc.integer({ min: 1, max: 20 }),
  paidItems: fc.tuple(...Array.from({ length: 8 }, () => fc.record({
    estimateSeed: fc.nat({ max: 100 }),
    chargeSeed: fc.nat({ max: 100 }),
    outcome: fc.constantFrom("known" as const, "unknown" as const, "failure" as const),
  }))),
  knownReservation: fc.integer({ min: 1, max: 12 }),
  knownChargeSeed: fc.nat({ max: 100 }),
  unknownReservation: fc.integer({ min: 0, max: 12 }),
  converterReservation: fc.integer({ min: 0, max: 12 }),
});

// Regression record for the minimal counterexample shrunk from seed 1526605017.
// The sole free attempt is admitted by free-0 (adapter), so free-1 (retriever)
// legitimately loses the attempt race and must not reach its external boundary.
const RETRIEVER_EXHAUSTION_COUNTEREXAMPLE: GeneratedScenario = {
  freeAttemptLimit: 1,
  paidAttemptLimit: 1,
  paidMaximum: 1,
  paidItems: Array.from({ length: 8 }, () => ({
    estimateSeed: 0,
    chargeSeed: 0,
    outcome: "known" as const,
  })),
  knownReservation: 1,
  knownChargeSeed: 0,
  unknownReservation: 0,
  converterReservation: 0,
};

let networkGuard: NetworkGuard;

beforeEach(() => {
  networkGuard = installDenyAllNetworkGuard();
});

afterEach(() => {
  networkGuard.restore();
});

function authorization(input: {
  readonly id: string;
  readonly kind: BudgetAuthorization["kind"];
  readonly operationKinds: BudgetAuthorization["operation_kinds"];
  readonly resources: readonly string[];
  readonly adapters: readonly string[];
  readonly converter: string | null;
  readonly formats: readonly string[];
  readonly maxAttempts: number;
  readonly maximum: number;
  readonly currency: string;
  readonly state?: BudgetAuthorization["state"];
  readonly validFrom?: string;
  readonly validUntil?: string;
}): BudgetAuthorization {
  return {
    schema_version: V,
    id: input.id,
    kind: input.kind,
    state: input.state ?? "active",
    preflight_manifest_id: null,
    preflight_manifest_version: null,
    preflight_manifest_sha256: null,
    reviewed_by_review_id: null,
    operation_kinds: [...input.operationKinds],
    exact_resources: [...input.resources],
    adapter_ids_and_versions: [...input.adapters],
    converter_id_and_version: input.converter,
    allowed_formats: [...input.formats],
    isolation: ISOLATION,
    limits: LIMITS,
    max_attempts: input.maxAttempts,
    max_amounts: [{ amount: input.maximum, currency_or_credit: input.currency }],
    valid_from: input.validFrom ?? VALID_FROM,
    valid_until: input.validUntil ?? VALID_UNTIL,
    authorized_by: "project-owner",
    created_at: VALID_FROM,
  };
}

function operationRequest(input: {
  readonly authorizationId: string;
  readonly operationId: string;
  readonly operationKind: BudgetedOperationRequest["operationKind"];
  readonly resource: string;
  readonly adapter?: string | null;
  readonly converter?: string | null;
  readonly format?: string | null;
  readonly amount: number;
  readonly currency: string;
  readonly isolation?: IsolationControls;
  readonly limits?: OperationLimits;
}): BudgetedOperationRequest {
  return {
    authorizationId: input.authorizationId,
    operationId: input.operationId,
    operationKind: input.operationKind,
    exactResource: input.resource,
    adapterIdAndVersion: input.adapter ?? null,
    converterIdAndVersion: input.converter ?? null,
    format: input.format ?? null,
    conservativeAmount: input.amount,
    currencyOrCredit: input.currency,
    isolation: input.isolation ?? ISOLATION,
    limits: input.limits ?? LIMITS,
    correlationId: `correlation-${input.operationId}`,
  };
}

function createGuard(
  connection: SqliteConnectionPort,
  clock: FakeClock,
  prefix: string,
): BudgetGuard {
  const ids = new DeterministicIdGenerator(prefix);
  return new BudgetGuard({
    connection,
    recorder: new OperationalRecorder({ repository: new OperationRepository(connection) }),
    now: clock.nowIso,
    nextId: ids.next,
    rateBases: [
      {
        version: "usd-rates-1",
        currencyOrCredit: USD,
        rates: [{ metricName: "units", unit: "unit", amountPerUnit: 1 }],
      },
      {
        version: "provider-rates-1",
        currencyOrCredit: CREDITS,
        rates: [{ metricName: "units", unit: "unit", amountPerUnit: 1 }],
      },
    ],
  });
}

function plannedInvocation(
  boundary: PlannedInvocation["boundary"],
  request: BudgetedOperationRequest,
  outcome: PlannedInvocation["outcome"],
  charge: number,
  applicable = true,
): PlannedInvocation {
  return {
    boundary,
    request,
    outcome,
    charge,
    applicable,
    externalFailure: new Error(`deterministic external failure for ${request.operationId}`),
  };
}

function invokeFakeBoundary(
  plan: PlannedInvocation,
  connection: SqliteConnectionPort,
  invocations: BoundaryInvocation[],
): (capability: ReservedExternalOperationCapability) => ExternalInvocationResult<string> {
  return (capability) => {
    const reservation = new BudgetRepository(connection).getReservation(capability.reservationId);
    const credits = new CreditRepository(connection).listByReservation(capability.reservationId);

    expect(reservation).toMatchObject({
      id: capability.reservationId,
      authorization_id: plan.request.authorizationId,
      operation_id: plan.request.operationId,
      operation_kind: plan.request.operationKind,
      exact_resource: plan.request.exactResource,
      reserved_amount: plan.request.conservativeAmount,
      currency_or_credit: plan.request.currencyOrCredit,
      state: "reserved",
    });
    expect(credits).toHaveLength(1);
    expect(credits[0]).toMatchObject({
      kind: "reservation",
      reservation_id: capability.reservationId,
      operation_id: plan.request.operationId,
      reserved_amount: plan.request.conservativeAmount,
    });

    invocations.push({
      boundary: plan.boundary,
      operationId: plan.request.operationId,
      reservationId: capability.reservationId,
    });

    if (plan.outcome === "failure") throw plan.externalFailure;
    return {
      value: `${plan.boundary}:${plan.request.operationId}`,
      providerUsage: plan.outcome === "unknown"
        ? null
        : plan.charge === 0
          ? []
          : [{ name: "units", quantity: plan.charge, unit: "unit" }],
    };
  };
}

function assertLedgerConservation(
  connection: SqliteConnectionPort,
  authorizationRecord: BudgetAuthorization,
): void {
  const budget = new BudgetRepository(connection);
  const credits = new CreditRepository(connection).listByAuthorization(authorizationRecord.id);
  const reservationRows = connection.prepare(
    "SELECT id FROM attempt_reservations WHERE authorization_id = ? ORDER BY rowid",
  ).all([authorizationRecord.id]);
  const reservations = reservationRows.map((row) => budget.getReservation(String(row.id))!);
  const maximum = authorizationRecord.max_amounts[0]!.amount;

  expect(reservations.length).toBeLessThanOrEqual(authorizationRecord.max_attempts);
  expect(reservations.reduce((sum, item) => sum + item.reserved_amount, 0))
    .toBeLessThanOrEqual(maximum + 1e-9);

  let charged = 0;
  let released = 0;
  let retained = 0;
  for (const reservation of reservations) {
    const reservationCredits = credits.filter((record) => record.reservation_id === reservation.id);
    expect(reservationCredits).toHaveLength(2);
    expect(reservationCredits[0]).toMatchObject({
      kind: "reservation",
      reserved_amount: reservation.reserved_amount,
    });

    const final = reservationCredits[1]!;
    if (final.kind === "settlement") {
      expect(final.charged_amount).not.toBeNull();
      expect(final.released_amount).not.toBeNull();
      expect((final.charged_amount ?? 0) + (final.released_amount ?? 0))
        .toBeCloseTo(reservation.reserved_amount, 9);
      charged += final.charged_amount ?? 0;
      released += final.released_amount ?? 0;
      expect(reservation.state).toBe("settled");
    } else {
      expect(final.kind).toBe("retention");
      expect(final.provider_usage).toBeNull();
      expect(final.charged_amount).toBeNull();
      expect(final.released_amount).toBeNull();
      retained += reservation.reserved_amount;
      expect(reservation.state).toBe("retained");
    }
  }

  const totalReserved = reservations.reduce((sum, item) => sum + item.reserved_amount, 0);
  expect(charged + released + retained).toBeCloseTo(totalReserved, 9);
  const expectedRemaining = maximum - charged - retained;
  const availability = budget.getAvailability(
    authorizationRecord.id,
    authorizationRecord.max_amounts[0]!.currency_or_credit,
  );
  expect(availability.remainingAmount).toBeCloseTo(expectedRemaining, 9);
  expect(availability.remainingAttempts)
    .toBe(authorizationRecord.max_attempts - reservations.length);
  if (credits.length > 0) {
    expect(credits.at(-1)!.remaining_amount).toBeCloseTo(expectedRemaining, 9);
    expect(credits.at(-1)!.remaining_attempts)
      .toBe(authorizationRecord.max_attempts - reservations.length);
  }
}

function buildScenario(scenario: GeneratedScenario): {
  readonly authorizations: readonly BudgetAuthorization[];
  readonly plans: readonly PlannedInvocation[];
  readonly invalidOperationIds: ReadonlySet<string>;
  readonly requiredInvocationIds: ReadonlySet<string>;
} {
  const freeAuthorization = authorization({
    id: "auth-free",
    kind: "real_network",
    operationKinds: ["documentation_discovery"],
    resources: FREE_RESOURCES,
    adapters: ["official-adapter@1.0"],
    converter: null,
    formats: ["json"],
    maxAttempts: scenario.freeAttemptLimit,
    maximum: 0,
    currency: USD,
  });
  const paidAuthorization = authorization({
    id: "auth-paid-race",
    kind: "paid_external",
    operationKinds: ["source_inspection"],
    resources: PAID_RESOURCES,
    adapters: ["provider-adapter@3.2"],
    converter: null,
    formats: ["json"],
    maxAttempts: scenario.paidAttemptLimit,
    maximum: scenario.paidMaximum,
    currency: CREDITS,
  });
  const knownAuthorization = authorization({
    id: "auth-known",
    kind: "paid_external",
    operationKinds: ["source_inspection"],
    resources: [KNOWN_RESOURCE],
    adapters: ["provider-adapter@3.2"],
    converter: null,
    formats: ["json"],
    maxAttempts: 1,
    maximum: scenario.knownReservation,
    currency: CREDITS,
  });
  const unknownAuthorization = authorization({
    id: "auth-unknown",
    kind: "paid_external",
    operationKinds: ["source_inspection"],
    resources: [UNKNOWN_RESOURCE],
    adapters: ["provider-adapter@3.2"],
    converter: null,
    formats: ["json"],
    maxAttempts: 1,
    maximum: scenario.unknownReservation,
    currency: CREDITS,
  });
  const converterAuthorization = authorization({
    id: "auth-converter",
    kind: "paid_external",
    operationKinds: ["cad_conversion"],
    resources: [CONVERTER_RESOURCE],
    adapters: [],
    converter: "external-converter@2.0",
    formats: ["step"],
    maxAttempts: 1,
    maximum: scenario.converterReservation,
    currency: USD,
  });
  const expiredAuthorization = authorization({
    id: "auth-expired",
    kind: "real_network",
    operationKinds: ["documentation_discovery"],
    resources: ["https://example.invalid/expired"],
    adapters: ["official-adapter@1.0"],
    converter: null,
    formats: ["json"],
    maxAttempts: 1,
    maximum: 0,
    currency: USD,
    validFrom: "2026-08-01T00:00:00.000Z",
    validUntil: "2026-08-02T00:00:00.000Z",
  });
  const authorizations = [
    freeAuthorization,
    paidAuthorization,
    knownAuthorization,
    unknownAuthorization,
    converterAuthorization,
    expiredAuthorization,
  ];

  const freePlans = FREE_RESOURCES.map((resource, index) => plannedInvocation(
    index % 2 === 0 ? "adapter" : "retriever",
    operationRequest({
      authorizationId: freeAuthorization.id,
      operationId: `free-${index}`,
      operationKind: "documentation_discovery",
      resource,
      adapter: "official-adapter@1.0",
      format: "json",
      amount: 0,
      currency: USD,
    }),
    "known",
    0,
  ));

  const paidPlans = PAID_RESOURCES.map((resource, index) => {
    const item = scenario.paidItems[index]!;
    const estimate = item.estimateSeed % (scenario.paidMaximum + 3);
    const charge = estimate === 0 ? 0 : item.chargeSeed % (estimate + 1);
    return plannedInvocation(
      "provider",
      operationRequest({
        authorizationId: paidAuthorization.id,
        operationId: `paid-race-${index}`,
        operationKind: "source_inspection",
        resource,
        adapter: "provider-adapter@3.2",
        format: "json",
        amount: estimate,
        currency: CREDITS,
      }),
      item.outcome,
      charge,
    );
  });

  const knownCharge = 1 + (scenario.knownChargeSeed % scenario.knownReservation);
  const guaranteedPlans = [
    plannedInvocation(
      "provider",
      operationRequest({
        authorizationId: knownAuthorization.id,
        operationId: "known-paid",
        operationKind: "source_inspection",
        resource: KNOWN_RESOURCE,
        adapter: "provider-adapter@3.2",
        format: "json",
        amount: scenario.knownReservation,
        currency: CREDITS,
      }),
      "known",
      knownCharge,
    ),
    plannedInvocation(
      "provider",
      operationRequest({
        authorizationId: unknownAuthorization.id,
        operationId: "unknown-paid",
        operationKind: "source_inspection",
        resource: UNKNOWN_RESOURCE,
        adapter: "provider-adapter@3.2",
        format: "json",
        amount: scenario.unknownReservation,
        currency: CREDITS,
      }),
      "unknown",
      0,
    ),
    plannedInvocation(
      "external_converter",
      operationRequest({
        authorizationId: converterAuthorization.id,
        operationId: "converter-valid",
        operationKind: "cad_conversion",
        resource: CONVERTER_RESOURCE,
        converter: "external-converter@2.0",
        format: "step",
        amount: scenario.converterReservation,
        currency: USD,
      }),
      "known",
      0,
    ),
  ];

  const invalidPlans = [
    plannedInvocation("adapter", operationRequest({
      authorizationId: freeAuthorization.id,
      operationId: "mismatch-scope-kind",
      operationKind: "source_inspection",
      resource: FREE_RESOURCES[0]!,
      adapter: "official-adapter@1.0",
      format: "json",
      amount: 0,
      currency: USD,
    }), "known", 0, false),
    plannedInvocation("retriever", operationRequest({
      authorizationId: freeAuthorization.id,
      operationId: "mismatch-scope-resource",
      operationKind: "documentation_discovery",
      resource: "https://example.invalid/not-authorized",
      adapter: "official-adapter@1.0",
      format: "json",
      amount: 0,
      currency: USD,
    }), "known", 0, false),
    plannedInvocation("adapter", operationRequest({
      authorizationId: freeAuthorization.id,
      operationId: "mismatch-identity-missing",
      operationKind: "documentation_discovery",
      resource: FREE_RESOURCES[0]!,
      adapter: null,
      format: "json",
      amount: 0,
      currency: USD,
    }), "known", 0, false),
    plannedInvocation("adapter", operationRequest({
      authorizationId: freeAuthorization.id,
      operationId: "mismatch-adapter-version",
      operationKind: "documentation_discovery",
      resource: FREE_RESOURCES[0]!,
      adapter: "official-adapter@9.9",
      format: "json",
      amount: 0,
      currency: USD,
    }), "known", 0, false),
    plannedInvocation("retriever", operationRequest({
      authorizationId: freeAuthorization.id,
      operationId: "mismatch-format",
      operationKind: "documentation_discovery",
      resource: FREE_RESOURCES[0]!,
      adapter: "official-adapter@1.0",
      format: "xml",
      amount: 0,
      currency: USD,
    }), "known", 0, false),
    plannedInvocation("retriever", operationRequest({
      authorizationId: freeAuthorization.id,
      operationId: "mismatch-limits",
      operationKind: "documentation_discovery",
      resource: FREE_RESOURCES[0]!,
      adapter: "official-adapter@1.0",
      format: "json",
      amount: 0,
      currency: USD,
      limits: { ...LIMITS, response_bytes: LIMITS.response_bytes + 1 },
    }), "known", 0, false),
    plannedInvocation("retriever", operationRequest({
      authorizationId: freeAuthorization.id,
      operationId: "mismatch-isolation",
      operationKind: "documentation_discovery",
      resource: FREE_RESOURCES[0]!,
      adapter: "official-adapter@1.0",
      format: "json",
      amount: 0,
      currency: USD,
      isolation: { ...ISOLATION, network_egress_policy: "open" },
    }), "known", 0, false),
    plannedInvocation("external_converter", operationRequest({
      authorizationId: converterAuthorization.id,
      operationId: "mismatch-converter-version",
      operationKind: "cad_conversion",
      resource: CONVERTER_RESOURCE,
      converter: "external-converter@2.1",
      format: "step",
      amount: 0,
      currency: USD,
    }), "known", 0, false),
    plannedInvocation("adapter", operationRequest({
      authorizationId: expiredAuthorization.id,
      operationId: "mismatch-validity",
      operationKind: "documentation_discovery",
      resource: "https://example.invalid/expired",
      adapter: "official-adapter@1.0",
      format: "json",
      amount: 0,
      currency: USD,
    }), "known", 0, false),
    plannedInvocation("provider", operationRequest({
      authorizationId: knownAuthorization.id,
      operationId: "mismatch-authorized-total",
      operationKind: "source_inspection",
      resource: KNOWN_RESOURCE,
      adapter: "provider-adapter@3.2",
      format: "json",
      amount: scenario.knownReservation + 1,
      currency: CREDITS,
    }), "known", 0, false),
    plannedInvocation("retriever", operationRequest({
      authorizationId: "authorization-does-not-exist",
      operationId: "missing-authorization",
      operationKind: "resource_retrieval",
      resource: "https://example.invalid/missing-authorization",
      adapter: "official-adapter@1.0",
      format: "json",
      amount: 0,
      currency: USD,
    }), "known", 0, false),
  ];

  return {
    authorizations,
    plans: [...freePlans, ...paidPlans, ...guaranteedPlans, ...invalidPlans],
    invalidOperationIds: new Set(invalidPlans.map((plan) => plan.request.operationId)),
    requiredInvocationIds: new Set(["free-0", "known-paid", "unknown-paid", "converter-valid"]),
  };
}

function expectedInvokedBoundaryTypes(
  scenario: GeneratedScenario,
): ReadonlySet<PlannedInvocation["boundary"]> {
  const expected = new Set<PlannedInvocation["boundary"]>([
    "adapter",
    "provider",
    "external_converter",
  ]);
  if (scenario.freeAttemptLimit >= 2) expected.add("retriever");
  return expected;
}

async function assertAuthorizationAndConservationScenario(
  scenario: GeneratedScenario,
): Promise<{
  readonly invokedIds: ReadonlySet<string>;
  readonly invokedBoundaryTypes: ReadonlySet<PlannedInvocation["boundary"]>;
}> {
  const temporary = createTemporaryCatalogDatabase({ prefix: "btc-budget-property-20" });
  const connections: SqliteConnectionPort[] = [];
  try {
    runCatalogMigrations(temporary.connection);
    const built = buildScenario(scenario);
    const budget = new BudgetRepository(temporary.connection);
    for (const item of built.authorizations) budget.saveAuthorization(item);

    const clock = new FakeClock(NOW);
    const invocations: BoundaryInvocation[] = [];
    const tasks = built.plans.map((plan, index) => {
      const connection = openCatalogDatabase({
        filename: temporary.filename,
        busyTimeoutMs: 1_000,
      });
      connections.push(connection);
      return createGuard(connection, clock, `property-20-${index}`).invoke(
        plan.request,
        invokeFakeBoundary(plan, connection, invocations),
      );
    });

    let denyAllInvoked = false;
    const denyAllTask = new DenyAllBudgetGuard().invoke(
      operationRequest({
        authorizationId: "auth-free",
        operationId: "deny-all",
        operationKind: "documentation_discovery",
        resource: FREE_RESOURCES[0]!,
        adapter: "official-adapter@1.0",
        format: "json",
        amount: 0,
        currency: USD,
      }),
      () => {
        denyAllInvoked = true;
        return { value: "forbidden", providerUsage: [] };
      },
    );

    const results = await Promise.allSettled([...tasks, denyAllTask]);
    expect(results).toHaveLength(built.plans.length + 1);
    expect(denyAllInvoked).toBe(false);
    expect(results.at(-1)).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ code: "authorization_required" }),
    });

    const invokedIds = new Set(invocations.map((item) => item.operationId));
    for (const invalidId of built.invalidOperationIds) expect(invokedIds.has(invalidId)).toBe(false);
    for (const requiredId of built.requiredInvocationIds) expect(invokedIds.has(requiredId)).toBe(true);
    const invokedBoundaryTypes = new Set(invocations.map((item) => item.boundary));
    expect(invokedBoundaryTypes).toEqual(expectedInvokedBoundaryTypes(scenario));

    built.plans.forEach((plan, index) => {
      const result = results[index]!;
      const invoked = invokedIds.has(plan.request.operationId);
      if (!plan.applicable) {
        expect(result.status).toBe("rejected");
        expect(invoked).toBe(false);
        expect((result as PromiseRejectedResult).reason).toBeInstanceOf(BudgetGuardError);
      } else if (!invoked) {
        expect(result).toMatchObject({
          status: "rejected",
          reason: expect.objectContaining({ code: "budget_exceeded" }),
        });
      } else if (plan.outcome === "failure") {
        expect(result).toEqual({ status: "rejected", reason: plan.externalFailure });
      } else {
        expect(result.status).toBe("fulfilled");
      }
    });

    const freeInvocations = invocations.filter((item) => item.operationId.startsWith("free-"));
    expect(freeInvocations).toHaveLength(scenario.freeAttemptLimit);
    const paidRaceInvocations = invocations.filter((item) => item.operationId.startsWith("paid-race-"));
    expect(paidRaceInvocations.length).toBeLessThanOrEqual(scenario.paidAttemptLimit);

    for (const item of built.authorizations) {
      assertLedgerConservation(temporary.connection, item);
    }

    const rejectedReservations = temporary.connection.prepare(
      `SELECT COUNT(*) AS count FROM attempt_reservations
        WHERE operation_id IN (${[...built.invalidOperationIds].map(() => "?").join(",")})`,
    ).get([...built.invalidOperationIds]);
    expect(rejectedReservations).toEqual({ count: 0 });

    return { invokedIds, invokedBoundaryTypes };
  } finally {
    for (const connection of connections) connection.close();
    temporary.close();
  }
}

describe("Feature: board-documentation-3d-catalog, Property 20: Every real operation is authorized, reserved, and ledger-conserving", () => {
  it("guards concurrent real boundaries and conserves attempts, charges, releases, and retentions", async () => {
    // **Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5, 9.7**
    // Regression seed -1511420501 exposed that returning the helper's diagnostic
    // object directly violates the fast-check async predicate contract.
    await fc.assert(
      fc.asyncProperty(scenarioArbitrary, async (scenario) => {
        await assertAuthorizationAndConservationScenario(scenario);
      }),
      { numRuns: 50 },
    );
  });

  it("records seed 1526605017: attempt exhaustion may omit the retriever boundary", async () => {
    // **Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5, 9.7**
    const observed = await assertAuthorizationAndConservationScenario(
      RETRIEVER_EXHAUSTION_COUNTEREXAMPLE,
    );

    expect([...observed.invokedIds].filter((id) => id.startsWith("free-"))).toEqual(["free-0"]);
    expect(observed.invokedBoundaryTypes).toEqual(new Set([
      "adapter",
      "provider",
      "external_converter",
    ]));
    expect(observed.invokedBoundaryTypes.has("retriever")).toBe(false);
  });
});
