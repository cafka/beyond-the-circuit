import { createHash, randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  AnalysisAcceptedResponseSchema,
  AnalysisStatusProjectionSchema,
  CATALOG_HTTP_ERROR_CODES,
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  CATALOG_SCHEMA_VERSION,
  CatalogHttpErrorSchema,
  CreateAnalysisRequestSchema,
  ReanalysisRequestSchema,
  SUPPORTED_IDENTIFICATION_SCHEMA_VERSIONS,
  type AdapterReference,
  type CatalogHttpError,
} from "@btc/shared";
import {
  AnalysisIngestionError,
  type AnalysisIngestor,
  type ReanalysisService,
} from "../application";
import {
  AnalysisRepository,
  IdempotencyRepository,
  JobRepository,
  OperationalRepositoryError,
  OperationRepository,
} from "../infrastructure/sqlite";
import type { SqliteConnectionPort } from "../ports";

const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;
const CORRELATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

type CatalogHttpErrorCode = (typeof CATALOG_HTTP_ERROR_CODES)[number];

interface RouteResponse {
  readonly status: number;
  readonly body: unknown;
  readonly replayed?: boolean;
}

export interface CatalogAnalysisRoutesOptions {
  readonly connection: SqliteConnectionPort;
  readonly analysisIngestor: Pick<AnalysisIngestor, "ingest">;
  readonly reanalysisService: Pick<ReanalysisService, "create">;
  readonly reanalysisRulesVersion: string;
  readonly reanalysisAdapters: readonly AdapterReference[];
  readonly now?: () => string;
  readonly nextCorrelationId?: () => string;
  readonly idempotencyTtlMs?: number;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Request JSON numbers must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new TypeError("Request must contain JSON values only");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorBody(
  code: CatalogHttpErrorCode,
  correlationId: string,
  message: string,
  retryable = false,
): CatalogHttpError {
  return CatalogHttpErrorSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    error: { code, message, retryable },
    correlation_id: correlationId,
  });
}

function identificationVersion(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const result = (body as { identification_result?: unknown }).identification_result;
  if (typeof result !== "object" || result === null) return null;
  const version = (result as { schema_version?: unknown }).schema_version;
  return typeof version === "string" ? version : null;
}

function requestId(req: FastifyRequest, next: () => string): string {
  const supplied = req.headers["x-correlation-id"];
  return typeof supplied === "string" && CORRELATION_ID.test(supplied) ? supplied : next();
}

function idempotencyKey(req: FastifyRequest): string | null {
  const value = req.headers["idempotency-key"];
  return typeof value === "string" && value.trim().length > 0 && value.length <= 200 ? value : null;
}

function pathId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 200 ? value : null;
}

