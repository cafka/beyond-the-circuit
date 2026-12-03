import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  BudgetAuthorization,
  IsolationControls,
  OperationLimits,
  PublicHtmlRequestHeaderProfile,
  RequestHeaderProfileReference,
  SourceCandidate,
  SourceRecord,
} from "@btc/shared";
import {
  ArtifactLifecycleCoordinator,
  BudgetGuard,
  OperationalRecorder,
} from "../src/catalog/application";
import { InMemoryArtifactStore } from "../src/catalog/infrastructure/artifacts";
import {
  HttpResourceRetriever,
  NodeNetworkError,
  requestHeaderProfileReference,
  validatePublicHtmlRequestHeaderProfile,
  type PublisherRetrievalPolicy,
} from "../src/catalog/infrastructure/retrieval";
import {
  ArtifactMetadataRepository,
  BudgetRepository,
  OperationRepository,
  ProvenanceRepository,
  SourceRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type TemporaryCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";
import {
  bindAdapterProducedResourceLocator,
  normalizeSafeHttpsLocator,
  type DnsResolver,
  type HttpTransport,
  type HttpTransportRequest,
  type HttpTransportResponse,
  type ResolvedNetworkAddress,
  type RetrievalClock,
  type RetrievalRequest,
} from "../src/catalog/ports";
import {
  DeterministicIdGenerator,
  installDenyAllNetworkGuard,
  type DenyAllNetworkGuard,
} from "./support/deterministic";

const NOW = "2026-10-01T00:00:00.000Z";
const INITIAL = "https://official.example/board.pdf";
const REDIRECTED = "https://downloads.official.example/board.pdf";
const PUBLIC_ADDRESS = { address: "93.184.216.34", family: 4 } as const;
const ISOLATION: IsolationControls = {
  workspace_policy: "isolated",
  process_policy: "sandboxed",
  network_egress_policy: "allow-listed",
  credential_policy: "server-only",
};
const LIMITS: OperationLimits = {
  network_attempts: 3,
  conversion_attempts: 0,
  concurrent_operations: 1,
  redirects: 2,
  response_bytes: 1_024,
  decompressed_bytes: 2_048,
  operation_timeout_ms: 1_000,
  converter_cpu_ms: 1,
  converter_output_bytes: 1,
};
const SCOPE = {
  manufacturer: "Example",
  family: null,
  commercial_model: "Board",
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
} as const;
const HTML_PROFILE = validatePublicHtmlRequestHeaderProfile({
  schema_version: "btc-request-header-profile/1.0",
  id: "example-public-html",
  version: "1.0.0",
  profile_sha256: "778e5e7ba25d2e4828ccda02b456ec72195af58e92fb28bee3f07981f7fc5407",
  publisher: "Example Publisher",
  purpose: "public_html_discovery",
  approval: { status: "project_owner_approved", approved_for: "Example Publisher" },
  headers: {
    "user-agent": "BeyondTheCircuit/1.0 (educational electronics documentation client)",
    accept: "text/html, application/xhtml+xml;q=0.9",
    "accept-language": "en-US,en;q=0.8",
    "accept-encoding": "gzip, deflate, br",
  },
}) satisfies PublicHtmlRequestHeaderProfile;
const HTML_PROFILE_REF = requestHeaderProfileReference(HTML_PROFILE);

class FixedClock implements RetrievalClock {
  now(): Date { return new Date(NOW); }
  schedule(_callback: () => void, _delayMs: number): { cancel(): void } {
    return { cancel: () => undefined };
  }
}

class ImmediateTimeoutClock implements RetrievalClock {
  now(): Date { return new Date(NOW); }
  schedule(callback: () => void, _delayMs: number): { cancel(): void } {
    callback();
    return { cancel: () => undefined };
  }
}

class FakeDnsResolver implements DnsResolver {
  readonly calls: string[] = [];

  constructor(
    private readonly addresses: Readonly<Record<string, readonly ResolvedNetworkAddress[]>>,
    private readonly onResolve?: (hostname: string) => void,
  ) {}

  async resolve(hostname: string, _signal: AbortSignal): Promise<readonly ResolvedNetworkAddress[]> {
    this.calls.push(hostname);
    this.onResolve?.(hostname);
    return this.addresses[hostname] ?? [];
  }
}

class FakeHttpTransport implements HttpTransport {
  readonly calls: HttpTransportRequest[] = [];

  constructor(
    private readonly responses: Readonly<Record<string, HttpTransportResponse>>,
    private readonly onRequest?: (request: HttpTransportRequest) => void,
  ) {}

  async request(request: HttpTransportRequest): Promise<HttpTransportResponse> {
    this.calls.push(request);
    this.onRequest?.(request);
    const response = this.responses[request.locator];
    if (response === undefined) throw new Error(`No fake response for ${request.locator}`);
    return response;
  }
}

function body(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* (): AsyncGenerator<Uint8Array> { yield bytes; })();
}

