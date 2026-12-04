import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  CATALOG_SCHEMA_VERSION,
  CatalogApiErrorResponseSchema,
  CatalogEntryParamsSchema,
  CatalogEntryResponseSchema,
  CatalogEvidenceResponseSchema,
  CatalogVersionQuerySchema,
  CatalogViewerQuerySchema,
  CatalogViewerResponseSchema,
  ViewerProjectionSchema,
  type BoardFace,
  type CatalogApiErrorResponse,
  type CatalogEvidenceResponse,
  type CatalogImmutableVersion,
  type CatalogReadErrorCode,
  type CatalogViewerResponse,
  type EducationalCardLocale,
  type ViewerProjection,
} from "@btc/shared";
import {
  ViewerProjectionError,
  ViewerProjectionService,
  type BuildViewerProjectionRequest,
} from "../application";
import {
  CatalogRepository,
  EvidenceRepository,
  ProvenanceRepository,
  SourceRepository,
  type PersistedAnalysisVersion,
} from "../infrastructure/sqlite";
import type { SqliteConnectionPort } from "../ports";

const IMMUTABLE_STATUSES = new Set(["published", "superseded"]);
const OPAQUE_ID = /^[A-Za-z0-9._~-]+$/;
const LOCAL_PATH = /(?:[A-Za-z]:\\|\\\\|file:\/\/|\/(?:Users|home|var|tmp|private)\/)/i;
const RAW_AUTHORIZATION = /(?:\bauthorization\s*[:=]|\bproxy-authorization\s*[:=]|\bbearer\s+[A-Za-z0-9._~+\/-]+=*)/i;
const SECRET_ASSIGNMENT = /(?:api[-_]?key|access[-_]?token|refresh[-_]?token|\btoken|client[-_]?secret|\bsecret|password|signature|\bsig)\s*[:=]\s*[^\s&,]+/i;
const SENSITIVE_QUERY_NAME = /^(?:api[-_]?key|key|token|access[-_]?token|auth|authorization|signature|sig|secret|password)$/i;

export interface ViewerProjectionInputRequest {
  readonly catalogEntryId: string;
  readonly analysisVersionId: string;
  readonly locale: EducationalCardLocale;
}

export type ViewerProjectionInput = Omit<
  BuildViewerProjectionRequest,
  "catalogEntryId" | "analysisVersionId" | "locale"
>;

export interface CatalogReadRouteOptions {
  readonly connection?: SqliteConnectionPort;
  readonly catalogRepository?: Pick<CatalogRepository, "getEntry" | "getVersion" | "listVersions">;
  readonly evidenceRepository?: Pick<EvidenceRepository, "listClaims" | "listContradictions">;
  readonly sourceRepository?: Pick<SourceRepository, "listByAnalysis">;
  readonly provenanceRepository?: Pick<ProvenanceRepository, "listByAnalysis">;
  readonly viewerProjectionService?: Pick<ViewerProjectionService, "build">;
  /** Loads immutable publication inputs; it must not perform network or paid operations. */
  readonly loadViewerProjectionInput: (
    request: ViewerProjectionInputRequest,
  ) => ViewerProjectionInput | null | Promise<ViewerProjectionInput | null>;
  /** Loads a prevalidated immutable projection persisted by a real grouped publication. */
  readonly loadPublishedViewerProjection?: (
    request: ViewerProjectionInputRequest,
  ) => ViewerProjection | null | Promise<ViewerProjection | null>;
}

class CatalogReadRouteError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409,
    readonly code: CatalogReadErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CatalogReadRouteError";
  }
}

function connectionRequired(options: CatalogReadRouteOptions): SqliteConnectionPort {
  if (options.connection === undefined) {
    throw new Error("Catalog read routes require a SQLite connection when repositories are not injected");
  }
  return options.connection;
}

function correlationId(request: FastifyRequest): string {
  const supplied = request.headers["x-correlation-id"];
  return typeof supplied === "string" && OPAQUE_ID.test(supplied) ? supplied : request.id;
}

function errorResponse(
  code: CatalogReadErrorCode,
  message: string,
  requestCorrelationId: string,
): CatalogApiErrorResponse {
  return CatalogApiErrorResponseSchema.parse({
    error: { code, message, correlation_id: requestCorrelationId },
  });
}

