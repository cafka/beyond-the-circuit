import { createHash } from "node:crypto";
import type {
  ArtifactExpectation,
  ArtifactIntegrityExpectation,
  ArtifactIntegrityResult,
  ArtifactRead,
  ArtifactStore,
  PendingArtifactFailure,
  PendingArtifactQuery,
  PendingStoredArtifact,
  StoredArtifact,
} from "../../ports";
import {
  ArtifactChecksumMismatchError,
  ArtifactStoreError,
  ArtifactTooLargeError,
  artifactStoreKey,
  checksumFromArtifactStoreKey,
  validateArtifactExpectation,
  validateArtifactStoreLimit,
  validateIntegrityExpectation,
  validatePendingQuery,
} from "../../ports";

interface InMemoryArtifactStoreOptions {
  readonly maxArtifactBytes: number;
  readonly now?: () => Date;
}

/** Deterministic contract-test adapter. It deliberately implements the same byte boundary as local storage. */
export class InMemoryArtifactStore implements ArtifactStore {
  private readonly objects = new Map<string, Uint8Array>();
  private readonly pending = new Map<string, PendingStoredArtifact>();
  private readonly quarantineObjects = new Map<string, Uint8Array>();
  private readonly maxArtifactBytes: number;
  private readonly now: () => Date;

  constructor(options: number | InMemoryArtifactStoreOptions) {
    this.maxArtifactBytes = validateArtifactStoreLimit(
      typeof options === "number" ? options : options.maxArtifactBytes,
    );
    this.now = typeof options === "number" || options.now === undefined
      ? () => new Date()
      : options.now;
  }

  async put(input: AsyncIterable<Uint8Array>, expected: ArtifactExpectation): Promise<StoredArtifact> {
    const expectation = validateArtifactExpectation(expected, this.maxArtifactBytes);
    const hash = createHash("sha256");
    const chunks: Uint8Array[] = [];
    let byteSize = 0;

    for await (const chunk of input) {
      if (!(chunk instanceof Uint8Array)) {
        throw new TypeError("Artifact streams must yield Uint8Array chunks");
      }
      byteSize += chunk.byteLength;
      if (byteSize > expectation.maxBytes) {
        throw new ArtifactTooLargeError(expectation.maxBytes, byteSize);
      }
      const copy = Uint8Array.from(chunk);
      chunks.push(copy);
      hash.update(copy);
    }

    const sha256 = hash.digest("hex");
    const bytes = new Uint8Array(byteSize);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (expectation.expectedSha256 !== undefined && expectation.expectedSha256 !== sha256) {
      this.quarantineObjects.set(`incoming:${sha256}:${this.quarantineObjects.size}`, bytes);
      throw new ArtifactChecksumMismatchError(expectation.expectedSha256, sha256, byteSize);
    }

    const storeKey = artifactStoreKey(sha256);
    const existing = this.objects.get(storeKey);
    if (existing !== undefined) {
      const currentSha256 = createHash("sha256").update(existing).digest("hex");
      if (existing.byteLength !== byteSize || currentSha256 !== sha256) {
        throw new ArtifactStoreError("artifact_integrity_failure", "Existing in-memory artifact has invalid bytes");
      }
      return { storeKey, sha256, byteSize, reused: true };
    }

    this.objects.set(storeKey, bytes);
    this.pending.set(storeKey, {
      storeKey,
      sha256,
      byteSize,
      createdAt: this.now().toISOString(),
      lastFailure: null,
    });
    return { storeKey, sha256, byteSize, reused: false };
  }

  async open(storeKey: string): Promise<ArtifactRead> {
    const sha256 = checksumFromArtifactStoreKey(storeKey);
    const stored = this.objects.get(storeKey);
    if (stored === undefined) {
      throw new ArtifactStoreError("artifact_not_found", "Artifact bytes were not found");
    }
    const snapshot = Uint8Array.from(stored);
    const bytes = (async function* (): AsyncGenerator<Uint8Array> {
      yield snapshot;
    })();
    return { storeKey, sha256, byteSize: snapshot.byteLength, bytes };
  }

  async verify(storeKey: string, expectedInput: ArtifactIntegrityExpectation): Promise<ArtifactIntegrityResult> {
    checksumFromArtifactStoreKey(storeKey);
    const expected = validateIntegrityExpectation(expectedInput);
    const stored = this.objects.get(storeKey);
    if (stored === undefined) {
      return {
        status: "missing", storeKey, expectedSha256: expected.sha256, actualSha256: null,
        expectedByteSize: expected.byteSize, actualByteSize: null,
      };
    }
    const actualSha256 = createHash("sha256").update(stored).digest("hex");
    const status = actualSha256 === expected.sha256 && stored.byteLength === expected.byteSize
      ? "valid" : "mismatch";
    return {
      status,
      storeKey,
      expectedSha256: expected.sha256,
      actualSha256,
      expectedByteSize: expected.byteSize,
      actualByteSize: stored.byteLength,
    };
  }

  async markActive(storeKey: string): Promise<void> {
    checksumFromArtifactStoreKey(storeKey);
    if (!this.objects.has(storeKey)) {
      throw new ArtifactStoreError("artifact_not_found", "Artifact bytes were not found");
    }
    this.pending.delete(storeKey);
  }

  async quarantine(storeKey: string, reason: string): Promise<void> {
    checksumFromArtifactStoreKey(storeKey);
    if (reason.trim().length === 0) {
      throw new ArtifactStoreError("artifact_invalid_expectation", "Quarantine reason cannot be empty");
    }
    const stored = this.objects.get(storeKey);
    if (stored !== undefined) {
      this.quarantineObjects.set(`${storeKey}:${this.quarantineObjects.size}`, stored);
      this.objects.delete(storeKey);
    }
    this.pending.delete(storeKey);
  }

  async listPending(queryInput: PendingArtifactQuery): Promise<PendingStoredArtifact[]> {
    const query = validatePendingQuery(queryInput);
    return [...this.pending.values()]
      .filter((item) => Date.parse(item.createdAt) < Date.parse(query.before))
      .sort((left, right) => left.storeKey.localeCompare(right.storeKey))
      .slice(0, query.limit);
  }

  async recordPendingFailure(storeKey: string, failure: PendingArtifactFailure): Promise<void> {
    checksumFromArtifactStoreKey(storeKey);
    const marker = this.pending.get(storeKey);
    if (marker === undefined) {
      throw new ArtifactStoreError("artifact_not_found", "Pending artifact marker was not found");
    }
    this.pending.set(storeKey, { ...marker, lastFailure: failure });
  }

  async deletePending(storeKey: string): Promise<boolean> {
    checksumFromArtifactStoreKey(storeKey);
    if (!this.pending.has(storeKey)) return false;
    this.pending.delete(storeKey);
    return this.objects.delete(storeKey);
  }
}
