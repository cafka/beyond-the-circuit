import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type {
  FailureCategory,
  PreflightOperationLimits,
  ResourceAttempt,
  ResourceAttemptResult,
  ResourceFailure,
} from "@btc/shared";
import {
  ArtifactLifecycleCoordinator,
  type BudgetInvocationGuard,
  BudgetGuardError,
  OperationalRecorder,
} from "../../application";
import {
  ArtifactMetadataRepository,
  ProvenanceRepository,
  SourceRepository,
} from "../sqlite";
import type { SqliteConnectionPort } from "../../ports";
import {
  isAdapterProducedResourceLocator,
  normalizeSafeHttpsLocator,
  type DnsResolver,
  type HttpTransport,
  type HttpTransportRequest,
  type HttpTransportResponse,
  type ResolvedNetworkAddress,
  type ResourceRetriever,
  type RetrievalClock,
  type RetrievalRequest,
  type RetrievalResult,
} from "../../ports";
import {
  requestHeaderProfileReference,
  sameRequestHeaderProfileReference,
  validatePublicHtmlRequestHeaderProfile,
} from "./requestHeaderProfile";

const MAX_DIAGNOSTIC_LENGTH = 500;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface PublisherRetrievalPolicy {
  readonly publisher: string;
  readonly allowedHostnames: readonly string[];
  readonly allowedPorts?: readonly number[];
}

export interface HttpResourceRetrieverOptions {
  readonly connection: SqliteConnectionPort;
  readonly budgetGuard: BudgetInvocationGuard;
  readonly artifactLifecycle: ArtifactLifecycleCoordinator;
  readonly recorder: OperationalRecorder;
  readonly dnsResolver: DnsResolver;
  readonly transport: HttpTransport;
  readonly clock: RetrievalClock;
  readonly nextId: () => string;
  readonly publisherPolicies: readonly PublisherRetrievalPolicy[];
  readonly hardLimits: PreflightOperationLimits;
}

export type RetrievalFailureCode =
  | "adapter_locator_required"
  | "source_locator_mismatch"
  | "publisher_not_allowed"
  | "hostname_not_allowed"
  | "port_not_allowed"
  | "dns_no_addresses"
  | "dns_address_blocked"
  | "dns_lookup_failed"
  | "redirect_limit_exceeded"
  | "network_attempt_limit_exceeded"
  | "redirect_location_missing"
  | "http_status"
  | "content_length_exceeded"
  | "response_size_exceeded"
  | "decompressed_size_exceeded"
  | "unsupported_content_encoding"
  | "media_type_mismatch"
  | "checksum_mismatch"
  | "operation_timeout"
  | "operation_interrupted"
  | "transport_aborted"
  | "transport_certificate_failed"
  | "transport_family_failed"
  | "transport_lookup_failed"
  | "transport_protocol_failed"
  | "transport_socket_failed"
  | "transport_failed"
  | "authorization_rejected"
  | "invalid_request"
  | "artifact_persistence_failed";

export type NodeNetworkFailureKind =
  | "abort"
  | "certificate"
  | "family"
  | "lookup"
  | "protocol"
  | "socket"
  | "unknown";

const CERTIFICATE_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);
const LOOKUP_ERROR_CODES = new Set(["EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "EAI_NONAME", "ENOTFOUND"]);
const SOCKET_ERROR_CODES = new Set([
  "EADDRNOTAVAIL", "ECONNREFUSED", "ECONNRESET", "EHOSTDOWN", "EHOSTUNREACH",
  "ENETDOWN", "ENETRESET", "ENETUNREACH", "EPIPE", "ETIMEDOUT",
]);
const SAFE_NODE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,79}$/;

function nodeErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = String((error as { code?: unknown }).code ?? "").toUpperCase();
  return SAFE_NODE_ERROR_CODE.test(code) ? code : null;
}

export class NodeNetworkError extends Error {
  constructor(
    readonly kind: NodeNetworkFailureKind,
    readonly nodeCode: string | null,
    options?: ErrorOptions,
  ) {
    const label = {
      abort: "was aborted",
      certificate: "certificate verification failed",
      family: "address family selection failed",
      lookup: "name lookup failed",
      protocol: "protocol negotiation failed",
      socket: "socket connection failed",
      unknown: "failed",
    }[kind];
    super(`HTTPS transport ${label}${nodeCode === null ? "" : ` (${nodeCode})`}`, options);
    this.name = "NodeNetworkError";
  }
}