function sendError(
  reply: FastifyReply,
  statusCode: 400 | 404 | 409 | 500,
  code: CatalogReadErrorCode,
  message: string,
  requestCorrelationId: string,
): FastifyReply {
  return reply
    .code(statusCode)
    .header("x-correlation-id", requestCorrelationId)
    .send(errorResponse(code, message, requestCorrelationId));
}

function immutableVersion(version: PersistedAnalysisVersion): CatalogImmutableVersion {
  if (!IMMUTABLE_STATUSES.has(version.status) || version.catalogEntryId === null || version.publishedAt === null) {
    throw new CatalogReadRouteError(
      409,
      "analysis_version_not_immutable",
      "The selected analysis version is not an immutable published version",
    );
  }
  return {
    id: version.id,
    catalog_entry_id: version.catalogEntryId,
    predecessor_id: version.predecessorId,
    schema_version: version.schemaVersion,
    rules_version: version.rulesVersion,
    status: version.status as "published" | "superseded",
    created_at: version.createdAt,
    published_at: version.publishedAt,
    supersede_reason: version.supersedeReason,
  };
}

function selectedVersion(
  catalogs: Pick<CatalogRepository, "getEntry" | "getVersion">,
  catalogEntryId: string,
  requestedVersionId: string | undefined,
): { entry: NonNullable<ReturnType<CatalogRepository["getEntry"]>>; version: PersistedAnalysisVersion } {
  const entry = catalogs.getEntry(catalogEntryId);
  if (entry === null) {
    throw new CatalogReadRouteError(404, "catalog_not_found", "Catalog entry was not found");
  }
  const versionId = requestedVersionId ?? entry.active_analysis_version_id;
  if (versionId === null) {
    throw new CatalogReadRouteError(409, "catalog_version_unavailable", "Catalog entry has no active published version");
  }
  const version = catalogs.getVersion(versionId);
  if (version === null || version.catalogEntryId !== entry.id) {
    throw new CatalogReadRouteError(404, "analysis_version_not_found", "Analysis version was not found for this catalog entry");
  }
  immutableVersion(version);
  return { entry, version };
}

function publicWebUrl(locator: string): string | null {
  try {
    const parsed = new URL(locator);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:")
        || parsed.username !== "" || parsed.password !== "") return null;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
        || host === "0.0.0.0" || host === "::1" || host.startsWith("127.")
        || host.startsWith("10.") || host.startsWith("192.168.")) return null;
    const octets = host.split(".").map(Number);
    if (octets.length === 4 && octets.every(Number.isInteger)
        && octets[0] === 172 && octets[1] !== undefined && octets[1] >= 16 && octets[1] <= 31) return null;
    for (const name of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_NAME.test(name)) return null;
    }
    if (RAW_AUTHORIZATION.test(locator) || SECRET_ASSIGNMENT.test(locator)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function unsafePresentationText(value: string): boolean {
  return LOCAL_PATH.test(value) || RAW_AUTHORIZATION.test(value) || SECRET_ASSIGNMENT.test(value);
}

function redactJson(value: unknown): unknown {
  if (typeof value === "string") return unsafePresentationText(value) ? "[redacted]" : value;
  if (Array.isArray(value)) return value.map(redactJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactJson(item)]));
  }
  return value;
}

function assertSafeViewerProjection(projection: ViewerProjection): void {
  for (const card of projection.cards) {
    for (const link of card.source_links) {
      if (publicWebUrl(link.locator) === null) {
        throw new CatalogReadRouteError(
          409,
          "unsafe_presentation_data",
          "Viewer projection contains a source locator that is not safe for presentation",
        );
      }
    }
  }
  if (unsafePresentationText(JSON.stringify(projection))) {
    throw new CatalogReadRouteError(
      409,
      "unsafe_presentation_data",
      "Viewer projection contains private or authorization data",
    );
  }
}

