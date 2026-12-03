import { describe, expect, it } from "vitest";
import type { Nivel } from "../src/registro/registro";
import { sanear } from "../src/registro/sanear";
import {
  OPERATION_RECORD_BOUNDS,
  OperationRepository,
  OperationalRecorder,
  createTemporaryCatalogDatabase,
  operationalApiSummary,
  runCatalogMigrations,
  type OperationalSummarySink,
} from "../src/catalog";

const START = "2026-06-01T00:00:00.000Z";
const FINGERPRINT = "a".repeat(64);
const CHECKSUM = "b".repeat(64);
const SECRET = "CONFIGURED-VALUE-123";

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

function baseInput(id: string) {
  return {
    id,
    analysisVersionId: null,
    inputFingerprint: FINGERPRINT,
    correlationId: `correlation-${id}`,
    startedAt: START,
    durationMs: 25,
    result: "succeeded" as const,
  };
}

describe("shared secret sanitizer", () => {
  it("is recursive, deterministic, bounded, and fail-closed for unsupported values", () => {
    // Regression evidence supplied for task 6.1: the prior run passed 4/5 tests in
    // 831 ms but leaked z.token as "nested-secret" / "different".
    let getterCalls = 0;
    let serializerCalls = 0;
    const first: Record<string, unknown> = {
      z: { token: "nested-secret", safe: "kept" },
      deep: {
        items: [{ ToKeN: "case-secret", accessToken: "access-secret", Credentials: "credential-secret", safe: "visible" }],
      },
      custom: { safe: "kept", toJSON: () => { serializerCalls += 1; return SECRET; } },
      a: [1, { password: "hidden" }],
      unsupported: new Map([["leak", SECRET]]),
      callback: () => SECRET,
    };
    first.circular = first;
    Object.defineProperty(first, "accessor", { enumerable: true, get: () => { getterCalls += 1; return SECRET; } });
    const second: Record<string, unknown> = {
      callback: () => "different",
      a: [1, { password: "different" }],
      custom: { toJSON: () => { serializerCalls += 1; return "different"; }, safe: "kept" },
      deep: {
        items: [{ safe: "visible", Credentials: "different", accessToken: "different", ToKeN: "different" }],
      },
      z: { safe: "kept", token: "different" },
      unsupported: new Set([SECRET]),
    };
    second.circular = second;
    Object.defineProperty(second, "accessor", { enumerable: true, get: () => { getterCalls += 1; return "different"; } });

    const options = {
      maxCadena: 80,
      secretos: [SECRET],
      maxProfundidad: 4,
      maxElementosArray: 2,
      maxPropiedadesObjeto: 20,
    };
    const sanitizedFirst = sanear(first, options);
    const sanitizedSecond = sanear(second, options);
    const serialized = JSON.stringify(sanitizedFirst);

    expect(sanitizedFirst).toEqual(sanitizedSecond);
    expect(sanitizedFirst).toMatchObject({
      z: { safe: "kept", token: "[redactado]" },
      deep: {
        items: [{
          ToKeN: "[redactado]",
          accessToken: "[redactado]",
          Credentials: "[redactado]",
          safe: "visible",
        }],
      },
      custom: { safe: "kept", toJSON: "[valor no compatible omitido]" },
    });
    expect(getterCalls).toBe(0);
    expect(serializerCalls).toBe(0);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("nested-secret");
    expect(serialized).not.toContain("hidden");
    expect(serialized).toContain("[valor no compatible omitido]");
    expect(serialized).toContain("[referencia circular omitida]");
    expect(Object.keys(sanitizedFirst as object)).toEqual([...Object.keys(sanitizedFirst as object)].sort());
  });

  it("removes authorization values, URL query secrets, local paths, nested secrets, and bytes", () => {
    const sanitized = sanear({
      headers: { Authorization: "Bearer header-token", "x-goog-api-key": "query-key" },
      locator: `https://user:pass@example.invalid/board?api_key=query-secret&ok=1#fragment`,
      nested: { warning: `failed at C:\\private\\board.step with ${SECRET}` },
      payload: new Uint8Array([1, 2, 3]),
      local_path: "/home/operator/private.step",
    }, { maxCadena: 1_000, secretos: [SECRET] });
    const serialized = JSON.stringify(sanitized);

    for (const forbidden of ["header-token", "query-key", "query-secret", "user:pass", SECRET, "C:\\\\private", "/home/operator", "1,2,3"]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).toContain("ok=1");
    expect(serialized).toContain("redactad");
    expect(serialized).toContain("binario omitido");
  });
});

