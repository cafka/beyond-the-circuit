import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Nivel } from "../src/registro/registro";
import { sanear } from "../src/registro/sanear";
import {
  OperationRepository,
  OperationalRecorder,
  createTemporaryCatalogDatabase,
  operationalApiSummary,
  runCatalogMigrations,
  type OperationalSummarySink,
} from "../src/catalog";
import { installDenyAllNetworkGuard } from "./support/deterministic";

const START = "2026-06-01T00:00:00.000Z";
const FINGERPRINT = "a".repeat(64);
const CHECKSUM = "b".repeat(64);
const BASE64_PAYLOAD = "Q".repeat(320);

const sensitiveKeyArbitrary = fc.constantFrom(
  "ToKeN",
  "auth-token",
  "AUTH_TOKEN",
  "access.token",
  "refresh token",
  "sessionToken",
  "Credentials",
  "auth-credentials",
  "AUTH_CREDENTIALS",
  "client.credentials",
  "service Credentials",
  "userCredentials",
  "Authorization",
  "proxy-authorization",
  "PROXY_AUTHORIZATION",
  "apiKey",
  "api-key",
  "API_KEY",
  "x-goog-api-key",
);

const sensitiveQueryKeyArbitrary = fc.constantFrom(
  "api_key",
  "API-KEY",
  "token",
  "access_token",
  "refresh-token",
  "authorization",
  "password",
  "secret",
  "signature",
  "credential",
);

const safeQueryKeyArbitrary = fc.constantFrom(
  "board",
  "locale",
  "page",
  "view",
);

const caseArbitrary = fc.record({
  ids: fc.uniqueArray(fc.uuid(), { minLength: 5, maxLength: 5 }),
  sensitiveKey: sensitiveKeyArbitrary,
  sensitiveQueryKey: sensitiveQueryKeyArbitrary,
  safeQueryKey: safeQueryKeyArbitrary,
  safeNumber: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  safeBoolean: fc.boolean(),
  bytes: fc.uint8Array({ minLength: 8, maxLength: 32 }),
  extraWarningCount: fc.integer({ min: 0, max: 3 }),
});

class SummarySpy implements OperationalSummarySink {
  readonly events: Array<{
    level: Nivel;
    event: string;
    data: Record<string, unknown>;
    sessionId: string | null;
  }> = [];

  log(level: Nivel, event: string, data: Record<string, unknown> = {}, sessionId: string | null = null): void {
    this.events.push({ level, event, data, sessionId });
  }
}

function serialized(value: unknown): string {
  return JSON.stringify(value);
}

const authorizationQueryCounterexample = {
  seed: 185821661,
  path: "7:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:1:1:1:1:1:1:1:1:1:1:1:1",
  value: {
    ids: [
      "00000000-0000-1000-8000-000000000000",
      "00000000-0000-1000-8000-000000000001",
      "00000000-0000-1000-8000-000000000002",
      "00000000-0000-1000-8000-000000000003",
      "00000000-0000-1000-8000-000000000004",
    ],
    sensitiveKey: "ToKeN",
    queryKey: "authorization",
    safeNumber: 0,
    safeBoolean: false,
    bytes: [0, 0, 0, 0, 0, 0, 0, 0],
    extraWarningCount: 0,
  },
} as const;