export function classifyNodeNetworkError(
  error: unknown,
  forcedKind?: Exclude<NodeNetworkFailureKind, "unknown">,
): NodeNetworkError {
  if (error instanceof NodeNetworkError) return error;
  const code = nodeErrorCode(error);
  let kind: NodeNetworkFailureKind;
  if (forcedKind !== undefined) kind = forcedKind;
  else if (code === "ABORT_ERR" || code === "ERR_ABORTED" || error instanceof DOMException && error.name === "AbortError") kind = "abort";
  else if (code !== null && (CERTIFICATE_ERROR_CODES.has(code) || code.startsWith("CERT_"))) kind = "certificate";
  else if (code === "ERR_INVALID_IP_ADDRESS") kind = "family";
  else if (code !== null && LOOKUP_ERROR_CODES.has(code)) kind = "lookup";
  else if (code === "EPROTO" || code !== null && (code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_"))) kind = "protocol";
  else if (code !== null && SOCKET_ERROR_CODES.has(code)) kind = "socket";
  else kind = "unknown";
  return new NodeNetworkError(kind, code, { cause: error });
}

function retrievalErrorFromNodeNetwork(error: NodeNetworkError): RetrievalError {
  const diagnostics: Record<NodeNetworkFailureKind, {
    code: RetrievalFailureCode;
    retryable: boolean;
  }> = {
    abort: { code: "transport_aborted", retryable: true },
    certificate: { code: "transport_certificate_failed", retryable: false },
    family: { code: "transport_family_failed", retryable: false },
    lookup: { code: "transport_lookup_failed", retryable: true },
    protocol: { code: "transport_protocol_failed", retryable: false },
    socket: { code: "transport_socket_failed", retryable: true },
    unknown: { code: "transport_failed", retryable: true },
  };
  const diagnostic = diagnostics[error.kind];
  return new RetrievalError("interrupted", diagnostic.code, error.message, diagnostic.retryable, null, { cause: error });
}

class RetrievalError extends Error {
  constructor(
    readonly result: Exclude<ResourceAttemptResult, "ok">,
    readonly code: RetrievalFailureCode,
    message: string,
    readonly retryable: boolean,
    readonly httpStatus: number | null = null,
    options?: ErrorOptions,
  ) {
    super(boundedDiagnostic(message), options);
    this.name = "RetrievalError";
  }
}

interface BufferedResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBytes: Uint8Array;
}

interface AcquiredSlot {
  release(): void;
}

interface Waiter {
  readonly key: string;
  readonly limit: number;
  readonly resolve: (slot: AcquiredSlot) => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal;
  abortListener: (() => void) | null;
}

class ConcurrencyGate {
  private globalActive = 0;
  private readonly activeByKey = new Map<string, number>();
  private readonly queue: Waiter[] = [];

  constructor(private readonly globalLimit: number) {
    if (!Number.isSafeInteger(globalLimit) || globalLimit <= 0) {
      throw new TypeError("Global retrieval concurrency must be a positive safe integer");
    }
  }

  acquire(key: string, limit: number, signal: AbortSignal): Promise<AcquiredSlot> {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > this.globalLimit) {
      return Promise.reject(new RetrievalError(
        "blocked_security", "invalid_request", "Retrieval concurrency limit is invalid", false,
      ));
    }
    if (signal.aborted) {
      return Promise.reject(new RetrievalError(
        "interrupted", "operation_interrupted", "Retrieval was interrupted before admission", true,
      ));
    }
    return new Promise<AcquiredSlot>((resolve, reject) => {
      const waiter: Waiter = { key, limit, resolve, reject, signal, abortListener: null };
      waiter.abortListener = () => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new RetrievalError(
          "interrupted", "operation_interrupted", "Retrieval was interrupted while waiting for admission", true,
        ));
      };
      signal.addEventListener("abort", waiter.abortListener, { once: true });
      this.queue.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    for (let index = 0; index < this.queue.length;) {
      const waiter = this.queue[index]!;
      const keyActive = this.activeByKey.get(waiter.key) ?? 0;
      if (this.globalActive >= this.globalLimit || keyActive >= waiter.limit) {
        index += 1;
        continue;
      }
      this.queue.splice(index, 1);
      if (waiter.abortListener !== null) waiter.signal.removeEventListener("abort", waiter.abortListener);
      this.globalActive += 1;
      this.activeByKey.set(waiter.key, keyActive + 1);
      let released = false;
      waiter.resolve({
        release: () => {
          if (released) return;
          released = true;
          this.globalActive -= 1;
          const remaining = (this.activeByKey.get(waiter.key) ?? 1) - 1;
          if (remaining === 0) this.activeByKey.delete(waiter.key);
          else this.activeByKey.set(waiter.key, remaining);
          this.pump();
        },
      });
    }
  }
}

function boundedDiagnostic(value: string): string {
  const normalized = value.replace(/[\r\n\t]+/g, " ").trim();
  return (normalized.length > 0 ? normalized : "Retrieval failed").slice(0, MAX_DIAGNOSTIC_LENGTH);
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function elapsedMilliseconds(clock: RetrievalClock, startedAt: Date): number {
  return Math.max(0, Math.trunc(clock.now().getTime() - startedAt.getTime()));
}

function canonicalMediaType(value: string | undefined): string | null {
  if (value === undefined) return null;
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType !== undefined && mediaType.length > 0 ? mediaType : null;
}

function parseIpv4(address: string): readonly number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const numbers = parts.map((part) => Number(part));
  return numbers.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? numbers : null;
}