describe("OperationalRecorder", () => {
  it("appends every staged operation family and a matching hook record", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operation-recorder-families" });
    try {
      runCatalogMigrations(temporary.connection);
      const repository = new OperationRepository(temporary.connection);
      const recorder = new OperationalRecorder({ repository });
      const kinds = [
        "documentation_discovery",
        "source_inspection",
        "resource_retrieval",
        "cad_conversion",
        "geometry_build",
        "geometry_validation",
        "catalog_match",
        "catalog_reanalysis",
        "validation",
        "catalog_publication",
      ] as const;

      for (const [index, kind] of kinds.entries()) {
        recorder.record({ ...baseInput(`operation-${index}`), kind });
      }
      recorder.recordHook({
        ...baseInput("operation-hook"),
        trigger: "post_file_save",
        action: "run deterministic validation",
      });

      expect(temporary.connection.prepare("SELECT kind FROM operational_records ORDER BY id").all()).toHaveLength(kinds.length + 1);
      expect(temporary.connection.prepare("SELECT trigger, action, result FROM hook_records").get()).toEqual({
        trigger: "post_file_save",
        action: "run deterministic validation",
        result: "succeeded",
      });
    } finally {
      temporary.close();
    }
  });

  it("persists bounded sanitized data and emits only a sanitized JSONL summary", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operation-recorder-redaction" });
    try {
      runCatalogMigrations(temporary.connection);
      const repository = new OperationRepository(temporary.connection);
      const summary = new SummarySpy();
      const recorder = new OperationalRecorder({ repository, registro: summary, secrets: [SECRET] });
      const warnings = Array.from({ length: OPERATION_RECORD_BOUNDS.warnings + 5 }, (_, index) => ({
        code: `warning-${index}`,
        message: index === 0
          ? `Authorization: Bearer warning-token; ${SECRET}; C:\\private\\warning.txt`
          : `warning ${index}`,
      }));

      const persisted = recorder.record({
        ...baseInput("operation-sensitive"),
        kind: "resource_retrieval",
        result: "failed",
        warnings,
        failure: {
          category: "timeout",
          code: "source_timeout",
          message: `timeout for ${SECRET}`,
          retryable: true,
          context: {
            headers: { authorization: "Bearer context-token" },
            locator: "https://example.invalid/file?token=url-token&safe=yes",
            details: { password: "nested-password", warning: SECRET },
            bytes: new Uint8Array([7, 8, 9]),
            local_path: "C:\\catalog\\artifact.step",
          },
        },
        relatedVersionIds: Array.from({ length: 60 }, (_, index) => `version-${index}`),
        checksums: { input: CHECKSUM },
        metadata: {
          headers: { authorization: "Basic metadata-token" },
          source_url: "https://example.invalid/resource?api_key=metadata-query&visible=1",
          nested: { warning: SECRET, password: "metadata-password" },
          local_path: "/tmp/private.step",
          raw_bytes: new Uint8Array([4, 5, 6]),
        },
      });

      const stored = repository.getById("operation-sensitive");
      expect(stored).toEqual(persisted);
      expect(stored?.warnings).toHaveLength(OPERATION_RECORD_BOUNDS.warnings);
      expect(stored?.warnings.at(-1)?.code).toBe("operational_warnings_truncated");
      expect(stored?.related_version_ids).toHaveLength(OPERATION_RECORD_BOUNDS.relatedVersionIds);
      expect(stored?.sanitized_metadata.checksum_input).toBe(CHECKSUM);
      expect(Object.keys(stored?.sanitized_metadata ?? {}).length).toBeLessThanOrEqual(OPERATION_RECORD_BOUNDS.metadataFields);
      expect(stored?.input_fingerprint).toBe(FINGERPRINT);
      expect(stored?.failure?.category).toBe("timeout");

      expect(summary.events).toHaveLength(1);
      expect(summary.events[0]).toMatchObject({
        level: "ERROR",
        event: "catalog_operational_record",
        sessionId: "correlation-operation-sensitive",
        data: {
          input_fingerprint: FINGERPRINT,
          correlation_id: "correlation-operation-sensitive",
          checksums: { input: CHECKSUM },
          failure: { category: "timeout", code: "source_timeout", retryable: true },
        },
      });

      const allBoundaries = JSON.stringify({ persisted, summary: summary.events, api: operationalApiSummary(persisted) });
      for (const forbidden of [
        SECRET,
        "warning-token",
        "context-token",
        "metadata-token",
        "url-token",
        "metadata-query",
        "nested-password",
        "metadata-password",
        "C:\\\\private",
        "C:\\\\catalog",
        "/tmp/private.step",
      ]) {
        expect(allBoundaries).not.toContain(forbidden);
      }
      expect(allBoundaries).not.toContain("7,8,9");
      expect(allBoundaries).not.toContain("4,5,6");
      expect(operationalApiSummary(persisted)).toEqual(expect.objectContaining({
        id: "operation-sensitive",
        correlation_id: "correlation-operation-sensitive",
        warning_codes: expect.arrayContaining(["warning-0", "operational_warnings_truncated"]),
        failure: { category: "timeout", code: "source_timeout", retryable: true },
      }));
    } finally {
      temporary.close();
    }
  });

  it("rejects configured secrets in fixed fingerprints before persistence", () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-operation-recorder-digest" });
    try {
      runCatalogMigrations(temporary.connection);
      const repository = new OperationRepository(temporary.connection);
      const recorder = new OperationalRecorder({ repository, secrets: [FINGERPRINT] });

      expect(() => recorder.record({
        ...baseInput("operation-protected-fingerprint"),
        kind: "validation",
      })).toThrow(/protected content/);
      expect(temporary.connection.prepare("SELECT COUNT(*) AS count FROM operational_records").get()).toEqual({ count: 0 });
    } finally {
      temporary.close();
    }
  });
});
