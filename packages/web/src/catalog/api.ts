import {
  CatalogApiErrorResponseSchema,
  CatalogEntryParamsSchema,
  CatalogEntryResponseSchema,
  CatalogEvidenceResponseSchema,
  CatalogVersionQuerySchema,
  CatalogViewerQuerySchema,
  CatalogViewerResponseSchema,
  type BoardFace,
  type CatalogEntryResponse,
  type CatalogEvidenceResponse,
  type CatalogReadErrorCode,
  type CatalogViewerResponse,
  type EducationalCardLocale,
} from "@btc/shared";
import type { ZodType } from "zod";

const OPAQUE_ARTIFACT_ID = /^[A-Za-z0-9._~-]{1,200}$/;

export type CatalogClientErrorCode = CatalogReadErrorCode | "network_error" | "invalid_response";

export class CatalogClientError extends Error {
  constructor(
    readonly code: CatalogClientErrorCode,
    message: string,
    readonly correlationId: string | null = null,
  ) {
    super(message);
    this.name = "CatalogClientError";
  }
}

export interface CatalogRequestOptions {
  readonly signal?: AbortSignal;
}

export interface CatalogApiClient {
  getCatalogEntry(
    catalogEntryId: string,
    version?: string,
    options?: CatalogRequestOptions,
  ): Promise<CatalogEntryResponse>;
  getViewer(
    catalogEntryId: string,
    input: { readonly version?: string; readonly face: BoardFace; readonly locale: EducationalCardLocale },
    options?: CatalogRequestOptions,
  ): Promise<CatalogViewerResponse>;
  getEvidence(
    catalogEntryId: string,
    version?: string,
    options?: CatalogRequestOptions,
  ): Promise<CatalogEvidenceResponse>;
  artifactUrl(artifactId: string): string;
}

export interface CreateCatalogApiClientOptions {
  /** Test seam only. Production uses the browser's same-origin fetch. */
  readonly fetch?: typeof fetch;
}

function entryPath(catalogEntryId: string): string {
  const parsed = CatalogEntryParamsSchema.parse({ id: catalogEntryId });
  return `/api/catalog/entries/${encodeURIComponent(parsed.id)}`;
}

function appendQuery(path: string, values: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) query.set(name, value);
  }
  const serialized = query.toString();
  return serialized.length === 0 ? path : `${path}?${serialized}`;
}

async function parseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new CatalogClientError("invalid_response", "The catalog service returned invalid JSON");
  }
}

async function request<T>(
  fetcher: typeof fetch,
  path: string,
  schema: ZodType<T>,
  options?: CatalogRequestOptions,
): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(path, {
      method: "GET",
      headers: { accept: "application/json" },
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new CatalogClientError("network_error", "The catalog service could not be reached");
  }

  const body = await parseJson(response);
  if (!response.ok) {
    const apiError = CatalogApiErrorResponseSchema.safeParse(body);
    if (apiError.success) {
      throw new CatalogClientError(
        apiError.data.error.code,
        apiError.data.error.message,
        apiError.data.error.correlation_id,
      );
    }
    throw new CatalogClientError("invalid_response", "The catalog service returned an invalid error response");
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new CatalogClientError("invalid_response", "The catalog service response did not match the shared contract");
  }
  return parsed.data;
}

/** Same-origin client. Every path is constructed from a fixed route and validated identifiers. */
export function createCatalogApiClient(options: CreateCatalogApiClientOptions = {}): CatalogApiClient {
  const fetcher = options.fetch ?? globalThis.fetch;
  if (fetcher === undefined) throw new Error("Fetch is not available");

  return {
    getCatalogEntry(catalogEntryId, version, requestOptions) {
      const query = CatalogVersionQuerySchema.parse(version === undefined ? {} : { version });
      return request(
        fetcher,
        appendQuery(entryPath(catalogEntryId), { version: query.version }),
        CatalogEntryResponseSchema,
        requestOptions,
      );
    },

    getViewer(catalogEntryId, input, requestOptions) {
      const query = CatalogViewerQuerySchema.parse({
        ...(input.version === undefined ? {} : { version: input.version }),
        face: input.face,
        lang: input.locale,
      });
      return request(
        fetcher,
        appendQuery(`${entryPath(catalogEntryId)}/viewer`, {
          version: query.version,
          face: query.face,
          lang: query.lang,
        }),
        CatalogViewerResponseSchema,
        requestOptions,
      );
    },

    getEvidence(catalogEntryId, version, requestOptions) {
      const query = CatalogVersionQuerySchema.parse(version === undefined ? {} : { version });
      return request(
        fetcher,
        appendQuery(`${entryPath(catalogEntryId)}/evidence`, { version: query.version }),
        CatalogEvidenceResponseSchema,
        requestOptions,
      );
    },

    artifactUrl(artifactId) {
      if (!OPAQUE_ARTIFACT_ID.test(artifactId)) {
        throw new CatalogClientError("invalid_contract", "Artifact identifier is not allowed");
      }
      return `/api/artifacts/${encodeURIComponent(artifactId)}`;
    },
  };
}
