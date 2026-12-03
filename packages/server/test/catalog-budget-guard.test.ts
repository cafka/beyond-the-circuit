import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetAuthorization, IsolationControls, OperationLimits } from "@btc/shared";
import {
  BudgetGuard,
  BudgetGuardError,
  DenyAllBudgetGuard,
  OperationalRecorder,
  type BudgetedOperationRequest,
} from "../src/catalog/application";
import {
  BudgetRepository,
  CreditRepository,
  OperationRepository,
  createTemporaryCatalogDatabase,
  openCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import type {
  SqliteConnectionPort,
  SqliteExecutorPort,
  SqliteStatementPort,
  SqliteTransactionMode,
} from "../src/catalog/ports";
import {
  DeterministicIdGenerator,
  FakeClock,
  installDenyAllNetworkGuard,
  type DenyAllNetworkGuard as NetworkGuard,
} from "./support/deterministic";

const V = "1.0" as const;
const START = "2026-09-01T00:00:00.000Z";
const END = "2026-09-02T00:00:00.000Z";
const RESOURCE = "https://example.invalid/official-board.step";
const ISOLATION: IsolationControls = {
  workspace_policy: "isolated",
  process_policy: "sandboxed",
  network_egress_policy: "allow-listed",
  credential_policy: "server-only",
};
const LIMITS: OperationLimits = {
  network_attempts: 2,
  conversion_attempts: 0,
  concurrent_operations: 1,
  redirects: 1,
  response_bytes: 1_000,
  decompressed_bytes: 2_000,
  operation_timeout_ms: 1_000,
  converter_cpu_ms: 1_000,
  converter_output_bytes: 1_000,
};

let networkGuard: NetworkGuard;

beforeEach(() => {
  networkGuard = installDenyAllNetworkGuard();
});

afterEach(() => {
  networkGuard.restore();
});

function authorization(overrides: Partial<BudgetAuthorization> = {}): BudgetAuthorization {
  return {
    schema_version: V,
    id: "authorization-1",
    kind: "real_network",
    state: "active",
    preflight_manifest_id: null,
    preflight_manifest_version: null,
    preflight_manifest_sha256: null,
    reviewed_by_review_id: null,
    operation_kinds: ["resource_retrieval"],
    exact_resources: [RESOURCE],
    adapter_ids_and_versions: ["official-source@1.0"],
    converter_id_and_version: null,
    allowed_formats: ["step"],
    isolation: ISOLATION,
    limits: LIMITS,
    max_attempts: 2,
    max_amounts: [{ amount: 10, currency_or_credit: "USD" }],
    valid_from: START,
    valid_until: END,
    authorized_by: "owner",
    created_at: START,
    ...overrides,
  };
}

function request(overrides: Partial<BudgetedOperationRequest> = {}): BudgetedOperationRequest {
  return {
    authorizationId: "authorization-1",
    operationId: "external-operation-1",
    operationKind: "resource_retrieval",
    exactResource: RESOURCE,
    adapterIdAndVersion: "official-source@1.0",
    converterIdAndVersion: null,
    format: "step",
    conservativeAmount: 5,
    currencyOrCredit: "USD",
    isolation: ISOLATION,
    limits: LIMITS,
    correlationId: "correlation-1",
    ...overrides,
  };
}

function createGuard(
  connection: SqliteConnectionPort,
  clock: FakeClock,
  prefix = "guard",
  rate = true,
): BudgetGuard {
  const ids = new DeterministicIdGenerator(prefix);
  return new BudgetGuard({
    connection,
    recorder: new OperationalRecorder({ repository: new OperationRepository(connection) }),
    now: clock.nowIso,
    nextId: ids.next,
    rateBases: rate ? [{
      version: "rates-1",
      currencyOrCredit: "USD",
      rates: [{ metricName: "tokens", unit: "token", amountPerUnit: 1.5 }],
    }] : [],
  });
}

async function withDatabase(
  action: (connection: SqliteConnectionPort, clock: FakeClock) => Promise<void> | void,
): Promise<void> {
  const temporary = createTemporaryCatalogDatabase({ prefix: "btc-budget-guard" });
  try {
    runCatalogMigrations(temporary.connection);
    await action(temporary.connection, new FakeClock(START));
  } finally {
    temporary.close();
  }
}

function expectGuardCode(error: unknown, code: BudgetGuardError["code"]): void {
  expect(error).toEqual(expect.objectContaining({ name: "BudgetGuardError", code }));
}

class FailingSettlementConnection implements SqliteConnectionPort {
  private transactionCount = 0;

  constructor(private readonly delegate: SqliteConnectionPort) {}

  get filename(): string {
    return this.delegate.filename;
  }

  get inTransaction(): boolean {
    return this.delegate.inTransaction;
  }

  exec(sql: string): void {
    this.delegate.exec(sql);
  }

  prepare(sql: string): SqliteStatementPort {
    return this.delegate.prepare(sql);
  }

  transaction<T>(mode: SqliteTransactionMode, action: (transaction: SqliteExecutorPort) => T): T {
    this.transactionCount += 1;
    if (this.transactionCount === 2) throw new Error("fake settlement persistence failure");
    return this.delegate.transaction(mode, action);
  }

  close(): void {
    this.delegate.close();
  }
}

describe("BudgetGuard authorization and invocation ordering", () => {
  it("commits the attempt and explicit zero reservation credit before invoking external work", async () => {
    await withDatabase(async (connection, clock) => {
      new BudgetRepository(connection).saveAuthorization(authorization({
        max_attempts: 1,
        max_amounts: [{ amount: 0, currency_or_credit: "USD" }],
      }));
      const external = vi.fn(() => {
        expect(connection.prepare("SELECT COUNT(*) AS count FROM attempt_reservations").get()).toEqual({ count: 1 });
        expect(connection.prepare("SELECT kind, reserved_amount FROM credit_records").get()).toEqual({
          kind: "reservation",
          reserved_amount: 0,
        });
        return { value: "downloaded", providerUsage: [] };
      });

      await expect(createGuard(connection, clock).invoke(
        request({ conservativeAmount: 0 }),
        external,
      )).resolves.toBe("downloaded");
      expect(external).toHaveBeenCalledOnce();
      expect(connection.prepare(
        "SELECT state FROM attempt_reservations WHERE operation_id = ?",
      ).get(["external-operation-1"])).toEqual({ state: "settled" });
      expect(new CreditRepository(connection).listByAuthorization("authorization-1").map((item) => item.kind))
        .toEqual(["reservation", "settlement"]);
    });
  });

  it("deny-all and absent authorization guards never invoke the external callback", async () => {
    await withDatabase(async (connection, clock) => {
      const external = vi.fn(() => ({ value: "forbidden", providerUsage: [] }));
      await expect(new DenyAllBudgetGuard().invoke(request(), external)).rejects.toMatchObject({
        code: "authorization_required",
      });
      await expect(createGuard(connection, clock).invoke(request(), external)).rejects.toMatchObject({
        code: "authorization_inactive",
      });
      expect(external).not.toHaveBeenCalled();
      expect(connection.prepare("SELECT COUNT(*) AS count FROM attempt_reservations").get()).toEqual({ count: 0 });
      expect(connection.prepare(
        "SELECT result, json_extract(failure_json, '$.category') AS category FROM operational_records",
      ).get()).toEqual({ result: "blocked", category: "authorization_rejected" });
    });
  });

  it("rejects exact scope, identity, format, isolation, and limit mismatches before invocation", async () => {
    await withDatabase(async (connection, clock) => {
      new BudgetRepository(connection).saveAuthorization(authorization({ max_attempts: 20 }));
      const cases: BudgetedOperationRequest[] = [
        request({ operationId: "wrong-kind", operationKind: "source_inspection" }),
        request({ operationId: "wrong-resource", exactResource: `${RESOURCE}?other=1` }),
        request({ operationId: "missing-adapter", adapterIdAndVersion: null }),
        request({ operationId: "wrong-adapter", adapterIdAndVersion: "official-source@2.0" }),
        request({ operationId: "wrong-converter", converterIdAndVersion: "converter@1.0" }),
        request({ operationId: "wrong-format", format: "iges" }),
        request({ operationId: "wrong-isolation", isolation: { ...ISOLATION, network_egress_policy: "open" } }),
        request({ operationId: "excess-limit", limits: { ...LIMITS, response_bytes: LIMITS.response_bytes + 1 } }),
      ];
      const external = vi.fn(() => ({ value: true, providerUsage: [] }));
      for (const candidate of cases) {
        await expect(createGuard(connection, clock, candidate.operationId).invoke(candidate, external))
          .rejects.toMatchObject({ code: "authorization_mismatch" });
      }
      expect(external).not.toHaveBeenCalled();
      expect(connection.prepare("SELECT COUNT(*) AS count FROM attempt_reservations").get()).toEqual({ count: 0 });
      expect(connection.prepare("SELECT COUNT(*) AS count FROM operational_records").get()).toEqual({ count: cases.length });
    });
  });

  it("rejects expired authorizations and attempt or conservative amount exhaustion", async () => {
    await withDatabase(async (connection, clock) => {
      const budgets = new BudgetRepository(connection);
      budgets.saveAuthorization(authorization({
        id: "expired",
        valid_from: "2026-08-01T00:00:00.000Z",
        valid_until: "2026-08-02T00:00:00.000Z",
      }));
      const external = vi.fn(() => ({ value: true, providerUsage: [] }));
      await createGuard(connection, clock, "expired").invoke(
        request({ authorizationId: "expired" }),
        external,
      ).catch((error: unknown) => expectGuardCode(error, "authorization_inactive"));

      budgets.saveAuthorization(authorization({
        id: "limited",
        max_attempts: 1,
        max_amounts: [{ amount: 1, currency_or_credit: "USD" }],
      }));
      const guard = createGuard(connection, clock, "limited");
      await expect(guard.invoke(
        request({ authorizationId: "limited", operationId: "amount-too-large", conservativeAmount: 2 }),
        external,
      )).rejects.toMatchObject({ code: "budget_exceeded" });
      await expect(guard.invoke(
        request({ authorizationId: "limited", operationId: "allowed", conservativeAmount: 1 }),
        external,
      )).resolves.toBe(true);
      await expect(guard.invoke(
        request({ authorizationId: "limited", operationId: "attempt-too-many", conservativeAmount: 0 }),
        external,
      )).rejects.toMatchObject({ code: "budget_exceeded" });
      expect(external).toHaveBeenCalledOnce();
    });
  });
});

describe("BudgetGuard settlement and concurrency", () => {
  it("calculates a known charge from versioned rates and provider usage, never duration", async () => {
    await withDatabase(async (connection, clock) => {
      new BudgetRepository(connection).saveAuthorization(authorization());
      await createGuard(connection, clock).invoke(request(), () => ({
        value: "ok",
        providerUsage: [{ name: "tokens", quantity: 2, unit: "token" }],
      }));

      const records = new CreditRepository(connection).listByAuthorization("authorization-1");
      expect(records).toHaveLength(2);
      expect(records[1]).toMatchObject({
        kind: "settlement",
        charged_amount: 3,
        released_amount: 2,
        provider_usage_cost: 3,
        rate_basis_version: "rates-1",
        remaining_amount: 7,
        remaining_attempts: 1,
      });
      expect(connection.prepare("SELECT state FROM attempt_reservations").get()).toEqual({ state: "settled" });
    });
  });

  it("retains the conservative reservation when usage is unknown or external work throws", async () => {
    await withDatabase(async (connection, clock) => {
      new BudgetRepository(connection).saveAuthorization(authorization());
      const guard = createGuard(connection, clock);
      await expect(guard.invoke(request(), () => ({ value: "unknown", providerUsage: null })))
        .resolves.toBe("unknown");
      const unknown = new CreditRepository(connection).listByAuthorization("authorization-1");
      expect(unknown.map((record) => record.kind)).toEqual(["reservation", "retention"]);
      expect(unknown[1]).toMatchObject({
        kind: "retention",
        charged_amount: null,
        released_amount: null,
        provider_usage: null,
        remaining_amount: 5,
      });
      expect(connection.prepare("SELECT state FROM attempt_reservations").get()).toEqual({ state: "retained" });

      const externalFailure = new Error("fake external failure");
      const failingExternal = vi.fn(() => {
        expect(connection.prepare(
          "SELECT state FROM attempt_reservations WHERE operation_id = ?",
        ).get(["external-failure"])).toEqual({ state: "reserved" });
        expect(connection.prepare(
          "SELECT kind FROM credit_records WHERE operation_id = ?",
        ).get(["external-failure"])).toEqual({ kind: "reservation" });
        throw externalFailure;
      });
      await expect(guard.invoke(
        request({ operationId: "external-failure", conservativeAmount: 1 }),
        failingExternal,
      )).rejects.toBe(externalFailure);
      expect(failingExternal).toHaveBeenCalledOnce();

      const failureRecords = new CreditRepository(connection).listByAuthorization("authorization-1");
      expect(failureRecords.map((record) => record.kind)).toEqual([
        "reservation",
        "retention",
        "reservation",
        "retention",
      ]);
      expect(failureRecords.at(-1)).toMatchObject({
        operation_id: "external-failure",
        kind: "retention",
        reserved_amount: 1,
        charged_amount: null,
        released_amount: null,
        provider_usage: null,
        provider_usage_cost: null,
        rate_basis_version: null,
        remaining_amount: 4,
      });
      expect(connection.prepare(
        "SELECT state FROM attempt_reservations WHERE operation_id = ?",
      ).get(["external-failure"])).toEqual({ state: "retained" });
    });
  });

  it("fails closed and preserves both errors when failure retention cannot be persisted", async () => {
    await withDatabase(async (connection, clock) => {
      new BudgetRepository(connection).saveAuthorization(authorization());
      const failingConnection = new FailingSettlementConnection(connection);
      const externalFailure = new Error("fake external failure");
      const external = vi.fn(() => { throw externalFailure; });

      let caught: unknown;
      try {
        await createGuard(failingConnection, clock).invoke(request(), external);
      } catch (error) {
        caught = error;
      }

      expect(external).toHaveBeenCalledOnce();
      expect(caught).toMatchObject({
        name: "BudgetGuardError",
        code: "settlement_failed",
        message: "External operation failed and conservative retention could not be persisted",
      });
      const combined = (caught as BudgetGuardError).cause;
      expect(combined).toBeInstanceOf(AggregateError);
      expect((combined as AggregateError).errors[0]).toBe(externalFailure);
      expect((combined as AggregateError).errors[1]).toMatchObject({
        name: "BudgetGuardError",
        code: "settlement_failed",
      });
      expect(connection.prepare(
        "SELECT state FROM attempt_reservations WHERE operation_id = ?",
      ).get(["external-operation-1"])).toEqual({ state: "reserved" });
      expect(new CreditRepository(connection).listByAuthorization("authorization-1").map((record) => record.kind))
        .toEqual(["reservation"]);
    });
  });

  it("serializes competing connections so only one reservation can consume the last attempt", async () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-budget-concurrency" });
    runCatalogMigrations(temporary.connection);
    const second = openCatalogDatabase({ filename: temporary.filename, busyTimeoutMs: 1_000 });
    const clock = new FakeClock(START);
    try {
      new BudgetRepository(temporary.connection).saveAuthorization(authorization({
        max_attempts: 1,
        max_amounts: [{ amount: 1, currency_or_credit: "USD" }],
      }));
      let releaseFirst!: () => void;
      const firstPending = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const firstExternal = vi.fn(async () => {
        await firstPending;
        return { value: "first", providerUsage: [] };
      });
      const secondExternal = vi.fn(() => ({ value: "second", providerUsage: [] }));
      const firstInvocation = createGuard(temporary.connection, clock, "first").invoke(
        request({ conservativeAmount: 1 }),
        firstExternal,
      );
      const secondInvocation = createGuard(second, clock, "second").invoke(
        request({ operationId: "external-operation-2", conservativeAmount: 1 }),
        secondExternal,
      );
      await expect(secondInvocation).rejects.toMatchObject({ code: "budget_exceeded" });
      releaseFirst();
      await expect(firstInvocation).resolves.toBe("first");

      expect(firstExternal).toHaveBeenCalledOnce();
      expect(secondExternal).not.toHaveBeenCalled();
      expect(second.prepare("SELECT COUNT(*) AS count FROM attempt_reservations").get()).toEqual({ count: 1 });
      expect(second.prepare("SELECT COUNT(*) AS count FROM credit_records").get()).toEqual({ count: 2 });
    } finally {
      second.close();
      temporary.close();
    }
  });
});