function response(status: number, bytes: Uint8Array, headers: Record<string, string> = {}): HttpTransportResponse {
  return { status, headers, body: body(bytes) };
}

function pdf(label = "fixture"): Uint8Array {
  return new TextEncoder().encode(`%PDF-1.7\n${label}\n%%EOF`);
}

function authorization(
  resources: readonly string[],
  limits: OperationLimits = LIMITS,
  operationKind: "documentation_discovery" | "source_inspection" | "resource_retrieval" = "resource_retrieval",
  requestHeaderProfiles: readonly RequestHeaderProfileReference[] = [],
): BudgetAuthorization {
  return {
    schema_version: "1.0",
    id: "authorization-1",
    kind: "real_network",
    state: "active",
    preflight_manifest_id: null,
    preflight_manifest_version: null,
    preflight_manifest_sha256: null,
    reviewed_by_review_id: null,
    operation_kinds: [operationKind],
    exact_resources: [...resources],
    adapter_ids_and_versions: ["official-adapter@1.0"],
    request_header_profiles: [...requestHeaderProfiles],
    converter_id_and_version: null,
    allowed_formats: ["pdf"],
    isolation: ISOLATION,
    limits,
    max_attempts: Math.max(1, resources.length),
    max_amounts: [{ amount: 0, currency_or_credit: "USD" }],
    valid_from: "2026-09-30T00:00:00.000Z",
    valid_until: "2026-10-02T00:00:00.000Z",
    authorized_by: "owner",
    created_at: NOW,
  };
}

interface TestContext {
  readonly database: TemporaryCatalogDatabase;
  readonly source: SourceRecord;
  readonly candidate: SourceCandidate;
  readonly policies: readonly PublisherRetrievalPolicy[];
  createRetriever(
    dnsResolver: DnsResolver,
    transport: HttpTransport,
    hardLimits?: OperationLimits,
    clock?: RetrievalClock,
  ): HttpResourceRetriever;
  request(
    limits?: OperationLimits,
    operationKind?: "documentation_discovery" | "source_inspection" | "resource_retrieval",
  ): RetrievalRequest;
}

