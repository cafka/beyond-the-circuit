import type {
  ArtifactRecord,
  IsolationControls,
  PreflightOperationLimits,
  PublicHtmlRequestHeaderProfile,
  RequestHeaderProfileReference,
  ResourceAttempt,
  SourceCandidate,
  SourceRecord,
} from "@btc/shared";

const ADAPTER_LOCATOR_BRAND: unique symbol = Symbol("AdapterProducedResourceLocator");

export interface AdapterProducedResourceLocator {
  readonly sourceId: string;
  readonly publisher: string;
  readonly locator: string;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly [ADAPTER_LOCATOR_BRAND]: true;
}

export interface AdapterLocatorInput {
  readonly candidate: SourceCandidate;
  readonly source: SourceRecord;
  readonly adapterId: string;
  readonly adapterVersion: string;
}

const SECRET_QUERY_KEYS = new Set([
  "access_token",
  "api_key",
  "apikey",
  "auth",
  "authorization",
  "credential",
  "key",
  "password",
  "secret",
  "sig",
  "signature",
  "token",
  "x-amz-credential",
  "x-amz-signature",
  "x-goog-credential",
  "x-goog-signature",
]);

/** Normalizes a storage-safe HTTPS locator and rejects embedded credentials or query secrets. */
export function normalizeSafeHttpsLocator(rawLocator: string): string {
  let locator: URL;
  try {
    locator = new URL(rawLocator);
  } catch {
    throw new TypeError("Resource locator must be an absolute URL");
  }
  if (locator.protocol !== "https:") throw new TypeError("Resource locator must use HTTPS");
  if (locator.username.length > 0 || locator.password.length > 0) {
    throw new TypeError("Resource locator must not contain user information");
  }
  for (const key of locator.searchParams.keys()) {
    if (SECRET_QUERY_KEYS.has(key.toLowerCase())) {
      throw new TypeError("Resource locator must not contain secret query parameters");
    }
  }
  locator.hash = "";
  return locator.toString();
}

/**
 * Creates the in-process capability accepted by ResourceRetriever. Generic API payloads cannot
 * manufacture the symbol brand, and the candidate must match its persisted SourceRecord exactly.
 */
export function bindAdapterProducedResourceLocator(input: AdapterLocatorInput): AdapterProducedResourceLocator {
  if (input.adapterId.trim().length === 0 || input.adapterVersion.trim().length === 0) {
    throw new TypeError("Source adapter identity and version are required");
  }
  const candidateLocator = normalizeSafeHttpsLocator(input.candidate.locator);
  const sourceLocator = normalizeSafeHttpsLocator(input.source.locator);
  if (
    input.candidate.id !== input.source.id
    || input.candidate.schema_version !== input.source.schema_version
    || input.candidate.publisher !== input.source.publisher
    || input.candidate.official !== input.source.official
    || input.candidate.resource_kind !== input.source.resource_kind
    || candidateLocator !== sourceLocator
  ) {
    throw new TypeError("Adapter candidate does not match its persisted source");
  }
  return Object.freeze({
    sourceId: input.source.id,
    publisher: input.source.publisher,
    locator: sourceLocator,
    adapterId: input.adapterId,
    adapterVersion: input.adapterVersion,
    [ADAPTER_LOCATOR_BRAND]: true as const,
  });
}

export function isAdapterProducedResourceLocator(value: unknown): value is AdapterProducedResourceLocator {
  return typeof value === "object" && value !== null
    && (value as Partial<AdapterProducedResourceLocator>)[ADAPTER_LOCATOR_BRAND] === true;
}

export interface RetrievalAuthorization {
  readonly authorizationId: string;
  readonly conservativeAmount: number;
  readonly currencyOrCredit: string;
  readonly isolation: IsolationControls;
  readonly limits: PreflightOperationLimits;
  readonly format: string | null;
  readonly requestHeaderProfile: RequestHeaderProfileReference | null;
}

/** Direct policy for allow-listed public HTTPS resources. It carries safety limits, not approval state. */
export interface PublicHttpsRetrievalPolicy {
  readonly mode: "public_https";
  readonly limits: PreflightOperationLimits;
  readonly format: string | null;
  readonly requestHeaderProfile: RequestHeaderProfileReference | null;
}

export interface RetrievalRequest {
  readonly source: SourceRecord;
  readonly adapterLocator: AdapterProducedResourceLocator;
  readonly requestHeaderProfile: PublicHtmlRequestHeaderProfile | null;
  /** Legacy budgeted path retained for paid/non-public operations. Exactly one admission mode is allowed. */
  readonly authorization?: RetrievalAuthorization;
  /** Direct public HTTPS path. It never invokes BudgetGuard. */
  readonly publicOperation?: PublicHttpsRetrievalPolicy;
  readonly operationKind: "documentation_discovery" | "source_inspection" | "resource_retrieval";
  readonly operationId: string;
  readonly correlationId: string;
  readonly analysisVersionId: string;
  readonly attemptId: string;
  readonly artifactId: string;
  readonly provenanceId: string;
  readonly artifactLinkId: string;
  readonly acceptedMediaTypes: readonly string[];
  readonly expectedSha256?: string;
}

export interface RetrievalSuccess {
  readonly ok: true;
  readonly source: SourceRecord;
  readonly attempt: ResourceAttempt;
  readonly artifact: ArtifactRecord;
  readonly safeLocator: string;
  readonly resolvedLocator: string;
  readonly mediaType: string;
  readonly httpStatus: number;
  readonly redirectCount: number;
}

export interface RetrievalFailure {
  readonly ok: false;
  readonly source: SourceRecord;
  readonly attempt: ResourceAttempt;
  readonly artifact: null;
  readonly safeLocator: string;
  readonly resolvedLocator: string;
  readonly httpStatus: number | null;
  readonly redirectCount: number;
}

export type RetrievalResult = RetrievalSuccess | RetrievalFailure;

export interface ResourceRetriever {
  retrieve(request: RetrievalRequest, signal: AbortSignal): Promise<RetrievalResult>;
}

export interface ResolvedNetworkAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface DnsResolver {
  resolve(hostname: string, signal: AbortSignal): Promise<readonly ResolvedNetworkAddress[]>;
}

export interface HttpTransportRequest {
  readonly locator: string;
  readonly hostname: string;
  readonly address: ResolvedNetworkAddress;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface HttpTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AsyncIterable<Uint8Array>;
}

/** Transport never follows redirects and must connect to the resolver-approved address. */
export interface HttpTransport {
  request(request: HttpTransportRequest): Promise<HttpTransportResponse>;
}

export interface RetrievalClock {
  now(): Date;
  schedule(callback: () => void, delayMs: number): { cancel(): void };
}