export function isPublicNetworkAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const octets = parseIpv4(address);
    if (octets === null) return false;
    const [a, b, c] = octets as [number, number, number, number];
    return !(
      a === 0
      || a === 10
      || a === 100 && b >= 64 && b <= 127
      || a === 127
      || a === 169 && b === 254
      || a === 172 && b >= 16 && b <= 31
      || a === 192 && b === 0 && c === 0
      || a === 192 && b === 0 && c === 2
      || a === 192 && b === 88 && c === 99
      || a === 192 && b === 168
      || a === 198 && (b === 18 || b === 19)
      || a === 198 && b === 51 && c === 100
      || a === 203 && b === 0 && c === 113
      || a >= 224
    );
  }
  if (family !== 6) return false;
  const normalized = address.toLowerCase();
  if (normalized.includes(".")) {
    const mapped = normalized.slice(normalized.lastIndexOf(":") + 1);
    return normalized.startsWith("::ffff:") && isPublicNetworkAddress(mapped);
  }
  const firstText = normalized.split(":", 1)[0] ?? "";
  const first = Number.parseInt(firstText.length === 0 ? "0" : firstText, 16);
  if (!Number.isFinite(first) || first < 0x2000 || first > 0x3fff) return false;
  return !(
    normalized.startsWith("2001:db8:")
    || normalized === "2001:db8::"
    || normalized.startsWith("2001:0:")
    || normalized.startsWith("2001:1:")
    || normalized.startsWith("2001:2:")
    || normalized.startsWith("2002:")
  );
}

function assertHardLimits(requested: PreflightOperationLimits, hard: PreflightOperationLimits): void {
  const keys: ReadonlyArray<keyof PreflightOperationLimits> = [
    "network_attempts", "conversion_attempts", "concurrent_operations", "redirects",
    "response_bytes", "decompressed_bytes", "operation_timeout_ms", "converter_cpu_ms",
    "converter_output_bytes",
  ];
  for (const key of keys) {
    const value = requested[key];
    if (value === undefined) continue;
    const hardValue = hard[key];
    if (hardValue === undefined || !Number.isSafeInteger(value) || value < 0 || value > hardValue) {
      throw new RetrievalError("blocked_security", "invalid_request", `Retrieval limit ${key} is invalid`, false);
    }
  }
  if (requested.network_attempts <= 0 || requested.concurrent_operations <= 0 || requested.operation_timeout_ms <= 0) {
    throw new RetrievalError("blocked_security", "invalid_request", "Retrieval limits must permit one bounded attempt", false);
  }
}

function bytesFromChunks(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function collectResponseBody(
  response: HttpTransportResponse,
  responseLimit: number,
): Promise<Uint8Array> {
  const contentLength = response.headers["content-length"];
  if (contentLength !== undefined) {
    const declared = Number(contentLength);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      throw new RetrievalError("invalid_content", "invalid_request", "Response Content-Length is invalid", false);
    }
    if (declared > responseLimit) {
      throw new RetrievalError("size_exceeded", "content_length_exceeded", "Response exceeds its byte limit", false);
    }
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      if (!(chunk instanceof Uint8Array)) {
        throw new RetrievalError("invalid_content", "invalid_request", "Transport yielded an invalid body chunk", false);
      }
      size += chunk.byteLength;
      if (size > responseLimit) {
        throw new RetrievalError("size_exceeded", "response_size_exceeded", "Response exceeds its byte limit", false);
      }
      chunks.push(Uint8Array.from(chunk));
    }
  } catch (error) {
    if (error instanceof RetrievalError) throw error;
    if (error instanceof NodeNetworkError) throw retrievalErrorFromNodeNetwork(error);
    throw new RetrievalError("interrupted", "transport_failed", "Response transfer was interrupted", true, null, { cause: error });
  }
  return bytesFromChunks(chunks, size);
}

function decodeResponseBody(rawBytes: Uint8Array, encodingHeader: string | undefined, limit: number): Uint8Array {
  const encoding = (encodingHeader ?? "identity").trim().toLowerCase();
  try {
    let decoded: Buffer;
    if (encoding === "" || encoding === "identity") decoded = Buffer.from(rawBytes);
    else if (encoding === "gzip" || encoding === "x-gzip") {
      decoded = gunzipSync(rawBytes, { maxOutputLength: limit + 1 });
    } else if (encoding === "deflate") {
      decoded = inflateSync(rawBytes, { maxOutputLength: limit + 1 });
    } else if (encoding === "br") {
      decoded = brotliDecompressSync(rawBytes, { maxOutputLength: limit + 1 });
    } else {
      throw new RetrievalError(
        "invalid_content", "unsupported_content_encoding", "Response content encoding is unsupported", false,
      );
    }
    if (decoded.byteLength > limit) {
      throw new RetrievalError(
        "size_exceeded", "decompressed_size_exceeded", "Decompressed response exceeds its byte limit", false,
      );
    }
    return Uint8Array.from(decoded);
  } catch (error) {
    if (error instanceof RetrievalError) throw error;
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new RetrievalError(
        "size_exceeded", "decompressed_size_exceeded", "Decompressed response exceeds its byte limit", false,
      );
    }
    throw new RetrievalError("invalid_content", "unsupported_content_encoding", "Response decompression failed", false);
  }
}