describe("Feature: board-documentation-3d-catalog, Property 22: Secrets never cross persistence or API boundaries", () => {
  it("regresses seed 185821661 by separating authorization and safe query controls", () => {
    // Exact shrunk counterexample and replay path are recorded in authorizationQueryCounterexample.
    const { ids, queryKey } = authorizationQueryCounterexample.value;
    const sensitiveQueryValue = `query-secret-${ids[2]}`;
    const safeQueryValue = `safe-query-${ids[0]}`;
    const sanitized = sanear({
      sensitive_query_locator: `https://user-${sensitiveQueryValue}:pass-${sensitiveQueryValue}@example.invalid/resource?${queryKey}=${encodeURIComponent(sensitiveQueryValue)}#${sensitiveQueryValue}`,
      safe_query_locator: `https://example.invalid/resource?view=${safeQueryValue}`,
    }, { maxCadena: 1_000 });
    const boundary = serialized(sanitized);

    expect(authorizationQueryCounterexample.seed).toBe(185821661);
    expect(boundary).not.toContain(sensitiveQueryValue);
    expect(boundary).toContain(`view=${safeQueryValue}`);
  });

  it("redacts generated secrets from SQLite, JSONL summaries, reports, and frontend projections", () => {
    // **Validates: Requirements 9.8**
    const networkGuard = installDenyAllNetworkGuard();
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-secret-boundaries-property" });
    let operationSequence = 0;

    try {
      runCatalogMigrations(temporary.connection);
      const repository = new OperationRepository(temporary.connection);

      fc.assert(
        fc.property(caseArbitrary, ({
          ids,
          sensitiveKey,
          sensitiveQueryKey,
          safeQueryKey,
          safeNumber,
          safeBoolean,
          bytes,
          extraWarningCount,
        }) => {
          const [safeId, fieldId, queryId, headerId, configuredId] = ids;
          const operationId = `secret-boundary-${operationSequence++}`;
          const safeControl = `safe-control-${safeId}`;
          const safeQueryValue = `safe-query-${safeId}`;
          const fieldSecret = `field-secret-${fieldId}`;
          const sensitiveQueryValue = `query-secret-${queryId}`;
          const authorizationSecret = `header-secret-${headerId}`;
          const configuredSecret = `configured/${configuredId}?value`;
          const encodedConfiguredSecret = encodeURIComponent(configuredSecret);
          const windowsPath = `C:\\private\\${fieldId}\\board.step`;
          const posixPath = `/var/private/${queryId}/board.step`;
          const binaryText = serialized(Array.from(bytes));
          const sensitiveQueryLocator = `https://user-${sensitiveQueryValue}:pass-${sensitiveQueryValue}@example.invalid/resource?${sensitiveQueryKey}=${encodeURIComponent(sensitiveQueryValue)}#${sensitiveQueryValue}`;
          const safeQueryPair = `${safeQueryKey}=${safeQueryValue}`;
          const safeQueryLocator = `https://example.invalid/resource?${safeQueryPair}`;

          let getterCalls = 0;
          let serializerCalls = 0;
          const accessorCarrier: Record<string, unknown> = { safe_control: safeControl };
          Object.defineProperty(accessorCarrier, "credential", {
            enumerable: true,
            get: () => {
              getterCalls += 1;
              return fieldSecret;
            },
          });
          const serializerCarrier = {
            safe_control: safeControl,
            toJSON: () => {
              serializerCalls += 1;
              return configuredSecret;
            },
          };
          const circular: Record<string, unknown> = {
            safe_control: safeControl,
            nested: [{ [sensitiveKey]: fieldSecret }],
          };
          circular.self = circular;

          const generatedPayload = {
            safe_control: safeControl,
            safe_query_control: safeQueryLocator,
            sensitive_query_control: sensitiveQueryLocator,
            safe_number: safeNumber,
            safe_boolean: safeBoolean,
            nested: [
              {
                [sensitiveKey]: fieldSecret,
                safe_control: safeControl,
              },
              {
                authorization_text: `Authorization: Bearer ${authorizationSecret}`,
                configured_text: `diagnostic ${configuredSecret} encoded ${encodedConfiguredSecret}`,
              },
              {
                binary: bytes,
                base64_payload: BASE64_PAYLOAD,
                local_path: windowsPath,
                source_path: posixPath,
              },
              circular,
              accessorCarrier,
              serializerCarrier,
              new Map([["credential", fieldSecret]]),
            ],
          };

          const warnings = [
            {
              code: `warning-${safeId}`,
              message: `${safeControl}; Authorization: Bearer ${authorizationSecret}; ${configuredSecret}`,
            },
            ...Array.from({ length: extraWarningCount }, (_, index) => ({
              code: `safe-warning-${index}-${safeId}`,
              message: `${safeControl}-${index}`,
            })),
          ];
          const summary = new SummarySpy();
          const recorder = new OperationalRecorder({
            repository,
            registro: summary,
            secrets: [configuredSecret],
          });
          const input = {
            id: operationId,
            analysisVersionId: null,
            kind: "resource_retrieval" as const,
            inputFingerprint: FINGERPRINT,
            correlationId: `correlation-${operationId}`,
            startedAt: START,
            durationMs: 25,
            result: "failed" as const,
            warnings,
            failure: {
              category: "invalid_content" as const,
              code: `failure-${safeId}`,
              message: `${safeControl}; ${configuredSecret}`,
              retryable: false,
              context: generatedPayload,
            },
            relatedVersionIds: [`version-${safeId}`],
            checksums: { input: CHECKSUM },
            metadata: generatedPayload,
          };

          const preparedFirst = recorder.prepare(input);
          const preparedSecond = recorder.prepare(input);
          expect(preparedFirst).toEqual(preparedSecond);

          const persisted = recorder.record(input);
          const loaded = repository.getById(operationId);
          const sqliteRow = temporary.connection.prepare(
            `SELECT warnings_json, failure_json, related_version_ids_json, metadata_json
               FROM operational_records WHERE id = ?`,
          ).get([operationId]);
          const apiProjection = operationalApiSummary(persisted);
          const diagnosticProjection = summary.events;
          const reportInput = {
            source_record: {
              sensitive_query_locator: sensitiveQueryLocator,
              safe_query_locator: safeQueryLocator,
              [sensitiveKey]: fieldSecret,
              safe_control: safeControl,
            },
            credit_record: {
              provider_usage: generatedPayload,
              authorization_header: `Basic ${authorizationSecret}`,
              safe_control: safeControl,
            },
            validation_report: {
              warnings,
              configured_secret_value: configuredSecret,
              payload: generatedPayload,
              safe_control: safeControl,
            },
          };
          const reportFirst = sanear(reportInput, { maxCadena: 1_000, secretos: [configuredSecret] });
          const reportSecond = sanear(reportInput, { maxCadena: 1_000, secretos: [configuredSecret] });
          expect(reportFirst).toEqual(reportSecond);

          expect(loaded).toEqual(persisted);
          expect(summary.events).toHaveLength(1);
          expect(getterCalls).toBe(0);
          expect(serializerCalls).toBe(0);

          const boundaries = serialized({
            sqlite: sqliteRow,
            persisted,
            diagnosticProjection,
            report: reportFirst,
            frontend: apiProjection,
          });
          for (const forbidden of [
            fieldSecret,
            sensitiveQueryValue,
            authorizationSecret,
            configuredSecret,
            encodedConfiguredSecret,
            sensitiveQueryLocator,
            windowsPath,
            posixPath,
            BASE64_PAYLOAD,
            binaryText,
          ]) {
            expect(boundaries, `boundary leaked ${forbidden.slice(0, 32)}`).not.toContain(forbidden);
          }

          expect(serialized(sqliteRow)).toContain(safeControl);
          expect(serialized(persisted)).toContain(safeControl);
          expect(serialized(reportFirst)).toContain(safeControl);
          expect(serialized(sqliteRow)).toContain(safeQueryPair);
          expect(serialized(persisted)).toContain(safeQueryPair);
          expect(serialized(reportFirst)).toContain(safeQueryPair);
          expect(diagnosticProjection[0]).toMatchObject({
            event: "catalog_operational_record",
            sessionId: `correlation-${operationId}`,
            data: {
              operation_id: operationId,
              correlation_id: `correlation-${operationId}`,
              checksums: { input: CHECKSUM },
              warning_codes: expect.arrayContaining([`warning-${safeId}`]),
              failure: { category: "invalid_content", code: `failure-${safeId}`, retryable: false },
            },
          });
          expect(apiProjection).toMatchObject({
            id: operationId,
            correlation_id: `correlation-${operationId}`,
            warning_codes: expect.arrayContaining([`warning-${safeId}`]),
            failure: { category: "invalid_content", code: `failure-${safeId}`, retryable: false },
          });
        }),
        { numRuns: 100 },
      );
    } finally {
      temporary.close();
      networkGuard.restore();
    }
  });
});