function setup(
  resources: readonly string[] = [INITIAL],
  limits: OperationLimits = LIMITS,
  operationKind: "documentation_discovery" | "source_inspection" | "resource_retrieval" = "resource_retrieval",
  requestHeaderProfiles: readonly RequestHeaderProfileReference[] = [],
): TestContext {
  const database = createTemporaryCatalogDatabase({ prefix: "btc-http-retriever" });
  activeDatabases.push(database);
  runCatalogMigrations(database.connection);
  database.connection.prepare(
    `INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at)
     VALUES ('analysis-1', '1.0', 'rules-1', 'draft', ?)`,
  ).run([NOW]);

  const source: SourceRecord = {
    schema_version: "1.0",
    id: "source-1",
    analysis_version_id: "analysis-1",
    publisher: "Example Publisher",
    official: true,
    locator: INITIAL,
    resource_kind: "schematic",
    publication_date: null,
    applicability: SCOPE,
    created_at: NOW,
    accessed_at: null,
    retrieval_result: null,
  };
  new SourceRepository(database.connection).save(source);
  const candidate: SourceCandidate = {
    schema_version: "1.0",
    id: source.id,
    publisher: source.publisher,
    official: source.official,
    locator: source.locator,
    resource_kind: source.resource_kind,
    publication_date: null,
    applicability: SCOPE,
    discovery_basis: ["fixture descriptor"],
  };
  new BudgetRepository(database.connection).saveAuthorization(
    authorization(resources, limits, operationKind, requestHeaderProfiles),
  );

  const recorder = new OperationalRecorder({ repository: new OperationRepository(database.connection) });
  const guardIds = new DeterministicIdGenerator("budget");
  const guard = new BudgetGuard({
    connection: database.connection,
    recorder,
    now: () => NOW,
    nextId: guardIds.next,
  });
  const lifecycle = new ArtifactLifecycleCoordinator({
    store: new InMemoryArtifactStore({ maxArtifactBytes: 8_192, now: () => new Date(NOW) }),
    connection: database.connection,
    maxSweepBatch: 5,
    now: () => new Date(NOW),
  });
  const retrieverIds = new DeterministicIdGenerator("retrieval-operation");
  const policies = [{
    publisher: source.publisher,
    allowedHostnames: ["official.example", "downloads.official.example"],
  }] as const;

  return {
    database,
    source,
    candidate,
    policies,
    createRetriever(
      dnsResolver,
      transport,
      hardLimits = LIMITS,
      clock = new FixedClock(),
    ): HttpResourceRetriever {
      return new HttpResourceRetriever({
        connection: database.connection,
        budgetGuard: guard,
        artifactLifecycle: lifecycle,
        recorder,
        dnsResolver,
        transport,
        clock,
        nextId: retrieverIds.next,
        publisherPolicies: policies,
        hardLimits,
      });
    },
    request(requestLimits = limits, requestedOperationKind = operationKind): RetrievalRequest {
      return {
        source,
        adapterLocator: bindAdapterProducedResourceLocator({
          candidate,
          source,
          adapterId: "official-adapter",
          adapterVersion: "1.0",
        }),
        requestHeaderProfile: null,
        authorization: {
          authorizationId: "authorization-1",
          conservativeAmount: 0,
          currencyOrCredit: "USD",
          isolation: ISOLATION,
          limits: requestLimits,
          format: "pdf",
          requestHeaderProfile: null,
        },
        operationKind: requestedOperationKind,
        operationId: "retrieve-1",
        correlationId: "correlation-1",
        analysisVersionId: "analysis-1",
        attemptId: "attempt-1",
        artifactId: "artifact-1",
        provenanceId: "provenance-1",
        artifactLinkId: "artifact-link-1",
        acceptedMediaTypes: ["application/pdf"],
      };
    },
  };
}

const activeDatabases: TemporaryCatalogDatabase[] = [];
let networkGuard: DenyAllNetworkGuard;

beforeEach(() => {
  networkGuard = installDenyAllNetworkGuard();
});

afterEach(() => {
  networkGuard.restore();
  for (const database of activeDatabases.splice(0)) database.close();
});

