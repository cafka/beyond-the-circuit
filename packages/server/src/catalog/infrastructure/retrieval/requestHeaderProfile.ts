import { createHash } from "node:crypto";
import {
  PublicHtmlRequestHeaderProfileSchema,
  type PublicHtmlRequestHeaderProfile,
  type RequestHeaderProfileReference,
} from "@btc/shared";

const SUPPORTED_ENCODINGS = new Set(["gzip", "deflate", "br"]);
const FORBIDDEN_VALUE_PATTERN = /[\r\n]/;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  throw new TypeError("Request header profile must be JSON-compatible");
}

export function calculateRequestHeaderProfileChecksum(
  profile: Omit<PublicHtmlRequestHeaderProfile, "profile_sha256"> | PublicHtmlRequestHeaderProfile,
): string {
  const { profile_sha256: _ignored, ...payload } = profile as PublicHtmlRequestHeaderProfile;
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

/** Validates a static public-HTML profile and returns an immutable safe header map. */
export function validatePublicHtmlRequestHeaderProfile(input: unknown): PublicHtmlRequestHeaderProfile {
  const profile = PublicHtmlRequestHeaderProfileSchema.parse(input);
  if (profile.approval.approved_for !== profile.publisher) {
    throw new TypeError("Request header profile approval scope must match its publisher");
  }
  if (profile.profile_sha256 !== calculateRequestHeaderProfileChecksum(profile)) {
    throw new TypeError("Request header profile checksum does not match its immutable payload");
  }
  for (const value of Object.values(profile.headers)) {
    if (FORBIDDEN_VALUE_PATTERN.test(value)) {
      throw new TypeError("Request header profile values cannot contain control-line breaks");
    }
  }
  if (!profile.headers["user-agent"].startsWith("BeyondTheCircuit/")) {
    throw new TypeError("Request header profile User-Agent must transparently identify BeyondTheCircuit");
  }
  if (!profile.headers.accept.toLowerCase().includes("text/html")) {
    throw new TypeError("Public HTML request profiles must accept text/html");
  }
  const encodings = profile.headers["accept-encoding"]
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
  if (encodings.length === 0 || encodings.some((encoding) => !SUPPORTED_ENCODINGS.has(encoding))) {
    throw new TypeError("Request header profile contains an unsupported content encoding");
  }
  return Object.freeze({
    ...profile,
    approval: Object.freeze({ ...profile.approval }),
    headers: Object.freeze({ ...profile.headers }),
  });
}

export function requestHeaderProfileReference(
  profile: PublicHtmlRequestHeaderProfile,
): RequestHeaderProfileReference {
  return Object.freeze({ id: profile.id, version: profile.version, sha256: profile.profile_sha256 });
}

export function sameRequestHeaderProfileReference(
  left: RequestHeaderProfileReference | null | undefined,
  right: RequestHeaderProfileReference | null | undefined,
): boolean {
  if (left === null || left === undefined || right === null || right === undefined) return left == null && right == null;
  return left.id === right.id && left.version === right.version && left.sha256 === right.sha256;
}