export function sniffMediaType(bytes: Uint8Array): string {
  const prefix = bytes.subarray(0, Math.min(bytes.byteLength, 512));
  const ascii = Buffer.from(prefix).toString("utf8").replace(/^\uFEFF/, "");
  const trimmed = ascii.trimStart().toLowerCase();
  if (ascii.startsWith("%PDF-")) return "application/pdf";
  if (ascii.trimStart().startsWith("ISO-10303-21;")) return "model/step";
  if (prefix.length >= 8 && Buffer.from(prefix.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "image/png";
  }
  if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return "image/jpeg";
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
  if (ascii.startsWith("glTF")) return "model/gltf-binary";
  if (prefix[0] === 0x50 && prefix[1] === 0x4b && [0x03, 0x05, 0x07].includes(prefix[2] ?? -1)) {
    return "application/zip";
  }
  if (trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) return "text/html";
  if (trimmed.startsWith("<?xml") || trimmed.startsWith("<svg")) return "application/xml";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "application/json";
  const controlBytes = [...prefix].filter((byte) => byte < 9 || byte > 13 && byte < 32).length;
  if (prefix.length > 0 && controlBytes / prefix.length <= 0.02) return "text/plain";
  return "application/octet-stream";
}

function assertMediaType(
  bytes: Uint8Array,
  headerValue: string | undefined,
  acceptedMediaTypes: readonly string[],
): string {
  if (acceptedMediaTypes.length === 0) {
    throw new RetrievalError("invalid_content", "media_type_mismatch", "No media type was approved", false);
  }
  const accepted = new Set(acceptedMediaTypes.map((item) => item.toLowerCase()));
  const sniffed = sniffMediaType(bytes);
  if (!accepted.has(sniffed)) {
    throw new RetrievalError("invalid_content", "media_type_mismatch", "Sniffed media type is not approved", false);
  }
  const declared = canonicalMediaType(headerValue);
  if (declared !== null && declared !== "application/octet-stream" && declared !== sniffed) {
    throw new RetrievalError("invalid_content", "media_type_mismatch", "Declared and sniffed media types differ", false);
  }
  return sniffed;
}

function streamBytes(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* (): AsyncGenerator<Uint8Array> { yield bytes; })();
}

function sourceFailure(error: RetrievalError): ResourceFailure {
  return {
    category: error.result,
    http_status: error.httpStatus,
    code: error.code,
    message: boundedDiagnostic(error.message),
    retryable: error.retryable,
  };
}

function operationFailureCategory(result: Exclude<ResourceAttemptResult, "ok">): FailureCategory {
  return result;
}

export class HttpResourceRetriever implements ResourceRetriever {
  private readonly sources: SourceRepository;
  private readonly provenance: ProvenanceRepository;
  private readonly artifacts: ArtifactMetadataRepository;
  private readonly policies = new Map<string, { hostnames: ReadonlySet<string>; ports: ReadonlySet<number> }>();
  private readonly concurrency: ConcurrencyGate;

  constructor(private readonly options: HttpResourceRetrieverOptions) {
    this.sources = new SourceRepository(options.connection);
    this.provenance = new ProvenanceRepository(options.connection);
    this.artifacts = new ArtifactMetadataRepository(options.connection);
    this.concurrency = new ConcurrencyGate(options.hardLimits.concurrent_operations);
    for (const policy of options.publisherPolicies) {
      if (policy.publisher.trim().length === 0 || this.policies.has(policy.publisher)) {
        throw new TypeError("Publisher retrieval policies require unique non-empty publishers");
      }
      const hostnames = new Set(policy.allowedHostnames.map((hostname) => hostname.trim().toLowerCase()));
      if (hostnames.size === 0 || [...hostnames].some((hostname) => hostname.length === 0 || isIP(hostname) !== 0)) {
        throw new TypeError("Publisher host allow-lists require explicit DNS hostnames");
      }
      const ports = new Set(policy.allowedPorts ?? [443]);
      if ([...ports].some((port) => !Number.isSafeInteger(port) || port < 1 || port > 65_535)) {
        throw new TypeError("Publisher port allow-lists contain an invalid port");
      }
      this.policies.set(policy.publisher, { hostnames, ports });
    }
  }