describe("HttpResourceRetriever authorization and network ordering", () => {
  it("retrieves an allow-listed public HTTPS resource without a budget reservation", async () => {
    const context = setup();
    const dns = new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] });
    const transport = new FakeHttpTransport({
      [INITIAL]: response(200, pdf("public"), { "content-type": "application/pdf" }),
    });
    const { authorization: _authorization, ...baseRequest } = context.request();

    const result = await context.createRetriever(dns, transport).retrieve({
      ...baseRequest,
      publicOperation: {
        mode: "public_https",
        limits: LIMITS,
        format: "pdf",
        requestHeaderProfile: null,
      },
    }, new AbortController().signal);

    expect(result).toMatchObject({ ok: true, attempt: { result: "ok" } });
    expect(dns.calls).toEqual(["official.example"]);
    expect(transport.calls).toHaveLength(1);
    expect(context.database.connection.prepare("SELECT COUNT(*) AS count FROM attempt_reservations").get())
      .toEqual({ count: 0 });
    expect(context.database.connection.prepare(
      "SELECT result FROM operational_records WHERE kind = 'resource_retrieval'",
    ).get()).toEqual({ result: "succeeded" });
  });

  it("commits a matching discovery reservation before DNS and transport", async () => {
    const context = setup([INITIAL], LIMITS, "documentation_discovery");
    const events: string[] = [];
    const dns = new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] }, () => {
      expect(context.database.connection.prepare("SELECT COUNT(*) AS count FROM attempt_reservations").get())
        .toEqual({ count: 1 });
      events.push("dns");
    });
    const transport = new FakeHttpTransport({
      [INITIAL]: response(200, pdf(), { "content-type": "application/pdf" }),
    }, () => {
      expect(context.database.connection.prepare("SELECT reserved_amount FROM attempt_reservations").get())
        .toEqual({ reserved_amount: 0 });
      events.push("transport");
    });

    const result = await context.createRetriever(dns, transport).retrieve(context.request(), new AbortController().signal);

    expect(result.ok).toBe(true);
    expect(events).toEqual(["dns", "transport"]);
    expect(dns.calls).toEqual(["official.example"]);
    expect(transport.calls[0]).toMatchObject({ address: PUBLIC_ADDRESS, locator: INITIAL });
    expect(context.database.connection.prepare(
      "SELECT operation_kind FROM attempt_reservations WHERE operation_id = 'retrieve-1'",
    ).get()).toEqual({ operation_kind: "documentation_discovery" });
  });

  it("sends exactly the approved public-HTML headers without secrets", async () => {
    const context = setup([INITIAL], LIMITS, "documentation_discovery", [HTML_PROFILE_REF]);
    const dns = new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] });
    const transport = new FakeHttpTransport({
      [INITIAL]: response(403, new TextEncoder().encode("Forbidden"), { "content-type": "text/html" }),
    }, (transportRequest) => {
      expect(transportRequest.headers).toEqual(HTML_PROFILE.headers);
      expect(Object.keys(transportRequest.headers).sort()).toEqual([
        "accept",
        "accept-encoding",
        "accept-language",
        "user-agent",
      ]);
      expect(JSON.stringify(transportRequest.headers).toLowerCase()).not.toMatch(
        /authorization|cookie|credential|password|proxy|referer|secret|token/,
      );
    });
    const baseRequest = context.request(LIMITS, "documentation_discovery");

    const result = await context.createRetriever(dns, transport).retrieve({
      ...baseRequest,
      requestHeaderProfile: HTML_PROFILE,
      authorization: { ...baseRequest.authorization, requestHeaderProfile: HTML_PROFILE_REF },
      acceptedMediaTypes: ["text/html"],
    }, new AbortController().signal);

    expect(result).toMatchObject({
      ok: false,
      attempt: {
        result: "access_denied",
        request_header_profile: HTML_PROFILE_REF,
      },
    });
    expect(transport.calls).toHaveLength(1);
    const operation = context.database.connection.prepare(
      "SELECT metadata_json FROM operational_records WHERE kind = 'documentation_discovery' ORDER BY started_at DESC LIMIT 1",
    ).get() as { metadata_json: string };
    expect(JSON.parse(operation.metadata_json)).toMatchObject({
      request_header_profile_id: HTML_PROFILE.id,
      request_header_profile_version: HTML_PROFILE.version,
      request_header_profile_sha256: HTML_PROFILE.profile_sha256,
    });
  });

  it("revalidates and separately authorizes every redirect target before its DNS lookup", async () => {
    const context = setup([INITIAL, REDIRECTED]);
    const reservationCounts: number[] = [];
    const dns = new FakeDnsResolver({
      "official.example": [PUBLIC_ADDRESS],
      "downloads.official.example": [{ address: "142.250.72.14", family: 4 }],
    }, () => {
      const row = context.database.connection.prepare("SELECT COUNT(*) AS count FROM attempt_reservations").get() as { count: number };
      reservationCounts.push(row.count);
    });
    const transport = new FakeHttpTransport({
      [INITIAL]: response(302, new Uint8Array(), { location: REDIRECTED }),
      [REDIRECTED]: response(200, pdf("redirected"), { "content-type": "application/pdf" }),
    });

    const result = await context.createRetriever(dns, transport).retrieve(context.request(), new AbortController().signal);

    expect(result).toMatchObject({ ok: true, redirectCount: 1 });
    expect(reservationCounts).toEqual([1, 2]);
    expect(dns.calls).toEqual(["official.example", "downloads.official.example"]);
    expect(context.database.connection.prepare(
      "SELECT exact_resource FROM attempt_reservations ORDER BY attempt_number",
    ).all()).toEqual([{ exact_resource: INITIAL }, { exact_resource: REDIRECTED }]);
  });
});