function projectFace(projectionInput: ViewerProjection, face: BoardFace): ViewerProjection {
  const projection = ViewerProjectionSchema.parse(projectionInput);
  assertSafeViewerProjection(projection);
  const faceAvailable = projection.available_faces.includes(face);
  const mappings = projection.mappings.filter((mapping) => mapping.face === face);
  const mappingByComponent = new Map(mappings.map((mapping) => [mapping.component_id, mapping]));
  const unavailable = { available: false, mapping_id: null, geometry_part_id: null } as const;
  return ViewerProjectionSchema.parse({
    ...projection,
    glb_artifact: faceAvailable ? projection.glb_artifact : null,
    available_faces: faceAvailable ? [face] : [],
    face_roots: faceAvailable ? { [face]: projection.face_roots[face] } : {},
    accessory_roots: [],
    mappings,
    components: projection.components.map((component) => {
      const mapping = mappingByComponent.get(component.component_id);
      const selectedState = mapping === undefined
        ? unavailable
        : { available: true, mapping_id: mapping.id, geometry_part_id: mapping.geometry_part_id } as const;
      return {
        ...component,
        faces: face === "front"
          ? { front: selectedState, rear: unavailable }
          : { front: unavailable, rear: selectedState },
        evidence_ids: mapping?.evidence_ids ?? [],
      };
    }),
  });
}

async function routeResult(
  request: FastifyRequest,
  reply: FastifyReply,
  action: (requestCorrelationId: string) => unknown | Promise<unknown>,
): Promise<FastifyReply> {
  const requestCorrelationId = correlationId(request);
  try {
    const response = await action(requestCorrelationId);
    return reply.code(200).header("x-correlation-id", requestCorrelationId).send(response);
  } catch (error) {
    if (error instanceof CatalogReadRouteError) {
      return sendError(reply, error.statusCode, error.code, error.message, requestCorrelationId);
    }
    if (error instanceof ViewerProjectionError) {
      const notFound = error.code === "catalog_not_found" || error.code === "analysis_not_found";
      return sendError(
        reply,
        notFound ? 404 : 409,
        notFound ? (error.code === "catalog_not_found" ? "catalog_not_found" : "analysis_version_not_found") : "projection_conflict",
        notFound ? "Catalog projection input was not found" : "Viewer projection is inconsistent with its immutable catalog version",
        requestCorrelationId,
      );
    }
    return sendError(reply, 500, "internal_error", "Catalog response could not be produced", requestCorrelationId);
  }
}

