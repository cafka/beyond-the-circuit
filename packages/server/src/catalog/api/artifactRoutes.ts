import { Readable } from "node:stream";
import type { CatalogHttpError } from "@btc/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ArtifactLifecycleCoordinator, ArtifactLifecycleError } from "../application";
import { ArtifactMetadataRepository } from "../infrastructure/sqlite";
import type { ArtifactStore, SqliteConnectionPort } from "../ports";

const OPAQUE_ARTIFACT_ID = /^[A-Za-z0-9._~-]{1,200}$/;

export const VIEWER_ARTIFACT_MEDIA_TYPES = ["model/gltf-binary", "image/png", "application/json"] as const;
/** Presentation media are served only for derived outputs (geometry_output links), never for retrieved source resources. */
const DERIVED_ONLY_MEDIA_TYPES: readonly string[] = ["image/png", "application/json"];

type ViewerArtifactMediaType = (typeof VIEWER_ARTIFACT_MEDIA_TYPES)[number];
type ArtifactHttpErrorCode = CatalogHttpError["error"]["code"];

const MEDIA_RESPONSE: Readonly<Record<ViewerArtifactMediaType, {
  readonly disposition: string;
}>> = {
  "model/gltf-binary": { disposition: "inline; filename=\"artifact.glb\"" },
  "image/png": { disposition: "inline; filename=\"presentation-layer.png\"" },
  "application/json": { disposition: "inline; filename=\"presentation-manifest.json\"" },
};

interface ByteRange {
  readonly start: number;
  readonly end: number;
  readonly length: number;
}

export interface ArtifactRoutesOptions {
  readonly connection: SqliteConnectionPort;
  readonly artifactStore: ArtifactStore;
  readonly artifactLifecycle?: Pick<ArtifactLifecycleCoordinator, "verifyActive" | "quarantineInvalid">;
}

function correlationId(request: FastifyRequest): string {
  const supplied = request.headers["x-correlation-id"];
  return typeof supplied === "string" && OPAQUE_ARTIFACT_ID.test(supplied)
    ? supplied
    : String(request.id);
}

function errorBody(
  code: ArtifactHttpErrorCode,
  message: string,
  retryable: boolean,
  request: FastifyRequest,
): CatalogHttpError {
  return {
    schema_version: "1.0",
    error: { code, message, retryable },
    correlation_id: correlationId(request),
  };
}

function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: ArtifactHttpErrorCode,
  message: string,
  retryable = false,
) {
  return reply
    .code(status)
    .type("application/json")
    .header("x-correlation-id", correlationId(request))
    .header("x-content-type-options", "nosniff")
    .header("cache-control", "no-store")
    .send(errorBody(code, message, retryable, request));
}

function parseRange(header: string, byteSize: number): ByteRange | null {
  if (!header.startsWith("bytes=") || header.includes(",")) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (match === null) return null;

  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (startText.length === 0 && endText.length === 0) return null;
  if (byteSize === 0) return null;

  if (startText.length === 0) {
    const suffixLength = Number(endText);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    const start = Math.max(byteSize - suffixLength, 0);
    return { start, end: byteSize - 1, length: byteSize - start };
  }

  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start < 0 || start >= byteSize) return null;
  const requestedEnd = endText.length === 0 ? byteSize - 1 : Number(endText);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return null;
  const end = Math.min(requestedEnd, byteSize - 1);
  return { start, end, length: end - start + 1 };
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header.split(",").some((candidate) => {
    const normalized = candidate.trim();
    return normalized === "*" || normalized === etag || normalized === `W/${etag}`;
  });
}

async function* selectRange(
  source: AsyncIterable<Uint8Array>,
  range: ByteRange,
): AsyncGenerator<Uint8Array> {
  let offset = 0;
  for await (const chunk of source) {
    const chunkStart = offset;
    const chunkEnd = offset + chunk.byteLength - 1;
    offset += chunk.byteLength;
    if (chunk.byteLength === 0 || chunkEnd < range.start) continue;
    if (chunkStart > range.end) break;
    const from = Math.max(range.start - chunkStart, 0);
    const to = Math.min(range.end - chunkStart + 1, chunk.byteLength);
    yield chunk.subarray(from, to);
    if (chunkEnd >= range.end) break;
  }
}

function applyArtifactHeaders(
  reply: FastifyReply,
  mediaType: ViewerArtifactMediaType,
  etag: string,
): void {
  reply
    .header("accept-ranges", "bytes")
    .header("cache-control", "private, max-age=0, must-revalidate")
    .header("content-disposition", MEDIA_RESPONSE[mediaType].disposition)
    .header("content-type", mediaType)
    .header("cross-origin-resource-policy", "same-origin")
    .header("etag", etag)
    .header("x-content-type-options", "nosniff");
}