describe("HttpResourceRetriever SSRF, size, and media enforcement", () => {
  it("keeps DNS public-IP enforcement in direct public mode", async () => {
    const context = setup();
    const dns = new FakeDnsResolver({
      "official.example": [{ address: "169.254.169.254", family: 4 }],
    });
    const transport = new FakeHttpTransport({});
    const { authorization: _authorization, ...baseRequest } = context.request();

    const result = await context.createRetriever(dns, transport).retrieve({
      ...baseRequest,
      publicOperation: {
        mode: "public_https",
        limits: LIMITS,
        format: "pdf",
        requestHeaderProfile: null,
      },
    }, new AbortController().signal);

    expect(result).toMatchObject({
      ok: false,
      attempt: { result: "blocked_security", failure: { code: "dns_address_blocked" } },
    });
    expect(transport.calls).toHaveLength(0);
    expect(context.database.connection.prepare("SELECT COUNT(*) AS count FROM attempt_reservations").get())
      .toEqual({ count: 0 });
  });

  for (const blockedAddress of ["127.0.0.1", "10.0.0.8", "192.0.2.10", "169.254.169.254"]) {
    it(`blocks reserved DNS address ${blockedAddress} before transport`, async () => {
      const context = setup();
      const dns = new FakeDnsResolver({
        "official.example": [{ address: blockedAddress, family: 4 }],
      });
      const transport = new FakeHttpTransport({});

      const result = await context.createRetriever(dns, transport).retrieve(context.request(), new AbortController().signal);

      expect(result).toMatchObject({
        ok: false,
        attempt: { result: "blocked_security", failure: { code: "dns_address_blocked" } },
      });
      expect(transport.calls).toHaveLength(0);
    });
  }

  it("classifies a response-byte overrun as size_exceeded", async () => {
    const small = { ...LIMITS, response_bytes: 8, decompressed_bytes: 32 };
    const context = setup([INITIAL], small);
    const dns = new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] });
    const transport = new FakeHttpTransport({
      [INITIAL]: response(200, pdf("too large"), { "content-type": "application/pdf" }),
    });

    const result = await context.createRetriever(dns, transport, LIMITS).retrieve(
      context.request(small),
      new AbortController().signal,
    );

    expect(result).toMatchObject({
      ok: false,
      attempt: { result: "size_exceeded", failure: { code: "response_size_exceeded" } },
    });
  });

  it("classifies an inflated-body overrun as a decompressed size failure", async () => {
    const small = { ...LIMITS, decompressed_bytes: 32 };
    const context = setup([INITIAL], small);
    const dns = new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] });
    const compressed = gzipSync(pdf("repeated".repeat(64)));
    expect(compressed.byteLength).toBeLessThanOrEqual(small.response_bytes);
    const transport = new FakeHttpTransport({
      [INITIAL]: response(200, compressed, {
        "content-encoding": "gzip",
        "content-type": "application/pdf",
      }),
    });

    const result = await context.createRetriever(dns, transport, LIMITS).retrieve(
      context.request(small),
      new AbortController().signal,
    );

    expect(result).toMatchObject({
      ok: false,
      attempt: { result: "size_exceeded", failure: { code: "decompressed_size_exceeded" } },
    });
  });

  it("rejects HTML disguised with an approved PDF Content-Type", async () => {
    const context = setup();
    const dns = new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] });
    const transport = new FakeHttpTransport({
      [INITIAL]: response(200, new TextEncoder().encode("<!doctype html><html>denied</html>"), {
        "content-type": "application/pdf",
      }),
    });

    const result = await context.createRetriever(dns, transport).retrieve(context.request(), new AbortController().signal);

    expect(result).toMatchObject({
      ok: false,
      attempt: { result: "invalid_content", failure: { code: "media_type_mismatch" } },
    });
    expect(new ArtifactMetadataRepository(context.database.connection).getById("artifact-1")).toBeNull();
  });
});