export async function registerCatalogReadRoutes(
  app: FastifyInstance,
  options: CatalogReadRouteOptions,
): Promise<void> {
  const connection = options.connection;
  const catalogs = options.catalogRepository
    ?? new CatalogRepository(connection ?? connectionRequired(options));
  const evidence = options.evidenceRepository
    ?? new EvidenceRepository(connection ?? connectionRequired(options));
  const sources = options.sourceRepository
    ?? new SourceRepository(connection ?? connectionRequired(options));
  const provenance = options.provenanceRepository
    ?? new ProvenanceRepository(connection ?? connectionRequired(options));
  const viewer = options.viewerProjectionService
    ?? new ViewerProjectionService(connection ?? connectionRequired(options));

  app.get("/api/catalog/entries/:id", async (request, reply) => {
    const params = CatalogEntryParamsSchema.safeParse(request.params);
    const query = CatalogVersionQuerySchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, "invalid_contract", "Invalid catalog entry request", correlationId(request));
    }
    return routeResult(request, reply, () => {
      const selected = selectedVersion(catalogs, params.data.id, query.data.version);
      const versions = catalogs.listVersions(selected.entry.id)
        .filter((version) => IMMUTABLE_STATUSES.has(version.status) && version.publishedAt !== null)
        .map(immutableVersion);
      return CatalogEntryResponseSchema.parse({
        schema_version: selected.entry.schema_version,
        catalog_entry: selected.entry,
        analysis_version: immutableVersion(selected.version),
        selection: query.data.version === undefined ? "active" : "requested",
        immutable_versions: versions,
      });
    });
  });

  app.get("/api/catalog/entries/:id/viewer", async (request, reply) => {
    const params = CatalogEntryParamsSchema.safeParse(request.params);
    const query = CatalogViewerQuerySchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, "invalid_contract", "Invalid viewer request", correlationId(request));
    }
    return routeResult(request, reply, async () => {
      const selected = selectedVersion(catalogs, params.data.id, query.data.version);
      const projectionRequest = {
        catalogEntryId: selected.entry.id,
        analysisVersionId: selected.version.id,
        locale: query.data.lang,
      };
      const published = await options.loadPublishedViewerProjection?.(projectionRequest) ?? null;
      let completeProjection: ViewerProjection;
      if (published !== null) {
        completeProjection = ViewerProjectionSchema.parse(published);
        assertSafeViewerProjection(completeProjection);
      } else {
        const input = await options.loadViewerProjectionInput(projectionRequest);
        if (input === null) {
          throw new CatalogReadRouteError(409, "viewer_projection_unavailable", "Viewer projection is not available for this version and locale");
        }
        completeProjection = viewer.build({
          ...input,
          catalogEntryId: selected.entry.id,
          analysisVersionId: selected.version.id,
          locale: query.data.lang,
        });
      }
      const response: CatalogViewerResponse = {
        schema_version: selected.entry.schema_version,
        catalog_entry_id: selected.entry.id,
        analysis_version_id: selected.version.id,
        selected_face: query.data.face,
        locale: query.data.lang,
        viewer: projectFace(completeProjection, query.data.face),
      };
      return CatalogViewerResponseSchema.parse(response);
    });
  });

  app.get("/api/catalog/entries/:id/evidence", async (request, reply) => {
    const params = CatalogEntryParamsSchema.safeParse(request.params);
    const query = CatalogVersionQuerySchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, "invalid_contract", "Invalid evidence request", correlationId(request));
    }
    return routeResult(request, reply, () => {
      const selected = selectedVersion(catalogs, params.data.id, query.data.version);
      const claims = evidence.listClaims(selected.version.id);
      const attributes = claims.map((claim) => ({
        ...claim.attribute,
        value: redactJson(claim.attribute.value),
      }));
      const evidenceRecords = claims.flatMap((claim) => claim.evidenceRecords).map((record) => ({
        ...record,
        artifact_id: record.artifact_id !== null && OPAQUE_ID.test(record.artifact_id) ? record.artifact_id : null,
        source_pointer: record.source_pointer === null || unsafePresentationText(record.source_pointer)
          ? null
          : record.source_pointer,
        observed_value: redactJson(record.observed_value),
      }));
      const evidenceClasses = Object.fromEntries([
        "model_asserted",
        "officially_verified",
        "nonofficially_supported",
        "inferred",
        "unknown",
        "contradicted",
      ].map((state) => [state, attributes.filter((attribute) => attribute.state === state).map((attribute) => attribute.id)]));
      const response: CatalogEvidenceResponse = {
        schema_version: selected.entry.schema_version,
        catalog_entry_id: selected.entry.id,
        analysis_version_id: selected.version.id,
        applicability: selected.entry.applicability,
        attributes: attributes as CatalogEvidenceResponse["attributes"],
        evidence_records: evidenceRecords as CatalogEvidenceResponse["evidence_records"],
        evidence_classes: evidenceClasses as CatalogEvidenceResponse["evidence_classes"],
        contradictions: evidence.listContradictions(selected.version.id),
        sources: sources.listByAnalysis(selected.version.id).map(({ source }) => ({
          source_id: source.id,
          publisher: unsafePresentationText(source.publisher) ? "[redacted]" : source.publisher,
          official: source.official,
          resource_kind: source.resource_kind,
          publication_date: source.publication_date,
          applicability: source.applicability,
          locator: publicWebUrl(source.locator),
        })),
        provenance: provenance.listByAnalysis(selected.version.id).map((record) => ({
          schema_version: record.schema_version,
          id: record.id,
          analysis_version_id: record.analysis_version_id,
          kind: record.kind,
          source_ids: record.source_ids,
          artifact_ids: record.artifact_ids.filter((id) => OPAQUE_ID.test(id)),
          artifact_checksums: record.artifact_checksums,
          transformations: record.transformations.map(({ parameters: _parameters, ...transformation }) => ({
            ...transformation,
            tool_id: unsafePresentationText(transformation.tool_id) ? "redacted" : transformation.tool_id,
            tool_version: unsafePresentationText(transformation.tool_version) ? "redacted" : transformation.tool_version,
          })),
          adapters: record.adapters.map((adapter) => ({
            id: unsafePresentationText(adapter.id) ? "redacted" : adapter.id,
            version: unsafePresentationText(adapter.version) ? "redacted" : adapter.version,
          })),
          created_at: record.created_at,
        })),
      };
      return CatalogEvidenceResponseSchema.parse(response);
    });
  });
}

export { CATALOG_SCHEMA_VERSION };