export const catalogAnalysisRoutes: FastifyPluginAsync<CatalogAnalysisRoutesOptions> = async (app, options) => {
  const analyses = new AnalysisRepository(options.connection);
  const jobs = new JobRepository(options.connection);
  const operations = new OperationRepository(options.connection);
  const idempotency = new IdempotencyRepository(options.connection);
  const now = options.now ?? (() => new Date().toISOString());
  const nextCorrelationId = options.nextCorrelationId ?? randomUUID;
  const ttlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  const correlations = new WeakMap<FastifyRequest, string>();

  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError("idempotencyTtlMs must be a positive integer");
  if (options.reanalysisRulesVersion.trim().length === 0) throw new TypeError("reanalysisRulesVersion cannot be empty");

  if (!app.hasContentTypeParser("application/json")) {
    app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
      try {
        done(null, JSON.parse(body));
      } catch (error) {
        done(error as Error);
      }
    });
  }

  app.addHook("onRequest", async (request, reply) => {
    const correlationId = requestId(request, nextCorrelationId);
    correlations.set(request, correlationId);
    reply.header("x-correlation-id", correlationId);
  });

  app.setErrorHandler((error, request, reply) => {
    const correlationId = correlations.get(request) ?? nextCorrelationId();
    const status = error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500 ? 400 : 500;
    return reply.code(status).send(errorBody(
      status === 400 ? "invalid_contract" : "internal_error",
      correlationId,
      status === 400 ? "Request does not match the catalog contract" : "Catalog operation failed",
      status === 500,
    ));
  });

  function correlationId(request: FastifyRequest): string {
    return correlations.get(request) ?? nextCorrelationId();
  }

  async function send(reply: FastifyReply, response: RouteResponse) {
    if (response.replayed) reply.header("idempotent-replayed", "true");
    return reply.code(response.status).send(response.body);
  }

  async function executeIdempotent(
    request: FastifyRequest,
    scope: string,
    requestBody: unknown,
    run: () => Promise<RouteResponse> | RouteResponse,
  ): Promise<RouteResponse> {
    const correlation = correlationId(request);
    const key = idempotencyKey(request);
    if (key === null) {
      return {
        status: 400,
        body: errorBody("invalid_contract", correlation, "Idempotency-Key is required"),
      };
    }

    const createdAt = now();
    const expiresAt = new Date(Date.parse(createdAt) + ttlMs).toISOString();
    const keyHash = sha256(key);
    const requestHash = sha256(canonicalJson(requestBody));
    try {
      const claim = idempotency.claim({
        schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
        scope,
        key_hash: keyHash,
        request_hash: requestHash,
        state: "in_progress",
        response_status: null,
        response_body: null,
        created_at: createdAt,
        expires_at: expiresAt,
      }, createdAt);
      if (claim.status === "replay") {
        return {
          status: claim.record.response_status!,
          body: claim.record.response_body,
          replayed: true,
        };
      }
      if (claim.status === "in_progress") {
        return {
          status: 202,
          body: errorBody("operation_in_progress", correlation, "An identical request is already in progress", true),
        };
      }

      const response = await run();
      idempotency.complete({
        ...claim.record,
        state: "completed",
        response_status: response.status,
        response_body: response.body as never,
      });
      return response;
    } catch (error) {
      if (error instanceof OperationalRepositoryError && error.code === "idempotency_conflict") {
        return {
          status: 409,
          body: errorBody("idempotency_conflict", correlation, "Idempotency-Key was reused with a different request"),
        };
      }
      throw error;
    }
  }

  app.post("/api/catalog/analyses", async (request, reply) => {
    const correlation = correlationId(request);
    const version = identificationVersion(request.body);
    if (version !== null && !(SUPPORTED_IDENTIFICATION_SCHEMA_VERSIONS as readonly string[]).includes(version)) {
      return send(reply, {
        status: 422,
        body: errorBody("unsupported_identification_version", correlation, "IdentificationResult schema version is unsupported"),
      });
    }
    const parsed = CreateAnalysisRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return send(reply, {
        status: 400,
        body: errorBody("invalid_contract", correlation, "Request does not match CreateAnalysisRequest"),
      });
    }

    return send(reply, await executeIdempotent(request, "catalog-analysis-create", parsed.data, () => {
      try {
        const result = options.analysisIngestor.ingest(parsed.data.identification_result);
        return {
          status: 202,
          body: AnalysisAcceptedResponseSchema.parse({
            schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
            analysis_id: result.analysis.analysis.id,
            state: result.job.state,
            correlation_id: correlation,
          }),
        };
      } catch (error) {
        if (error instanceof AnalysisIngestionError) {
          const unsupported = error.code === "unsupported_identification_version";
          return {
            status: unsupported ? 422 : 400,
            body: errorBody(
              unsupported ? "unsupported_identification_version" : "invalid_contract",
              correlation,
              unsupported ? "IdentificationResult schema version is unsupported" : "IdentificationResult is invalid",
            ),
          };
        }
        throw error;
      }
    }));
  });

  app.get<{ Params: { id: string } }>("/api/catalog/analyses/:id", async (request, reply) => {
    const correlation = correlationId(request);
    const analysisId = pathId(request.params.id);
    const analysis = analysisId === null ? null : analyses.getById(analysisId);
    const job = analysisId === null ? null : jobs.getByAnalysisVersionId(analysisId);
    if (analysis === null || job === null) {
      return send(reply, {
        status: 404,
        body: errorBody("analysis_not_found", correlation, "Analysis was not found"),
      });
    }

    const records = operations.listByAnalysisVersionId(analysisId!);
    const failure = [...records].reverse().find((record) => record.failure !== null)?.failure ?? null;
    const warningCodes = [...new Set(records.flatMap((record) => record.warnings.map((warning) => warning.code)))];
    return send(reply, {
      status: 200,
      body: AnalysisStatusProjectionSchema.parse({
        schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
        analysis_id: analysisId,
        state: job.state,
        current_step: job.current_step,
        transitions: jobs.listTransitions(job.id).map((transition) => ({
          from_state: transition.from_state,
          to_state: transition.to_state,
          reason_code: transition.reason_code,
          occurred_at: transition.occurred_at,
        })),
        warning_codes: warningCodes,
        failure: failure === null ? null : {
          category: failure.category,
          code: failure.code,
          retryable: failure.retryable,
        },
        catalog_entry_id: job.catalog_entry_id ?? analysis.analysis.catalog_entry_id,
        analysis_version_id: analysis.analysis.id,
        correlation_id: correlation,
      }),
    });
  });

  app.post<{ Params: { id: string } }>("/api/catalog/analyses/:id/reanalysis", async (request, reply) => {
    const correlation = correlationId(request);
    const analysisId = pathId(request.params.id);
    const parsed = ReanalysisRequestSchema.safeParse(request.body);
    if (analysisId === null || !parsed.success || parsed.data.requested_from_analysis_version_id !== analysisId) {
      return send(reply, {
        status: 400,
        body: errorBody("invalid_contract", correlation, "Request does not match ReanalysisRequest or route analysis"),
      });
    }

    return send(reply, await executeIdempotent(request, `catalog-analysis-reanalysis:${analysisId}`, parsed.data, async () => {
      if (analyses.getById(analysisId) === null) {
        return {
          status: 404,
          body: errorBody("analysis_not_found", correlation, "Analysis was not found"),
        };
      }
      try {
        const result = await options.reanalysisService.create({
          schemaVersion: CATALOG_SCHEMA_VERSION,
          predecessorAnalysisVersionId: analysisId,
          reason: parsed.data.reason,
          rulesVersion: options.reanalysisRulesVersion,
          adapters: options.reanalysisAdapters,
        });
        return {
          status: 202,
          body: AnalysisAcceptedResponseSchema.parse({
            schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
            analysis_id: result.analysis.id,
            state: result.job.state,
            correlation_id: correlation,
          }),
        };
      } catch (error) {
        if (error instanceof TypeError) {
          return {
            status: 400,
            body: errorBody("invalid_contract", correlation, "Analysis is not eligible for reanalysis"),
          };
        }
        throw error;
      }
    }));
  });
};
