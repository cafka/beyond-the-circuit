import { randomUUID } from "node:crypto";
import {
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  CatalogHttpErrorSchema,
  RequestValidationResponseSchema,
  ValidationProjectionSchema,
  ValidationRequestSchema,
  type ValidationProjection,
  type ValidationRecord,
  type ValidationRequest,
  type ValidationRequestAttachment,
} from "@btc/shared";
import type { FastifyInstance, FastifyReply } from "fastify";

export interface DeterministicValidationCoordinator {
  request(
    request: ValidationRequest,
    context: { readonly requestId: string; readonly correlationId: string },
  ): Promise<
    | { readonly status: "accepted"; readonly validationId: string }
    | { readonly status: "cached"; readonly record: ValidationRecord }
    | { readonly status: "in_progress"; readonly validationId: string }
  >;
}

/** The concrete ValidationRepository satisfies this read-only route dependency. */
export interface ValidationStatusRepository {
  getById(id: string): ValidationRecord | null;
  getRequest(id: string): ValidationRequestAttachment | null;
}

export interface ValidationRouteDependencies {
  readonly coordinator: DeterministicValidationCoordinator;
  readonly repository: ValidationStatusRepository;
  /** Exact local checks exposed to browser callers. Real checks are never listed here. */
  readonly deterministicCheckIds: ReadonlySet<string>;
  readonly nextCorrelationId?: () => string;
  readonly nextRequestId?: () => string;
}

function projection(record: ValidationRecord): ValidationProjection | null {
  if (record.checks.some((check) => check.category !== "deterministic")) return null;
  return ValidationProjectionSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: record.id,
    categories: ["deterministic"],
    checks: record.checks.map(({ check_id, category, result }) => ({ check_id, category, result })),
    pass_count: record.pass_count,
    failure_count: record.failure_count,
    cache_status: record.cache_status,
    result: record.result,
    duration_ms: record.duration_ms,
  });
}

function sendError(
  reply: FastifyReply,
  status: 400 | 404 | 500,
  correlationId: string,
  code: "invalid_contract" | "validation_not_found" | "internal_error",
  message: string,
) {
  return reply.code(status).send(CatalogHttpErrorSchema.parse({
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    error: { code, message, retryable: status === 500 },
    correlation_id: correlationId,
  }));
}

function isAllowedBrowserRequest(
  request: ValidationRequest,
  allowedChecks: ReadonlySet<string>,
): boolean {
  return request.trigger === "api"
    && request.forced_authorization_id === null
    && request.required_check_ids.every((checkId) => allowedChecks.has(checkId));
}

export async function registerValidationRoutes(
  app: FastifyInstance,
  dependencies: ValidationRouteDependencies,
): Promise<void> {
  const nextCorrelationId = dependencies.nextCorrelationId ?? randomUUID;
  const nextRequestId = dependencies.nextRequestId ?? randomUUID;

  app.post("/api/catalog/validations", async (request, reply) => {
    const correlationId = nextCorrelationId();
    reply.header("x-correlation-id", correlationId);
    const parsed = ValidationRequestSchema.safeParse(request.body);
    if (!parsed.success || !isAllowedBrowserRequest(parsed.data, dependencies.deterministicCheckIds)) {
      return sendError(
        reply,
        400,
        correlationId,
        "invalid_contract",
        "Only allow-listed deterministic validation checks may be requested",
      );
    }

    try {
      const result = await dependencies.coordinator.request(parsed.data, {
        requestId: nextRequestId(),
        correlationId,
      });
      if (result.status === "cached") {
        const validation = projection(result.record);
        if (validation === null) {
          return sendError(reply, 404, correlationId, "validation_not_found", "Validation was not found");
        }
        return reply.code(200).send(RequestValidationResponseSchema.parse({
          schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
          status: "cached",
          validation,
          correlation_id: correlationId,
        }));
      }
      return reply.code(202).send(RequestValidationResponseSchema.parse({
        schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
        status: result.status,
        validation_id: result.validationId,
        correlation_id: correlationId,
      }));
    } catch {
      return sendError(reply, 500, correlationId, "internal_error", "Validation request failed");
    }
  });

  app.get<{ Params: { id: string } }>("/api/catalog/validations/:id", async (request, reply) => {
    const correlationId = nextCorrelationId();
    reply.header("x-correlation-id", correlationId);
    const directRecord = dependencies.repository.getById(request.params.id);
    const attachment = directRecord === null ? dependencies.repository.getRequest(request.params.id) : null;

    if (directRecord === null && attachment === null) {
      return sendError(reply, 404, correlationId, "validation_not_found", "Validation was not found");
    }
    if (directRecord === null && attachment?.validation_record_id === null) {
      return reply.code(202).send(RequestValidationResponseSchema.parse({
        schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
        status: "in_progress",
        validation_id: attachment.id,
        correlation_id: correlationId,
      }));
    }

    const record = directRecord ?? dependencies.repository.getById(attachment!.validation_record_id!);
    const validation = record === null ? null : projection(record);
    if (validation === null) {
      return sendError(reply, 404, correlationId, "validation_not_found", "Validation was not found");
    }
    return reply.code(200).send(validation);
  });
}