  async retrieve(request: RetrievalRequest, callerSignal: AbortSignal): Promise<RetrievalResult> {
    const started = this.options.clock.now();
    const startedAt = started.toISOString();
    let redirectCount = 0;
    let safeLocator = "https://invalid.invalid/";
    let resolvedLocator = safeLocator;
    let slot: AcquiredSlot | null = null;
    let timer: { cancel(): void } | null = null;
    const operationAbort = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => operationAbort.abort(callerSignal.reason);
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });

    try {
      this.validateRequest(request);
      const operationPolicy = request.publicOperation ?? request.authorization!;
      safeLocator = request.adapterLocator.locator;
      assertHardLimits(operationPolicy.limits, this.options.hardLimits);
      slot = await this.concurrency.acquire(
        request.publicOperation === undefined ? request.authorization!.authorizationId : `public:${request.source.publisher}`,
        operationPolicy.limits.concurrent_operations,
        callerSignal,
      );
      timer = this.options.clock.schedule(() => {
        timedOut = true;
        operationAbort.abort(new Error("retrieval_timeout"));
      }, operationPolicy.limits.operation_timeout_ms);
      if (callerSignal.aborted) operationAbort.abort(callerSignal.reason);

      const visitedLocators: string[] = [];
      let currentLocator = safeLocator;
      let finalBytes: Uint8Array | null = null;
      let finalMediaType: string | null = null;
      let finalHttpStatus: number | null = null;

      while (finalBytes === null) {
        if (visitedLocators.length >= operationPolicy.limits.network_attempts) {
          throw new RetrievalError(
            "blocked_security", "network_attempt_limit_exceeded", "Network attempt limit was exceeded", false,
          );
        }
        resolvedLocator = currentLocator;
        const currentUrl = this.assertPublisherLocator(request.source.publisher, currentLocator);
        visitedLocators.push(currentUrl.toString());
        const hopIndex = visitedLocators.length - 1;
        const fetchPublicHop = async () => {
          const addresses = await this.options.dnsResolver.resolve(currentUrl.hostname, operationAbort.signal);
          const address = this.validateResolvedAddresses(addresses);
          let transportResponse: HttpTransportResponse;
          try {
            transportResponse = await this.options.transport.request({
              locator: currentUrl.toString(),
              hostname: currentUrl.hostname,
              address,
              headers: request.requestHeaderProfile === null
                ? {
                    accept: request.acceptedMediaTypes.join(", "),
                    "accept-encoding": "gzip, deflate, br",
                    "user-agent": "BeyondTheCircuit-ResourceRetriever/1.0",
                  }
                : { ...request.requestHeaderProfile.headers },
              signal: operationAbort.signal,
            });
          } catch (error) {
            if (operationAbort.signal.aborted) {
              throw new RetrievalError(
                timedOut ? "timeout" : "interrupted",
                timedOut ? "operation_timeout" : "operation_interrupted",
                timedOut ? "Retrieval timed out" : "Retrieval was interrupted",
                true,
                null,
                { cause: error },
              );
            }
            if (error instanceof NodeNetworkError) throw retrievalErrorFromNodeNetwork(error);
            throw new RetrievalError("interrupted", "transport_failed", "HTTPS transport failed", true, null, { cause: error });
          }
          let rawBytes: Uint8Array;
          try {
            rawBytes = await collectResponseBody(
              transportResponse,
              operationPolicy.limits.response_bytes,
            );
          } catch (error) {
            if (operationAbort.signal.aborted) {
              throw new RetrievalError(
                timedOut ? "timeout" : "interrupted",
                timedOut ? "operation_timeout" : "operation_interrupted",
                timedOut ? "Retrieval timed out" : "Retrieval was interrupted",
                true,
                null,
                { cause: error },
              );
            }
            throw error;
          }
          return { status: transportResponse.status, headers: transportResponse.headers, rawBytes } satisfies BufferedResponse;
        };
        const response = request.publicOperation === undefined
          ? await this.options.budgetGuard.invoke({
              authorizationId: request.authorization!.authorizationId,
              operationId: `${request.operationId}:hop:${hopIndex}`,
              operationKind: request.operationKind,
              exactResource: currentUrl.toString(),
              adapterIdAndVersion: `${request.adapterLocator.adapterId}@${request.adapterLocator.adapterVersion}`,
              converterIdAndVersion: null,
              format: request.authorization!.format,
              requestHeaderProfile: request.authorization!.requestHeaderProfile,
              conservativeAmount: request.authorization!.conservativeAmount,
              currencyOrCredit: request.authorization!.currencyOrCredit,
              isolation: request.authorization!.isolation,
              limits: request.authorization!.limits,
              correlationId: request.correlationId,
              analysisVersionId: request.analysisVersionId,
            }, async () => ({ value: await fetchPublicHop(), providerUsage: null }))
          : await fetchPublicHop();

        if (REDIRECT_STATUSES.has(response.status)) {
          if (redirectCount >= operationPolicy.limits.redirects) {
            throw new RetrievalError(
              "blocked_security", "redirect_limit_exceeded", "Redirect limit was exceeded", false, response.status,
            );
          }
          const location = response.headers.location;
          if (location === undefined || location.trim().length === 0) {
            throw new RetrievalError(
              "invalid_content", "redirect_location_missing", "Redirect response omitted Location", false, response.status,
            );
          }
          let redirected: string;
          try {
            redirected = normalizeSafeHttpsLocator(new URL(location, currentUrl).toString());
          } catch (error) {
            throw new RetrievalError(
              "blocked_security", "hostname_not_allowed", "Redirect locator is not permitted", false, response.status, { cause: error },
            );
          }
          this.assertPublisherLocator(request.source.publisher, redirected);
          currentLocator = redirected;
          redirectCount += 1;
          continue;
        }

        if (response.status === 401 || response.status === 403) {
          throw new RetrievalError("access_denied", "http_status", "Publisher denied resource access", false, response.status);
        }
        if (response.status < 200 || response.status >= 300) {
          throw new RetrievalError("http_error", "http_status", "Publisher returned an HTTP error", response.status >= 500, response.status);
        }
        finalHttpStatus = response.status;
        finalBytes = decodeResponseBody(
          response.rawBytes,
          response.headers["content-encoding"],
          operationPolicy.limits.decompressed_bytes,
        );
        finalMediaType = assertMediaType(finalBytes, response.headers["content-type"], request.acceptedMediaTypes);
      }

      if (finalMediaType === null || finalHttpStatus === null) {
        throw new RetrievalError(
          "invalid_content", "media_type_mismatch", "Retrieved content has no validated media type or HTTP status", false,
        );
      }
      const checksum = createHash("sha256").update(finalBytes).digest("hex");
      if (request.expectedSha256 !== undefined && request.expectedSha256 !== checksum) {
        throw new RetrievalError("invalid_content", "checksum_mismatch", "Retrieved checksum does not match expectation", false);
      }
      let persistedAttempt: ResourceAttempt | null = null;
      const activated = await this.options.artifactLifecycle.storeAndActivate({
        schemaVersion: request.source.schema_version,
        artifactId: request.artifactId,
        mediaType: finalMediaType,
        createdAt: this.options.clock.now().toISOString(),
        bytes: streamBytes(finalBytes),
        expectation: {
          maxBytes: operationPolicy.limits.decompressed_bytes,
          expectedSha256: checksum,
        },
        prepareActivation: (artifact, transaction) => {
          const attempt: ResourceAttempt = {
            schema_version: request.source.schema_version,
            id: request.attemptId,
            source_id: request.source.id,
            operation_id: request.operationId,
            started_at: startedAt,
            duration_ms: elapsedMilliseconds(this.options.clock, started),
            result: "ok",
            request_header_profile: operationPolicy.requestHeaderProfile,
            failure: null,
            artifact_id: artifact.id,
          };
          persistedAttempt = this.sources.recordAttempt(attempt, transaction);
          this.provenance.save({
            schema_version: request.source.schema_version,
            id: request.provenanceId,
            analysis_version_id: request.analysisVersionId,
            kind: "retrieval",
            source_ids: [request.source.id],
            source_locators: visitedLocators,
            resource_attempt_ids: [request.attemptId],
            artifact_ids: [artifact.id],
            artifact_checksums: [artifact.sha256],
            transformations: [],
            adapters: [{ id: request.adapterLocator.adapterId, version: request.adapterLocator.adapterVersion }],
            created_at: this.options.clock.now().toISOString(),
          }, transaction);
          return {
            schema_version: request.source.schema_version,
            id: request.artifactLinkId,
            analysis_version_id: request.analysisVersionId,
            role: "source_resource",
            provenance_id: request.provenanceId,
          };
        },
      });
      if (persistedAttempt === null) {
        throw new RetrievalError(
          "interrupted", "artifact_persistence_failed", "Artifact activation omitted retrieval metadata", false,
        );
      }
      this.recordOperation(request, started, "succeeded", null, redirectCount, {
        artifact: activated.artifact,
        checksum,
        mediaType: finalMediaType,
      });
      const source = this.sources.getById(request.source.id) ?? request.source;
      return {
        ok: true,
        source,
        attempt: persistedAttempt,
        artifact: activated.artifact,
        safeLocator,
        resolvedLocator,
        mediaType: finalMediaType,
        httpStatus: finalHttpStatus,
        redirectCount,
      };
    } catch (error) {
      const failure = this.classifyFailure(error, timedOut, callerSignal.aborted);
      const attempt: ResourceAttempt = {
        schema_version: request.source.schema_version,
        id: request.attemptId,
        source_id: request.source.id,
        operation_id: request.operationId,
        started_at: startedAt,
        duration_ms: elapsedMilliseconds(this.options.clock, started),
        result: failure.result,
        request_header_profile: request.publicOperation?.requestHeaderProfile ?? request.authorization?.requestHeaderProfile ?? null,
        failure: sourceFailure(failure),
        artifact_id: null,
      };
      let persistedAttempt = attempt;
      try {
        persistedAttempt = this.sources.recordAttempt(attempt);
      } catch (persistenceError) {
        if (this.sources.listAttempts(request.source.id).some((item) => item.id === request.attemptId)) {
          const existing = this.sources.listAttempts(request.source.id).find((item) => item.id === request.attemptId);
          if (existing !== undefined) persistedAttempt = existing;
        } else {
          throw persistenceError;
        }
      }
      this.recordOperation(request, started, failure.result === "authorization_rejected" || failure.result === "blocked_security"
        ? "blocked" : "failed", failure, redirectCount);
      return {
        ok: false,
        source: this.sources.getById(request.source.id) ?? request.source,
        attempt: persistedAttempt,
        artifact: null,
        safeLocator,
        resolvedLocator,
        httpStatus: persistedAttempt.failure?.http_status ?? null,
        redirectCount,
      };
    } finally {
      timer?.cancel();
      slot?.release();
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  private validateRequest(request: RetrievalRequest): void {
    if ((request.publicOperation === undefined) === (request.authorization === undefined)) {
      throw new RetrievalError(
        "blocked_security", "invalid_request", "Exactly one retrieval admission mode is required", false,
      );
    }
    const operationPolicy = request.publicOperation ?? request.authorization!;
    if (!isAdapterProducedResourceLocator(request.adapterLocator)) {
      throw new RetrievalError("blocked_security", "adapter_locator_required", "Adapter-produced locator is required", false);
    }
    if (
      request.source.id !== request.adapterLocator.sourceId
      || request.source.publisher !== request.adapterLocator.publisher
      || normalizeSafeHttpsLocator(request.source.locator) !== request.adapterLocator.locator
      || request.analysisVersionId !== request.source.analysis_version_id
    ) {
      throw new RetrievalError("blocked_security", "source_locator_mismatch", "Retrieval source does not match adapter capability", false);
    }
    if (request.expectedSha256 !== undefined && !SHA256_PATTERN.test(request.expectedSha256)) {
      throw new RetrievalError("invalid_content", "invalid_request", "Expected checksum is invalid", false);
    }
    const acceptsHtml = request.acceptedMediaTypes.some((mediaType) => mediaType.toLowerCase().split(";", 1)[0]!.trim() === "text/html");
    if (acceptsHtml && request.requestHeaderProfile === null) {
      throw new RetrievalError(
        "blocked_security", "invalid_request", "Public HTML retrieval requires exactly one approved request header profile", false,
      );
    }
    if (request.requestHeaderProfile !== null) {
      let profile;
      try {
        profile = validatePublicHtmlRequestHeaderProfile(request.requestHeaderProfile);
      } catch (error) {
        throw new RetrievalError(
          "blocked_security", "invalid_request", "Request header profile is invalid", false, null, { cause: error },
        );
      }
      if (profile.publisher !== request.source.publisher
        || !sameRequestHeaderProfileReference(
          requestHeaderProfileReference(profile),
          operationPolicy.requestHeaderProfile,
        )) {
        throw new RetrievalError(
          "blocked_security", "invalid_request", "Request header profile does not match publisher or authorization", false,
        );
      }
    } else if (operationPolicy.requestHeaderProfile !== null) {
      throw new RetrievalError(
        "blocked_security", "invalid_request", "Configured header profile scope does not match retrieval", false,
      );
    }
    if ([request.operationId, request.correlationId, request.attemptId, request.artifactId,
      request.provenanceId, request.artifactLinkId].some((value) => value.trim().length === 0)) {
      throw new RetrievalError("invalid_content", "invalid_request", "Retrieval identifiers cannot be empty", false);
    }
  }

  private assertPublisherLocator(publisher: string, locator: string): URL {
    const policy = this.policies.get(publisher);
    if (policy === undefined) {
      throw new RetrievalError("blocked_security", "publisher_not_allowed", "Publisher is not allow-listed", false);
    }
    let normalized: string;
    try {
      normalized = normalizeSafeHttpsLocator(locator);
    } catch (error) {
      throw new RetrievalError("blocked_security", "hostname_not_allowed", "Resource locator is not permitted", false, null, { cause: error });
    }
    const url = new URL(normalized);
    const hostname = url.hostname.toLowerCase();
    if (!policy.hostnames.has(hostname) || isIP(hostname) !== 0) {
      throw new RetrievalError("blocked_security", "hostname_not_allowed", "Resource hostname is not allow-listed", false);
    }
    const port = url.port.length === 0 ? 443 : Number(url.port);
    if (!policy.ports.has(port)) {
      throw new RetrievalError("blocked_security", "port_not_allowed", "Resource port is not allow-listed", false);
    }
    return url;
  }

  private validateResolvedAddresses(addresses: readonly ResolvedNetworkAddress[]): ResolvedNetworkAddress {
    if (addresses.length === 0) {
      throw new RetrievalError("blocked_security", "dns_no_addresses", "DNS returned no addresses", true);
    }
    for (const address of addresses) {
      if (isIP(address.address) !== address.family || !isPublicNetworkAddress(address.address)) {
        throw new RetrievalError("blocked_security", "dns_address_blocked", "DNS returned a private or reserved address", false);
      }
    }
    return addresses[0]!;
  }

  private classifyFailure(error: unknown, timedOut: boolean, callerAborted: boolean): RetrievalError {
    if (error instanceof RetrievalError) return error;
    if (error instanceof NodeNetworkError) return retrievalErrorFromNodeNetwork(error);
    if (error instanceof BudgetGuardError) {
      return new RetrievalError(
        "authorization_rejected", "authorization_rejected", "Retrieval authorization was rejected", false, null, { cause: error },
      );
    }
    if (timedOut) return new RetrievalError("timeout", "operation_timeout", "Retrieval timed out", true);
    if (callerAborted) return new RetrievalError("interrupted", "operation_interrupted", "Retrieval was interrupted", true);
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "artifact_too_large") {
      return new RetrievalError("size_exceeded", "decompressed_size_exceeded", "Artifact exceeded its byte limit", false);
    }
    if (code === "artifact_checksum_mismatch" || code === "artifact_integrity_failed") {
      return new RetrievalError("invalid_content", "checksum_mismatch", "Artifact integrity verification failed", false);
    }
    if (code.startsWith("artifact_")) {
      return new RetrievalError("interrupted", "artifact_persistence_failed", "Artifact persistence did not complete", true);
    }
    return new RetrievalError("interrupted", "transport_failed", "Retrieval did not complete", true, null, { cause: error });
  }

  private recordOperation(
    request: RetrievalRequest,
    started: Date,
    result: "succeeded" | "failed" | "blocked",
    failure: RetrievalError | null,
    redirectCount: number,
    success?: { readonly artifact: { readonly id: string }; readonly checksum: string; readonly mediaType: string },
  ): void {
    const operationPolicy = request.publicOperation ?? request.authorization;
    const profileReference = operationPolicy?.requestHeaderProfile ?? null;
    this.options.recorder.record({
      id: this.options.nextId(),
      analysisVersionId: request.analysisVersionId,
      kind: request.operationKind,
      inputFingerprint: fingerprint({
        sourceId: request.source.id,
        locator: request.adapterLocator.locator,
        adapter: `${request.adapterLocator.adapterId}@${request.adapterLocator.adapterVersion}`,
        acceptedMediaTypes: request.acceptedMediaTypes,
        requestHeaderProfile: profileReference,
        limits: operationPolicy?.limits ?? this.options.hardLimits,
      }),
      correlationId: request.correlationId,
      startedAt: started.toISOString(),
      durationMs: elapsedMilliseconds(this.options.clock, started),
      result,
      failure: failure === null ? null : {
        category: operationFailureCategory(failure.result),
        code: failure.code,
        message: failure.message,
        retryable: failure.retryable,
        context: {
          source_id: request.source.id,
          http_status: failure.httpStatus,
          redirects: redirectCount,
        },
      },
      checksums: success === undefined ? {} : { artifact: success.checksum },
      metadata: {
        source_id: request.source.id,
        artifact_id: success?.artifact.id ?? null,
        media_type: success?.mediaType ?? null,
        redirect_count: redirectCount,
        adapter_id: request.adapterLocator.adapterId,
        adapter_version: request.adapterLocator.adapterVersion,
        request_header_profile_id: profileReference?.id ?? null,
        request_header_profile_version: profileReference?.version ?? null,
        request_header_profile_sha256: profileReference?.sha256 ?? null,
      },
    });
  }
}

