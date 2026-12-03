import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import fc from "fast-check";
import { expect, describe, it } from "vitest";
import { ArtifactLifecycleCoordinator } from "../src/catalog/application";
import {
  InMemoryArtifactStore,
  LocalArtifactStore,
} from "../src/catalog/infrastructure/artifacts";
import {
  ArtifactMetadataRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type TemporaryCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";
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
} from "../src/catalog/ports";
import {
  createTemporaryTestDirectory,
  type TemporaryTestDirectory,
} from "./support/deterministic";

const CREATED_AT = "2026-07-01T00:00:00.000Z";
const AFTER_CUTOFF = "2026-07-02T00:00:00.000Z";
const STORE_LIMIT = 256;
const STORE_RUNS = 16;
const LIFECYCLE_RUNS = 12;

type StoreKind = "local" | "in-memory";
type SplitOutcome = "metadata" | "activation-marker" | "quarantine";

interface LifecycleHarness {
  readonly database: TemporaryCatalogDatabase;
  readonly store: ArtifactStore;
  readonly metadata: ArtifactMetadataRepository;
  cleanup(): Promise<void>;
}

const storeKindArbitrary = fc.constantFrom<StoreKind>("local", "in-memory");
const bytesArbitrary = fc.uint8Array({ maxLength: 64 });
const chunkPatternArbitrary = fc.array(fc.integer({ min: 0, max: 255 }), {
  minLength: 1,
  maxLength: 8,
});
const unequalBytesArbitrary = fc
  .tuple(
    fc.uint8Array({ maxLength: 63 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  )
  .filter(([, left, right]) => left !== right)
  .map(([prefix, left, right]) => ({
    left: Uint8Array.from([...prefix, left]),
    right: Uint8Array.from([...prefix, right]),
  }));

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function wrongChecksum(checksum: string): string {
  return `${checksum[0] === "0" ? "1" : "0"}${checksum.slice(1)}`;
}

function chunkedStream(bytes: Uint8Array, pattern: readonly number[]): AsyncIterable<Uint8Array> {
  return (async function* (): AsyncGenerator<Uint8Array> {
    const firstCandidate = pattern[0];
    if (firstCandidate !== undefined && firstCandidate % 2 === 0) yield new Uint8Array();
    let offset = 0;
    for (const candidate of pattern) {
      if (offset >= bytes.byteLength) break;
      const length = 1 + (candidate % (bytes.byteLength - offset));
      yield bytes.slice(offset, offset + length);
      offset += length;
    }
    if (offset < bytes.byteLength) yield bytes.slice(offset);
  })();
}

async function collect(input: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let byteSize = 0;
  for await (const chunk of input) {
    chunks.push(chunk);
    byteSize += chunk.byteLength;
  }
  const bytes = new Uint8Array(byteSize);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function seedAnalysis(database: TemporaryCatalogDatabase): void {
  database.connection.prepare(
    `INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at)
     VALUES ('analysis-property', '1.0', 'rules-property', 'draft', ?)`,
  ).run([CREATED_AT]);
  for (const provenanceId of ["provenance-1", "provenance-2"]) {
    database.connection.prepare(
      `INSERT INTO provenance(id, analysis_version_id, kind, data_json, created_at)
       VALUES (?, 'analysis-property', 'retrieval', '{}', ?)`,
    ).run([provenanceId, CREATED_AT]);
  }
}

async function createStore(
  kind: StoreKind,
  sqlitePath: string,
): Promise<{ readonly store: ArtifactStore; readonly directory: TemporaryTestDirectory | null }> {
  if (kind === "in-memory") {
    return {
      store: new InMemoryArtifactStore({
        maxArtifactBytes: STORE_LIMIT,
        now: () => new Date(CREATED_AT),
      }),
      directory: null,
    };
  }

  const directory = await createTemporaryTestDirectory("btc-artifact-property");
  try {
    await mkdir(directory.path("web"));
    const store = await LocalArtifactStore.create({
      root: directory.path("artifacts"),
      webRoot: directory.path("web"),
      sqlitePath,
      maxArtifactBytes: STORE_LIMIT,
      now: () => new Date(CREATED_AT),
    });
    return { store, directory };
  } catch (error) {
    await directory.cleanup();
    throw error;
  }
}

async function createLifecycleHarness(kind: StoreKind): Promise<LifecycleHarness> {
  const database = createTemporaryCatalogDatabase({ prefix: "btc-artifact-property-db" });
  try {
    runCatalogMigrations(database.connection);
    seedAnalysis(database);
    const storage = await createStore(kind, database.filename);
    return {
      database,
      store: storage.store,
      metadata: new ArtifactMetadataRepository(database.connection),
      async cleanup(): Promise<void> {
        database.close();
        await storage.directory?.cleanup();
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

function link(id: string, provenanceId: string) {
  return {
    schema_version: "1.0",
    id,
    analysis_version_id: "analysis-property",
    role: "source_resource",
    provenance_id: provenanceId,
  } as const;
}

class SplitFaultStore implements ArtifactStore {
  private markerFailurePending: boolean;
  private quarantineFailurePending: boolean;
  private mismatchEnabled = false;

  constructor(
    private readonly delegate: ArtifactStore,
    faults: { readonly marker?: boolean; readonly quarantine?: boolean },
  ) {
    this.markerFailurePending = faults.marker ?? false;
    this.quarantineFailurePending = faults.quarantine ?? false;
  }

  enableMismatch(): void {
    this.mismatchEnabled = true;
  }

  put(input: AsyncIterable<Uint8Array>, expected: ArtifactExpectation): Promise<StoredArtifact> {
    return this.delegate.put(input, expected);
  }

  open(storeKey: string): Promise<ArtifactRead> {
    return this.delegate.open(storeKey);
  }

  async verify(
    storeKey: string,
    expected: ArtifactIntegrityExpectation,
  ): Promise<ArtifactIntegrityResult> {
    if (!this.mismatchEnabled) return this.delegate.verify(storeKey, expected);
    return {
      status: "mismatch",
      storeKey,
      expectedSha256: expected.sha256,
      actualSha256: wrongChecksum(expected.sha256),
      expectedByteSize: expected.byteSize,
      actualByteSize: expected.byteSize,
    };
  }

  async markActive(storeKey: string): Promise<void> {
    if (this.markerFailurePending) {
      this.markerFailurePending = false;
      throw Object.assign(new Error("generated activation marker split"), {
        code: "generated_marker_failure",
      });
    }
    await this.delegate.markActive(storeKey);
  }

  async quarantine(storeKey: string, reason: string): Promise<void> {
    if (this.quarantineFailurePending) {
      this.quarantineFailurePending = false;
      throw Object.assign(new Error("generated quarantine split"), {
        code: "generated_quarantine_failure",
      });
    }
    await this.delegate.quarantine(storeKey, reason);
  }

  listPending(query: PendingArtifactQuery): Promise<PendingStoredArtifact[]> {
    return this.delegate.listPending(query);
  }

  recordPendingFailure(storeKey: string, failure: PendingArtifactFailure): Promise<void> {
    return this.delegate.recordPendingFailure(storeKey, failure);
  }

  deletePending(storeKey: string): Promise<boolean> {
    return this.delegate.deletePending(storeKey);
  }
}

async function assertContentAddressing(
  kind: StoreKind,
  equalBytes: Uint8Array,
  firstPattern: readonly number[],
  secondPattern: readonly number[],
  unequalBytes: Uint8Array,
): Promise<void> {
  const harness = await createLifecycleHarness(kind);
  try {
    const coordinator = new ArtifactLifecycleCoordinator({
      store: harness.store,
      connection: harness.database.connection,
      maxSweepBatch: 4,
      now: () => new Date(CREATED_AT),
    });
    const checksum = sha256(equalBytes);
    const first = await coordinator.storeAndActivate({
      schemaVersion: "1.0",
      artifactId: "artifact-equal-first",
      mediaType: "application/octet-stream",
      createdAt: CREATED_AT,
      bytes: chunkedStream(equalBytes, firstPattern),
      expectation: { maxBytes: equalBytes.byteLength, expectedSha256: checksum },
      link: link("link-equal-first", "provenance-1"),
    });
    const second = await coordinator.storeAndActivate({
      schemaVersion: "1.0",
      artifactId: "artifact-equal-second",
      mediaType: "application/octet-stream",
      createdAt: CREATED_AT,
      bytes: chunkedStream(equalBytes, secondPattern),
      expectation: { maxBytes: equalBytes.byteLength, expectedSha256: checksum },
      link: link("link-equal-second", "provenance-2"),
    });
    const different = await coordinator.storeAndActivate({
      schemaVersion: "1.0",
      artifactId: "artifact-unequal",
      mediaType: "application/octet-stream",
      createdAt: CREATED_AT,
      bytes: chunkedStream(unequalBytes, secondPattern),
      expectation: { maxBytes: unequalBytes.byteLength },
    });

    expect(second.reusedActiveMetadata).toBe(true);
    expect(second.artifact.id).toBe(first.artifact.id);
    expect(second.artifact.store_key).toBe(first.artifact.store_key);
    expect(harness.metadata.listByStoreKey(first.artifact.store_key)).toHaveLength(1);
    expect(harness.metadata.listLinks(first.artifact.id)).toHaveLength(2);
    expect(different.artifact.store_key).not.toBe(first.artifact.store_key);
    expect(different.artifact.sha256).not.toBe(first.artifact.sha256);
    expect(await collect((await harness.store.open(first.artifact.store_key)).bytes)).toEqual(equalBytes);
    expect(await collect((await harness.store.open(different.artifact.store_key)).bytes)).toEqual(unequalBytes);
  } finally {
    await harness.cleanup();
  }
}

async function assertChecksumMismatchNeverActivates(
  kind: StoreKind,
  bytes: Uint8Array,
  pattern: readonly number[],
): Promise<void> {
  const harness = await createLifecycleHarness(kind);
  try {
    const coordinator = new ArtifactLifecycleCoordinator({
      store: harness.store,
      connection: harness.database.connection,
      maxSweepBatch: 4,
      now: () => new Date(CREATED_AT),
    });
    const actualChecksum = sha256(bytes);

    await expect(coordinator.storeAndActivate({
      schemaVersion: "1.0",
      artifactId: "artifact-checksum-mismatch",
      mediaType: "application/octet-stream",
      createdAt: CREATED_AT,
      bytes: chunkedStream(bytes, pattern),
      expectation: {
        maxBytes: bytes.byteLength,
        expectedSha256: wrongChecksum(actualChecksum),
      },
    })).rejects.toMatchObject({
      code: "artifact_checksum_mismatch",
      actualSha256: actualChecksum,
    });

    expect(harness.metadata.getById("artifact-checksum-mismatch")).toBeNull();
    expect(harness.metadata.getActiveByChecksum(actualChecksum)).toBeNull();
    expect(await harness.store.listPending({ before: AFTER_CUTOFF, limit: 4 })).toEqual([]);
    await expect(harness.store.open(`sha256:${actualChecksum}`)).rejects.toMatchObject({
      code: "artifact_not_found",
    });
  } finally {
    await harness.cleanup();
  }
}

async function assertSplitOutcome(
  kind: StoreKind,
  outcome: SplitOutcome,
  bytes: Uint8Array,
  pattern: readonly number[],
): Promise<void> {
  const harness = await createLifecycleHarness(kind);
  try {
    if (outcome === "metadata") {
      harness.metadata.save({
        schema_version: "1.0",
        id: "artifact-split",
        sha256: "f".repeat(64),
        byte_size: 1,
        media_type: "application/octet-stream",
        store_key: `sha256:${"f".repeat(64)}`,
        state: "failed",
        created_at: CREATED_AT,
        quarantine_reason: null,
      });
      const coordinator = new ArtifactLifecycleCoordinator({
        store: harness.store,
        connection: harness.database.connection,
        maxSweepBatch: 4,
        now: () => new Date(CREATED_AT),
      });

      await expect(coordinator.storeAndActivate({
        schemaVersion: "1.0",
        artifactId: "artifact-split",
        mediaType: "application/octet-stream",
        createdAt: CREATED_AT,
        bytes: chunkedStream(bytes, pattern),
        expectation: { maxBytes: bytes.byteLength },
      })).rejects.toMatchObject({
        code: "artifact_metadata_partial_failure",
        metadata: { safeState: "unlinked_pending", recoverable: true },
      });

      const pending = await harness.store.listPending({ before: AFTER_CUTOFF, limit: 4 });
      expect(pending).toEqual([expect.objectContaining({
        storeKey: `sha256:${sha256(bytes)}`,
        lastFailure: expect.objectContaining({ phase: "metadata" }),
      })]);
      const swept = await coordinator.sweepUnlinkedPending({ before: AFTER_CUTOFF, limit: 4 });
      expect(swept.deleted).toEqual([`sha256:${sha256(bytes)}`]);
      expect(harness.metadata.getActiveByChecksum(sha256(bytes))).toBeNull();
      return;
    }

    const faultStore = new SplitFaultStore(harness.store, {
      marker: outcome === "activation-marker",
      quarantine: outcome === "quarantine",
    });
    const coordinator = new ArtifactLifecycleCoordinator({
      store: faultStore,
      connection: harness.database.connection,
      maxSweepBatch: 4,
      now: () => new Date(CREATED_AT),
    });
    const request = {
      schemaVersion: "1.0" as const,
      artifactId: "artifact-split",
      mediaType: "application/octet-stream",
      createdAt: CREATED_AT,
      expectation: { maxBytes: bytes.byteLength },
    };

    if (outcome === "activation-marker") {
      await expect(coordinator.storeAndActivate({
        ...request,
        bytes: chunkedStream(bytes, pattern),
      })).rejects.toMatchObject({
        code: "artifact_marker_partial_failure",
        metadata: { safeState: "active", recoverable: true },
      });
      expect(harness.metadata.getById(request.artifactId)?.state).toBe("active");
      expect(await harness.store.listPending({ before: AFTER_CUTOFF, limit: 4 })).toHaveLength(1);
      await expect(coordinator.recover(request.artifactId)).resolves.toMatchObject({
        action: "already_active",
        artifact: { state: "active" },
      });
      expect(await harness.store.listPending({ before: AFTER_CUTOFF, limit: 4 })).toEqual([]);
      return;
    }

    const activated = await coordinator.storeAndActivate({
      ...request,
      bytes: chunkedStream(bytes, pattern),
    });
    faultStore.enableMismatch();
    await expect(coordinator.verifyActive(request.artifactId)).rejects.toMatchObject({
      code: "artifact_quarantine_partial_failure",
      metadata: { safeState: "quarantined", recoverable: true },
    });
    expect(harness.metadata.getById(request.artifactId)).toMatchObject({
      state: "quarantined",
      quarantine_reason: "integrity_checksum_or_size_mismatch",
    });
    await expect(coordinator.recover(request.artifactId)).resolves.toMatchObject({
      action: "already_quarantined",
      artifact: { state: "quarantined" },
    });
    await expect(harness.store.open(activated.artifact.store_key)).rejects.toMatchObject({
      code: "artifact_not_found",
    });
  } finally {
    await harness.cleanup();
  }
}

async function assertSweepPreservesClaims(
  kind: StoreKind,
  activeBytes: Uint8Array,
  linkedBytes: Uint8Array,
  pattern: readonly number[],
): Promise<void> {
  const harness = await createLifecycleHarness(kind);
  try {
    const activeStored = await harness.store.put(chunkedStream(activeBytes, pattern), {
      maxBytes: activeBytes.byteLength,
    });
    const linkedStored = await harness.store.put(chunkedStream(linkedBytes, pattern), {
      maxBytes: linkedBytes.byteLength,
    });
    harness.metadata.save({
      schema_version: "1.0",
      id: "artifact-active",
      sha256: activeStored.sha256,
      byte_size: activeStored.byteSize,
      media_type: "application/octet-stream",
      store_key: activeStored.storeKey,
      state: "pending",
      created_at: CREATED_AT,
      quarantine_reason: null,
    });
    harness.metadata.activate("artifact-active");
    harness.metadata.save({
      schema_version: "1.0",
      id: "artifact-linked",
      sha256: linkedStored.sha256,
      byte_size: linkedStored.byteSize,
      media_type: "application/octet-stream",
      store_key: linkedStored.storeKey,
      state: "pending",
      created_at: CREATED_AT,
      quarantine_reason: null,
    });
    harness.metadata.addLink({
      ...link("link-preserved", "provenance-1"),
      artifact_id: "artifact-linked",
    });

    const coordinator = new ArtifactLifecycleCoordinator({
      store: harness.store,
      connection: harness.database.connection,
      maxSweepBatch: 4,
      now: () => new Date(CREATED_AT),
    });
    const swept = await coordinator.sweepUnlinkedPending({ before: AFTER_CUTOFF, limit: 4 });

    expect(swept.examined).toBe(2);
    expect(swept.deleted).toEqual([]);
    expect(new Set(swept.preserved)).toEqual(new Set([activeStored.storeKey, linkedStored.storeKey]));
    expect(swept.failed).toEqual([]);
    expect(harness.metadata.getById("artifact-active")?.state).toBe("active");
    expect(harness.metadata.listLinks("artifact-linked")).toHaveLength(1);
    await expect(harness.store.open(activeStored.storeKey)).resolves.toMatchObject({
      byteSize: activeBytes.byteLength,
    });
    await expect(harness.store.open(linkedStored.storeKey)).resolves.toMatchObject({
      byteSize: linkedBytes.byteLength,
    });
    expect(await harness.store.listPending({ before: AFTER_CUTOFF, limit: 4 })).toEqual([
      expect.objectContaining({ storeKey: linkedStored.storeKey }),
    ]);
  } finally {
    await harness.cleanup();
  }
}

describe("Feature: board-documentation-3d-catalog, Property 9: Artifact storage is content-addressed and activation-safe", () => {
  it("reuses equal streamed bytes and assigns unequal bytes distinct keys in every store", async () => {
    // **Validates: Requirements 2.6, 4.4, 4.5, 4.6**
    await fc.assert(
      fc.asyncProperty(
        storeKindArbitrary,
        bytesArbitrary,
        chunkPatternArbitrary,
        chunkPatternArbitrary,
        unequalBytesArbitrary,
        async (kind, equalBytes, firstPattern, secondPattern, unequal) => {
          const different = sha256(unequal.left) === sha256(equalBytes) ? unequal.right : unequal.left;
          await assertContentAddressing(kind, equalBytes, firstPattern, secondPattern, different);
        },
      ),
      { numRuns: STORE_RUNS },
    );
  });

  it("never activates generated streams whose expected checksum mismatches", async () => {
    // **Validates: Requirements 2.6, 4.4, 4.5, 4.6**
    await fc.assert(
      fc.asyncProperty(
        storeKindArbitrary,
        bytesArbitrary,
        chunkPatternArbitrary,
        assertChecksumMismatchNeverActivates,
      ),
      { numRuns: STORE_RUNS },
    );
  });

  it("keeps generated storage and metadata split outcomes recoverable or quarantined", async () => {
    // **Validates: Requirements 2.6, 4.4, 4.5, 4.6**
    await fc.assert(
      fc.asyncProperty(
        storeKindArbitrary,
        fc.constantFrom<SplitOutcome>("metadata", "activation-marker", "quarantine"),
        bytesArbitrary,
        chunkPatternArbitrary,
        assertSplitOutcome,
      ),
      { numRuns: LIFECYCLE_RUNS },
    );
  });

  it("never sweeps generated content claimed by active metadata or provenance links", async () => {
    // **Validates: Requirements 2.6, 4.4, 4.5, 4.6**
    await fc.assert(
      fc.asyncProperty(
        storeKindArbitrary,
        unequalBytesArbitrary,
        chunkPatternArbitrary,
        async (kind, unequal, pattern) => {
          await assertSweepPreservesClaims(kind, unequal.left, unequal.right, pattern);
        },
      ),
      { numRuns: LIFECYCLE_RUNS },
    );
  });
});
