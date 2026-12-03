export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const ARTIFACT_STORE_KEY_PATTERN = /^sha256:([0-9a-f]{64})$/;

export interface ArtifactExpectation {
  /** Per-operation limit. It may narrow, but never widen, the store limit. */
  readonly maxBytes: number;
  readonly expectedSha256?: string;
}

export interface StoredArtifact {
  readonly storeKey: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly reused: boolean;
}

export interface ArtifactRead {
  readonly storeKey: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly bytes: AsyncIterable<Uint8Array>;
}

export interface ArtifactIntegrityExpectation {
  readonly sha256: string;
  readonly byteSize: number;
}

export type ArtifactIntegrityResult =
  | {
      readonly status: "valid";
      readonly storeKey: string;
      readonly expectedSha256: string;
      readonly actualSha256: string;
      readonly expectedByteSize: number;
      readonly actualByteSize: number;
    }
  | {
      readonly status: "missing" | "mismatch";
      readonly storeKey: string;
      readonly expectedSha256: string;
      readonly actualSha256: string | null;
      readonly expectedByteSize: number;
      readonly actualByteSize: number | null;
    };

export interface PendingArtifactFailure {
  readonly phase: "metadata" | "activation_marker" | "sweep";
  readonly code: string;
  readonly occurredAt: string;
}

export interface PendingStoredArtifact {
  readonly storeKey: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly createdAt: string;
  readonly lastFailure: PendingArtifactFailure | null;
}

export interface PendingArtifactQuery {
  /** Exclusive upper timestamp bound. */
  readonly before: string;
  readonly limit: number;
}

/**
 * Byte-storage boundary. Artifact IDs, media types, provenance, and catalog-active state remain
 * structured metadata. Pending markers only make filesystem/metadata split outcomes recoverable;
 * they do not claim atomicity with SQLite.
 */
export interface ArtifactStore {
  put(input: AsyncIterable<Uint8Array>, expected: ArtifactExpectation): Promise<StoredArtifact>;
  open(storeKey: string): Promise<ArtifactRead>;
  verify(storeKey: string, expected: ArtifactIntegrityExpectation): Promise<ArtifactIntegrityResult>;
  markActive(storeKey: string): Promise<void>;
  quarantine(storeKey: string, reason: string): Promise<void>;
  listPending(query: PendingArtifactQuery): Promise<PendingStoredArtifact[]>;
  recordPendingFailure(storeKey: string, failure: PendingArtifactFailure): Promise<void>;
  deletePending(storeKey: string): Promise<boolean>;
}

export type ArtifactStoreErrorCode =
  | "artifact_invalid_configuration"
  | "artifact_invalid_expectation"
  | "artifact_invalid_store_key"
  | "artifact_too_large"
  | "artifact_checksum_mismatch"
  | "artifact_not_found"
  | "artifact_integrity_failure"
  | "artifact_unsafe_path";

export class ArtifactStoreError extends Error {
  constructor(
    readonly code: ArtifactStoreErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ArtifactStoreError";
  }
}

export class ArtifactTooLargeError extends ArtifactStoreError {
  constructor(
    readonly maxBytes: number,
    readonly observedBytes: number,
  ) {
    super("artifact_too_large", `Artifact exceeds its ${maxBytes}-byte limit`);
    this.name = "ArtifactTooLargeError";
  }
}

export class ArtifactChecksumMismatchError extends ArtifactStoreError {
  constructor(
    readonly expectedSha256: string,
    readonly actualSha256: string,
    readonly byteSize: number,
  ) {
    super("artifact_checksum_mismatch", "Artifact bytes do not match the expected SHA-256 checksum");
    this.name = "ArtifactChecksumMismatchError";
  }
}

export function validateArtifactStoreLimit(value: number, field = "maxArtifactBytes"): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ArtifactStoreError(
      "artifact_invalid_configuration",
      `${field} must be a non-negative safe integer`,
    );
  }
  return value;
}

export function validateArtifactExpectation(
  expectation: ArtifactExpectation,
  storeLimit: number,
): { readonly maxBytes: number; readonly expectedSha256?: string } {
  if (!Number.isSafeInteger(expectation.maxBytes) || expectation.maxBytes < 0) {
    throw new ArtifactStoreError(
      "artifact_invalid_expectation",
      "Artifact maxBytes must be a non-negative safe integer",
    );
  }
  if (expectation.maxBytes > storeLimit) {
    throw new ArtifactStoreError(
      "artifact_invalid_expectation",
      "Artifact maxBytes cannot exceed the configured store limit",
    );
  }
  if (expectation.expectedSha256 !== undefined && !SHA256_HEX_PATTERN.test(expectation.expectedSha256)) {
    throw new ArtifactStoreError(
      "artifact_invalid_expectation",
      "Expected artifact checksums must be lowercase SHA-256 hex strings",
    );
  }
  return expectation;
}

export function validateIntegrityExpectation(
  expected: ArtifactIntegrityExpectation,
): ArtifactIntegrityExpectation {
  if (!SHA256_HEX_PATTERN.test(expected.sha256)
      || !Number.isSafeInteger(expected.byteSize)
      || expected.byteSize < 0) {
    throw new ArtifactStoreError(
      "artifact_invalid_expectation",
      "Integrity expectations require a lowercase SHA-256 checksum and non-negative byte size",
    );
  }
  return expected;
}

export function validatePendingQuery(query: PendingArtifactQuery): PendingArtifactQuery {
  if (!Number.isSafeInteger(query.limit) || query.limit <= 0) {
    throw new ArtifactStoreError("artifact_invalid_expectation", "Pending query limit must be a positive safe integer");
  }
  if (!Number.isFinite(Date.parse(query.before))) {
    throw new ArtifactStoreError("artifact_invalid_expectation", "Pending query before must be a timestamp");
  }
  return query;
}

export function artifactStoreKey(sha256: string): string {
  if (!SHA256_HEX_PATTERN.test(sha256)) {
    throw new ArtifactStoreError("artifact_invalid_store_key", "Invalid SHA-256 artifact checksum");
  }
  return `sha256:${sha256}`;
}

export function checksumFromArtifactStoreKey(storeKey: string): string {
  const match = ARTIFACT_STORE_KEY_PATTERN.exec(storeKey);
  const checksum = match?.[1];
  if (checksum === undefined) {
    throw new ArtifactStoreError("artifact_invalid_store_key", "Invalid opaque artifact store key");
  }
  return checksum;
}