export class SystemRetrievalClock implements RetrievalClock {
  now(): Date { return new Date(); }
  schedule(callback: () => void, delayMs: number): { cancel(): void } {
    const handle = setTimeout(callback, delayMs);
    return { cancel: () => clearTimeout(handle) };
  }
}

export class NodeDnsResolver implements DnsResolver {
  async resolve(hostname: string, signal: AbortSignal): Promise<readonly ResolvedNetworkAddress[]> {
    if (signal.aborted) throw signal.reason;
    try {
      const result = await lookup(hostname, { all: true, verbatim: true });
      if (signal.aborted) throw signal.reason;
      return result.map((item) => ({ address: item.address, family: item.family as 4 | 6 }));
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw classifyNodeNetworkError(error, "lookup");
    }
  }
}

export class NodeHttpsTransport implements HttpTransport {
  request(input: HttpTransportRequest): Promise<HttpTransportResponse> {
    return new Promise<HttpTransportResponse>((resolve, reject) => {
      let locator: URL;
      try {
        locator = new URL(input.locator);
      } catch (error) {
        reject(classifyNodeNetworkError(error, "protocol"));
        return;
      }
      if (locator.protocol !== "https:" || locator.hostname !== input.hostname) {
        reject(classifyNodeNetworkError(new TypeError("Transport locator and verified hostname do not match"), "protocol"));
        return;
      }
      if (isIP(input.address.address) !== input.address.family) {
        reject(classifyNodeNetworkError(Object.assign(
          new TypeError("Pinned address family does not match its address"),
          { code: "ERR_INVALID_IP_ADDRESS" },
        ), "family"));
        return;
      }

      const request = httpsRequest({
        protocol: "https:",
        hostname: input.address.address,
        family: input.address.family,
        port: locator.port === "" ? 443 : Number(locator.port),
        path: `${locator.pathname}${locator.search}`,
        method: "GET",
        headers: { ...input.headers, host: locator.host },
        signal: input.signal,
        servername: input.hostname,
        rejectUnauthorized: true,
        autoSelectFamily: false,
      }, (response) => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value === undefined) continue;
          headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
        }
        const body = (async function* (): AsyncGenerator<Uint8Array> {
          try {
            for await (const chunk of response) yield Uint8Array.from(chunk as Uint8Array);
          } catch (error) {
            throw classifyNodeNetworkError(error);
          }
        })();
        resolve({ status: response.statusCode ?? 0, headers, body });
      });
      request.once("error", (error) => reject(classifyNodeNetworkError(error)));
      request.end();
    });
  }
}