/** Registers the only HTTP boundary allowed to resolve artifact IDs into opaque store keys. */
export async function registerArtifactRoutes(
  fastify: FastifyInstance,
  options: ArtifactRoutesOptions,
): Promise<void> {
  const metadata = new ArtifactMetadataRepository(options.connection);
  const lifecycle = options.artifactLifecycle ?? new ArtifactLifecycleCoordinator({
    connection: options.connection,
    store: options.artifactStore,
    maxSweepBatch: 1,
  });

  fastify.get<{ Params: { id: string } }>("/api/artifacts/:id", async (request, reply) => {
    const artifactId = request.params.id;
    if (!OPAQUE_ARTIFACT_ID.test(artifactId)) {
      return sendError(reply, request, 404, "artifact_not_found", "Artifact was not found");
    }

    const artifact = metadata.getById(artifactId);
    if (artifact === null) {
      return sendError(reply, request, 404, "artifact_not_found", "Artifact was not found");
    }
    if (artifact.state === "pending") {
      return sendError(reply, request, 409, "artifact_pending", "Artifact is pending activation", true);
    }
    if (artifact.state === "quarantined") {
      return sendError(reply, request, 409, "artifact_quarantined", "Artifact is quarantined");
    }
    if (artifact.state === "failed") {
      return sendError(reply, request, 409, "artifact_failed", "Artifact processing failed");
    }

    if (!(VIEWER_ARTIFACT_MEDIA_TYPES as readonly string[]).includes(artifact.media_type)) {
      return sendError(reply, request, 415, "artifact_media_not_allowed", "Artifact media type is not allowed");
    }
    const mediaType = artifact.media_type as ViewerArtifactMediaType;
    if (DERIVED_ONLY_MEDIA_TYPES.includes(mediaType)) {
      const links = metadata.listLinks(artifact.id);
      if (links.length === 0 || links.some((link) => link.role !== "geometry_output")) {
        return sendError(reply, request, 415, "artifact_media_not_allowed", "Artifact media type is not allowed");
      }
    }

    try {
      await lifecycle.verifyActive(artifact.id);
    } catch (error) {
      if (error instanceof ArtifactLifecycleError
          && (error.code === "artifact_integrity_failed" || error.metadata.safeState === "quarantined")) {
        return sendError(reply, request, 409, "artifact_quarantined", "Artifact failed integrity validation");
      }
      if (error instanceof ArtifactLifecycleError && error.code === "artifact_not_found") {
        return sendError(reply, request, 404, "artifact_not_found", "Artifact was not found");
      }
      return sendError(reply, request, 500, "internal_error", "Artifact could not be opened", true);
    }

    const etag = `\"${artifact.sha256}\"`;
    if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
      applyArtifactHeaders(reply, mediaType, etag);
      reply.header("x-correlation-id", correlationId(request));
      return reply.code(304).send();
    }

    const rangeHeader = request.headers.range;
    const range = rangeHeader === undefined ? undefined : parseRange(rangeHeader, artifact.byte_size);
    if (rangeHeader !== undefined && range === null) {
      reply
        .header("accept-ranges", "bytes")
        .header("content-range", `bytes */${artifact.byte_size}`);
      return sendError(
        reply,
        request,
        416,
        "artifact_range_not_satisfiable",
        "Requested byte range is not satisfiable",
      );
    }

    applyArtifactHeaders(reply, mediaType, etag);
    reply.header("x-correlation-id", correlationId(request));

    let opened;
    try {
      opened = await options.artifactStore.open(artifact.store_key);
      if (opened.storeKey !== artifact.store_key
          || opened.sha256 !== artifact.sha256
          || opened.byteSize !== artifact.byte_size) {
        await lifecycle.quarantineInvalid(artifact.id, "artifact_read_metadata_mismatch");
        return sendError(reply, request, 409, "artifact_quarantined", "Artifact failed integrity validation");
      }
    } catch {
      await lifecycle.quarantineInvalid(artifact.id, "artifact_read_failed").catch(() => undefined);
      return sendError(reply, request, 409, "artifact_quarantined", "Artifact failed integrity validation");
    }

    if (range !== undefined) {
      reply
        .code(206)
        .header("content-length", String(range.length))
        .header("content-range", `bytes ${range.start}-${range.end}/${artifact.byte_size}`);
      return reply.send(Readable.from(selectRange(opened.bytes, range)));
    }

    reply.header("content-length", String(artifact.byte_size));
    return reply.send(Readable.from(opened.bytes));
  });
}