describe("HttpResourceRetriever safe locators and missing failure categories", () => {
  it("removes fragments and rejects credential-bearing locators before retrieval", () => {
    expect(normalizeSafeHttpsLocator(`${INITIAL}?download=1#private-fragment`))
      .toBe(`${INITIAL}?download=1`);
    expect(() => normalizeSafeHttpsLocator(`https://user:password@official.example/board.pdf`))
      .toThrow("Resource locator must not contain user information");
    expect(() => normalizeSafeHttpsLocator(`${INITIAL}?access_token=private-token`))
      .toThrow("Resource locator must not contain secret query parameters");
  });

  const missingFailureCases = [
    {
      label: "HTTP error",
      result: "http_error",
      code: "http_status",
      execute: async (context: TestContext) => context.createRetriever(
        new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] }),
        new FakeHttpTransport({ [INITIAL]: response(503, new Uint8Array()) }),
      ).retrieve(context.request(), new AbortController().signal),
    },
    {
      label: "access denial",
      result: "access_denied",
      code: "http_status",
      execute: async (context: TestContext) => context.createRetriever(
        new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] }),
        new FakeHttpTransport({ [INITIAL]: response(403, new Uint8Array()) }),
      ).retrieve(context.request(), new AbortController().signal),
    },
    {
      label: "interrupted transport",
      result: "interrupted",
      code: "transport_failed",
      execute: async (context: TestContext) => context.createRetriever(
        new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] }),
        new FakeHttpTransport({}),
      ).retrieve(context.request(), new AbortController().signal),
    },
    {
      label: "timeout",
      result: "timeout",
      code: "operation_timeout",
      execute: async (context: TestContext) => context.createRetriever(
        new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] }),
        new FakeHttpTransport({}),
        LIMITS,
        new ImmediateTimeoutClock(),
      ).retrieve(context.request(), new AbortController().signal),
    },
    {
      label: "authorization rejection",
      result: "authorization_rejected",
      code: "authorization_rejected",
      execute: async (context: TestContext) => {
        const request = context.request();
        return context.createRetriever(
          new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] }),
          new FakeHttpTransport({}),
        ).retrieve({
          ...request,
          authorization: { ...request.authorization, authorizationId: "missing-authorization" },
        }, new AbortController().signal);
      },
    },
  ] as const;

  it.each(missingFailureCases)(
    "records $label with its exact category and retains the source candidate",
    async ({ result: expectedResult, code: expectedCode, execute }) => {
      const context = setup();

      const result = await execute(context);

      expect(result).toMatchObject({
        ok: false,
        source: { id: context.candidate.id, retrieval_result: expectedResult },
        attempt: {
          source_id: context.candidate.id,
          result: expectedResult,
          failure: { category: expectedResult, code: expectedCode },
          artifact_id: null,
        },
        artifact: null,
      });
      expect(new SourceRepository(context.database.connection).getAggregate(context.candidate.id))
        .toMatchObject({
          source: { id: context.candidate.id, locator: context.candidate.locator },
          attempts: [{ result: expectedResult, failure: { category: expectedResult, code: expectedCode } }],
        });
    },
  );
});

describe("HttpResourceRetriever bounded network diagnostics", () => {
  const diagnostics = [
    ["certificate", "CERT_HAS_EXPIRED", "transport_certificate_failed", false],
    ["socket", "ECONNREFUSED", "transport_socket_failed", true],
    ["family", "ERR_INVALID_IP_ADDRESS", "transport_family_failed", false],
    ["lookup", "ENOTFOUND", "transport_lookup_failed", true],
    ["abort", "ABORT_ERR", "transport_aborted", true],
    ["protocol", "EPROTO", "transport_protocol_failed", false],
  ] as const;

  it.each(diagnostics)(
    "persists a distinct sanitized %s failure",
    async (kind, nodeCode, expectedCode, retryable) => {
      const context = setup();
      const dns = new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] });
      const transport: HttpTransport = {
        request: async () => {
          throw new NodeNetworkError(kind, nodeCode, {
            cause: new Error("secret-token C:\\private\\transport.log"),
          });
        },
      };

      const result = await context.createRetriever(dns, transport).retrieve(
        context.request(),
        new AbortController().signal,
      );

      expect(result).toMatchObject({
        ok: false,
        attempt: {
          result: "interrupted",
          failure: { code: expectedCode, retryable },
        },
      });
      expect(result.attempt.failure?.message).toBe(`HTTPS transport ${{
        abort: "was aborted",
        certificate: "certificate verification failed",
        family: "address family selection failed",
        lookup: "name lookup failed",
        protocol: "protocol negotiation failed",
        socket: "socket connection failed",
      }[kind]} (${nodeCode})`);
      expect(JSON.stringify(result.attempt.failure)).not.toContain("secret-token");
      expect(JSON.stringify(result.attempt.failure)).not.toContain("private");
    },
  );
});

describe("HttpResourceRetriever authorized artifact persistence", () => {
  it("activates bytes only through integrity metadata and atomically links attempt and provenance", async () => {
    const context = setup();
    const dns = new FakeDnsResolver({ "official.example": [PUBLIC_ADDRESS] });
    const transport = new FakeHttpTransport({
      [INITIAL]: response(200, pdf("persisted"), {
        "content-type": "application/pdf; charset=binary",
        "content-length": String(pdf("persisted").byteLength),
      }),
    });

    const result = await context.createRetriever(dns, transport).retrieve(context.request(), new AbortController().signal);

    expect(result).toMatchObject({
      ok: true,
      artifact: { id: "artifact-1", state: "active", media_type: "application/pdf" },
      attempt: { id: "attempt-1", result: "ok", artifact_id: "artifact-1" },
      source: { accessed_at: NOW, retrieval_result: "ok" },
    });
    const metadata = new ArtifactMetadataRepository(context.database.connection);
    expect(metadata.listLinks("artifact-1")).toEqual([
      expect.objectContaining({ id: "artifact-link-1", provenance_id: "provenance-1", role: "source_resource" }),
    ]);
    expect(new ProvenanceRepository(context.database.connection).getById("provenance-1")).toMatchObject({
      source_ids: ["source-1"],
      resource_attempt_ids: ["attempt-1"],
      artifact_ids: ["artifact-1"],
      source_locators: [INITIAL],
      adapters: [{ id: "official-adapter", version: "1.0" }],
    });
    expect(context.database.connection.prepare(
      "SELECT result FROM operational_records WHERE kind = 'resource_retrieval'",
    ).get()).toEqual({ result: "succeeded" });
  });
});
