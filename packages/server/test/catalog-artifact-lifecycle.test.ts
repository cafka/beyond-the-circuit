import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactLifecycleCoordinator,
  ArtifactLifecycleError,
} from "../src/catalog/application";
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
  ArtifactIntegrityExpectation,
  ArtifactIntegrityResult,
  ArtifactRead,
  ArtifactStore,
  ArtifactExpectation,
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
const activeDirectories: TemporaryTestDirectory[] = [];
const activeDatabases: TemporaryCatalogDatabase[] = [];

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* (): AsyncGenerator<Uint8Array> { yield bytes; })();
}

function seedAnalysis(database: TemporaryCatalogDatabase): void {
  database.connection.prepare(
    `INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at)
     VALUES ('analysis-1', '1.0', 'rules-1', 'draft', ?)`,
  ).run([CREATED_AT]);
  database.connection.prepare(
    `INSERT INTO provenance(id, analysis_version_id, kind, data_json, created_at)
     VALUES ('provenance-1', 'analysis-1', 'retrieval', '{}', ?)`,
  ).run([CREATED_AT]);
}

async function setupLocal(): Promise<{
  readonly database: TemporaryCatalogDatabase;
  readonly directory: TemporaryTestDirectory;
  readonly store: LocalArtifactStore;
  readonly coordinator: ArtifactLifecycleCoordinator;
}> {
  const database = createTemporaryCatalogDatabase({ prefix: "btc-artifact-lifecycle" });
  activeDatabases.push(database);
  runCatalogMigrations(database.connection);
  seedAnalysis(database);

  const directory = await createTemporaryTestDirectory("btc-artifact-lifecycle-store");
  activeDirectories.push(directory);
  await mkdir(directory.path("web"));
  const store = await LocalArtifactStore.create({
    root: directory.path("artifacts"),
    webRoot: directory.path("web"),
    sqlitePath: database.filename,
    maxArtifactBytes: 4_096,
    now: () => new Date(CREATED_AT),
  });
  const coordinator = new ArtifactLifecycleCoordinator({
    store,
    connection: database.connection,
    maxSweepBatch: 3,
    now: () => new Date(CREATED_AT),
  });
  return { database, directory, store, coordinator };
}

function linkRequest() {
  return {
    schema_version: "1.0",
    id: "artifact-link-1",
    analysis_version_id: "analysis-1",
    role: "geometry_output",
    provenance_id: "provenance-1",
  } as const;
}

class FailOnceActiveMarkerStore implements ArtifactStore {
  private shouldFail = true;

  constructor(private readonly delegate: ArtifactStore) {}

  put(input: AsyncIterable<Uint8Array>, expected: ArtifactExpectation): Promise<StoredArtifact> {
    return this.delegate.put(input, expected);
  }
  open(storeKey: string): Promise<ArtifactRead> { return this.delegate.open(storeKey); }
  verify(storeKey: string, expected: ArtifactIntegrityExpectation): Promise<ArtifactIntegrityResult> {
    return this.delegate.verify(storeKey, expected);
  }
  async markActive(storeKey: string): Promise<void> {
    if (this.shouldFail) {
      this.shouldFail = false;
      throw Object.assign(new Error("simulated marker split"), { code: "simulated_marker_failure" });
    }
    await this.delegate.markActive(storeKey);
  }
  quarantine(storeKey: string, reason: string): Promise<void> {
    return this.delegate.quarantine(storeKey, reason);
  }
  listPending(query: PendingArtifactQuery): Promise<PendingStoredArtifact[]> {
    return this.delegate.listPending(query);
  }
  recordPendingFailure(storeKey: string, failure: PendingArtifactFailure): Promise<void> {
    return this.delegate.recordPendingFailure(storeKey, failure);
  }
  deletePending(storeKey: string): Promise<boolean> { return this.delegate.deletePending(storeKey); }
}

class FailOnceQuarantineStore implements ArtifactStore {
  private mismatchEnabled = false;
  private quarantineShouldFail = true;

  constructor(private readonly delegate: ArtifactStore) {}

  enableMismatch(): void { this.mismatchEnabled = true; }

  put(input: AsyncIterable<Uint8Array>, expected: ArtifactExpectation): Promise<StoredArtifact> {
    return this.delegate.put(input, expected);
  }
  open(storeKey: string): Promise<ArtifactRead> { return this.delegate.open(storeKey); }
  async verify(storeKey: string, expected: ArtifactIntegrityExpectation): Promise<ArtifactIntegrityResult> {
    if (!this.mismatchEnabled) return this.delegate.verify(storeKey, expected);
    return {
      status: "mismatch",
      storeKey,
      expectedSha256: expected.sha256,
      actualSha256: "0".repeat(64),
      expectedByteSize: expected.byteSize,
      actualByteSize: expected.byteSize,
    };
  }
  markActive(storeKey: string): Promise<void> { return this.delegate.markActive(storeKey); }
  async quarantine(storeKey: string, reason: string): Promise<void> {
    if (this.quarantineShouldFail) {
      this.quarantineShouldFail = false;
      throw Object.assign(new Error("simulated quarantine split"), { code: "simulated_quarantine_failure" });
    }
    await this.delegate.quarantine(storeKey, reason);
  }
  listPending(query: PendingArtifactQuery): Promise<PendingStoredArtifact[]> {
    return this.delegate.listPending(query);
  }
  recordPendingFailure(storeKey: string, failure: PendingArtifactFailure): Promise<void> {
    return this.delegate.recordPendingFailure(storeKey, failure);
  }
  deletePending(storeKey: string): Promise<boolean> { return this.delegate.deletePending(storeKey); }
}

afterEach(async () => {
  for (const database of activeDatabases.splice(0)) database.close();
  await Promise.all(activeDirectories.splice(0).map((directory) => directory.cleanup()));
});

describe("ArtifactLifecycleCoordinator", () => {
  it("activates only after re-verification and reuses active bytes with an idempotent provenance link", async () => {
    const { coordinator, database, store } = await setupLocal();
    const bytes = new TextEncoder().encode("verified GLB bytes");
    const request = {
      schemaVersion: "1.0",
      artifactId: "artifact-1",
      mediaType: "model/gltf-binary",
      createdAt: CREATED_AT,
      bytes: stream(bytes),
      expectation: { maxBytes: bytes.byteLength, expectedSha256: sha256(bytes) },
      link: linkRequest(),
    } as const;

    const first = await coordinator.storeAndActivate(request);
    const second = await coordinator.storeAndActivate({ ...request, artifactId: "artifact-unused", bytes: stream(bytes) });
    const recovered = await coordinator.recover("artifact-1", linkRequest());

    expect(first.artifact.state).toBe("active");
    expect(second).toMatchObject({ reusedActiveMetadata: true, artifact: { id: "artifact-1" } });
    expect(recovered.action).toBe("already_active");
    expect(new ArtifactMetadataRepository(database.connection).listLinks("artifact-1")).toHaveLength(1);
    expect(await store.listPending({ before: AFTER_CUTOFF, limit: 3 })).toEqual([]);
  });

  it("retains recoverable pending failure metadata when bytes commit but SQLite metadata conflicts", async () => {
    const { coordinator, database, store } = await setupLocal();
    const metadata = new ArtifactMetadataRepository(database.connection);
    metadata.save({
      schema_version: "1.0",
      id: "conflicting-id",
      sha256: "f".repeat(64),
      byte_size: 1,
      media_type: "application/octet-stream",
      store_key: `sha256:${"f".repeat(64)}`,
      state: "failed",
      created_at: CREATED_AT,
      quarantine_reason: null,
    });
    const bytes = new TextEncoder().encode("orphaned after metadata failure");

    await expect(coordinator.storeAndActivate({
      schemaVersion: "1.0",
      artifactId: "conflicting-id",
      mediaType: "application/octet-stream",
      createdAt: CREATED_AT,
      bytes: stream(bytes),
      expectation: { maxBytes: bytes.byteLength },
    })).rejects.toMatchObject({
      code: "artifact_metadata_partial_failure",
      metadata: { safeState: "unlinked_pending", recoverable: true },
    });

    const pending = await store.listPending({ before: AFTER_CUTOFF, limit: 3 });
    expect(pending).toEqual([expect.objectContaining({
      storeKey: `sha256:${sha256(bytes)}`,
      lastFailure: expect.objectContaining({ phase: "metadata", code: "invalid_aggregate" }),
    })]);

    const swept = await coordinator.sweepUnlinkedPending({ before: AFTER_CUTOFF, limit: 1 });
    expect(swept).toEqual({
      examined: 1,
      deleted: [`sha256:${sha256(bytes)}`],
      preserved: [],
      failed: [],
    });
    await expect(store.open(`sha256:${sha256(bytes)}`)).rejects.toMatchObject({ code: "artifact_not_found" });
  });

  it("recovers an active metadata/pending-marker split idempotently", async () => {
    const database = createTemporaryCatalogDatabase({ prefix: "btc-artifact-marker-split" });
    activeDatabases.push(database);
    runCatalogMigrations(database.connection);
    seedAnalysis(database);
    const delegate = new InMemoryArtifactStore({ maxArtifactBytes: 100, now: () => new Date(CREATED_AT) });
    const store = new FailOnceActiveMarkerStore(delegate);
    const coordinator = new ArtifactLifecycleCoordinator({
      store,
      connection: database.connection,
      maxSweepBatch: 2,
      now: () => new Date(CREATED_AT),
    });
    const bytes = new TextEncoder().encode("marker split");

    await expect(coordinator.storeAndActivate({
      schemaVersion: "1.0",
      artifactId: "artifact-marker-split",
      mediaType: "application/octet-stream",
      createdAt: CREATED_AT,
      bytes: stream(bytes),
      expectation: { maxBytes: bytes.byteLength },
    })).rejects.toMatchObject({
      code: "artifact_marker_partial_failure",
      metadata: { safeState: "active", recoverable: true },
    });
    expect(new ArtifactMetadataRepository(database.connection).getById("artifact-marker-split")?.state).toBe("active");
    expect(await delegate.listPending({ before: AFTER_CUTOFF, limit: 2 })).toHaveLength(1);

    await expect(coordinator.recover("artifact-marker-split")).resolves.toMatchObject({ action: "already_active" });
    expect(await delegate.listPending({ before: AFTER_CUTOFF, limit: 2 })).toEqual([]);
  });

  it("activates pending metadata after a crash and makes repeated recovery idempotent", async () => {
    const { coordinator, database, store } = await setupLocal();
    const bytes = new TextEncoder().encode("committed before process crash");
    const stored = await store.put(stream(bytes), { maxBytes: bytes.byteLength });
    const metadata = new ArtifactMetadataRepository(database.connection);
    metadata.save({
      schema_version: "1.0",
      id: "pending-after-crash",
      sha256: stored.sha256,
      byte_size: stored.byteSize,
      media_type: "application/octet-stream",
      store_key: stored.storeKey,
      state: "pending",
      created_at: CREATED_AT,
      quarantine_reason: null,
    });

    await expect(coordinator.recover("pending-after-crash")).resolves.toMatchObject({
      action: "activated",
      artifact: { state: "active" },
    });
    await expect(coordinator.recover("pending-after-crash")).resolves.toMatchObject({
      action: "already_active",
      artifact: { state: "active" },
    });
    expect(await store.listPending({ before: AFTER_CUTOFF, limit: 3 })).toEqual([]);
  });

  it("retains quarantined metadata when physical quarantine fails and converges on retry", async () => {
    const database = createTemporaryCatalogDatabase({ prefix: "btc-artifact-quarantine-split" });
    activeDatabases.push(database);
    runCatalogMigrations(database.connection);
    seedAnalysis(database);
    const delegate = new InMemoryArtifactStore({ maxArtifactBytes: 100, now: () => new Date(CREATED_AT) });
    const store = new FailOnceQuarantineStore(delegate);
    const coordinator = new ArtifactLifecycleCoordinator({
      store,
      connection: database.connection,
      maxSweepBatch: 2,
      now: () => new Date(CREATED_AT),
    });
    const bytes = new TextEncoder().encode("active before quarantine split");
    const activated = await coordinator.storeAndActivate({
      schemaVersion: "1.0",
      artifactId: "artifact-quarantine-split",
      mediaType: "application/octet-stream",
      createdAt: CREATED_AT,
      bytes: stream(bytes),
      expectation: { maxBytes: bytes.byteLength },
    });
    store.enableMismatch();

    await expect(coordinator.verifyActive(activated.artifact.id)).rejects.toMatchObject({
      code: "artifact_quarantine_partial_failure",
      metadata: { safeState: "quarantined", recoverable: true },
    });
    expect(new ArtifactMetadataRepository(database.connection).getById(activated.artifact.id)).toMatchObject({
      state: "quarantined",
      quarantine_reason: "integrity_checksum_or_size_mismatch",
    });
    await expect(delegate.open(activated.artifact.store_key)).resolves.toMatchObject({
      byteSize: bytes.byteLength,
    });

    await expect(coordinator.recover(activated.artifact.id)).resolves.toMatchObject({
      action: "already_quarantined",
      artifact: { state: "quarantined" },
    });
    await expect(delegate.open(activated.artifact.store_key)).rejects.toMatchObject({
      code: "artifact_not_found",
    });
  });

  it("quarantines changed active bytes and excludes every dependent geometry projection", async () => {
    const { coordinator, database, directory, store } = await setupLocal();
    const bytes = new TextEncoder().encode("original geometry");
    const checksum = sha256(bytes);
    await coordinator.storeAndActivate({
      schemaVersion: "1.0",
      artifactId: "glb-corrupt",
      mediaType: "model/gltf-binary",
      createdAt: CREATED_AT,
      bytes: stream(bytes),
      expectation: { maxBytes: bytes.byteLength },
    });
    database.connection.prepare(
      `INSERT INTO geometry_records(
         id, analysis_version_id, version, cad_status, source_kind, coverage_state,
         active_glb_artifact_id, status, created_at
       ) VALUES ('geometry-corrupt', 'analysis-1', 1, 'usable', 'official_cad', 'complete',
                 'glb-corrupt', 'active', ?)`,
    ).run([CREATED_AT]);
    await writeFile(
      directory.path("artifacts", "objects", "sha256", checksum.slice(0, 2), checksum),
      new TextEncoder().encode("changed geometry"),
    );

    await expect(coordinator.verifyActive("glb-corrupt")).rejects.toMatchObject({
      code: "artifact_integrity_failed",
      metadata: { safeState: "quarantined" },
    });
    expect(new ArtifactMetadataRepository(database.connection).getById("glb-corrupt")).toMatchObject({
      state: "quarantined",
      quarantine_reason: "integrity_checksum_or_size_mismatch",
    });
    expect(database.connection.prepare("SELECT status FROM geometry_records WHERE id = 'geometry-corrupt'").get())
      .toEqual({ status: "excluded" });
    await expect(store.open(`sha256:${checksum}`)).rejects.toMatchObject({ code: "artifact_not_found" });
  });

  it("bounds deterministic sweeps and preserves stale pending bytes whenever metadata is linked", async () => {
    const { coordinator, database, store } = await setupLocal();
    const bytes = new TextEncoder().encode("linked pending bytes");
    const stored = await store.put(stream(bytes), { maxBytes: bytes.byteLength });
    const metadata = new ArtifactMetadataRepository(database.connection);
    metadata.save({
      schema_version: "1.0",
      id: "linked-pending",
      sha256: stored.sha256,
      byte_size: stored.byteSize,
      media_type: "application/octet-stream",
      store_key: stored.storeKey,
      state: "pending",
      created_at: CREATED_AT,
      quarantine_reason: null,
    });
    metadata.addLink({ ...linkRequest(), artifact_id: "linked-pending" });

    await expect(coordinator.sweepUnlinkedPending({ before: AFTER_CUTOFF, limit: 4 }))
      .rejects.toBeInstanceOf(ArtifactLifecycleError);
    const swept = await coordinator.sweepUnlinkedPending({ before: AFTER_CUTOFF, limit: 3 });

    expect(swept).toEqual({ examined: 1, deleted: [], preserved: [stored.storeKey], failed: [] });
    expect(metadata.getById("linked-pending")?.state).toBe("pending");
    await expect(store.open(stored.storeKey)).resolves.toMatchObject({ byteSize: bytes.byteLength });
  });

  it("examines and deletes no more than the requested sweep batch", async () => {
    const { coordinator, store } = await setupLocal();
    const storeKeys: string[] = [];
    for (const label of ["orphan-a", "orphan-b", "orphan-c", "orphan-d"]) {
      const bytes = new TextEncoder().encode(label);
      storeKeys.push((await store.put(stream(bytes), { maxBytes: bytes.byteLength })).storeKey);
    }

    const first = await coordinator.sweepUnlinkedPending({ before: AFTER_CUTOFF, limit: 2 });
    expect(first.examined).toBe(2);
    expect(first.deleted).toHaveLength(2);
    expect(first.preserved).toEqual([]);
    expect(first.failed).toEqual([]);
    expect(await store.listPending({ before: AFTER_CUTOFF, limit: 3 })).toHaveLength(2);

    const second = await coordinator.sweepUnlinkedPending({ before: AFTER_CUTOFF, limit: 3 });
    expect(second.examined).toBe(2);
    expect(second.deleted).toHaveLength(2);
    expect(new Set([...first.deleted, ...second.deleted])).toEqual(new Set(storeKeys));
    expect(await store.listPending({ before: AFTER_CUTOFF, limit: 3 })).toEqual([]);
  });

  it("marks pending metadata failed when recovery finds no bytes", async () => {
    const { coordinator, database, store } = await setupLocal();
    const bytes = new TextEncoder().encode("missing before recovery");
    const stored = await store.put(stream(bytes), { maxBytes: bytes.byteLength });
    const metadata = new ArtifactMetadataRepository(database.connection);
    metadata.save({
      schema_version: "1.0",
      id: "missing-pending",
      sha256: stored.sha256,
      byte_size: stored.byteSize,
      media_type: "application/octet-stream",
      store_key: stored.storeKey,
      state: "pending",
      created_at: CREATED_AT,
      quarantine_reason: null,
    });
    await store.deletePending(stored.storeKey);

    await expect(coordinator.recover("missing-pending")).resolves.toMatchObject({ action: "failed_missing" });
    expect(metadata.getById("missing-pending")?.state).toBe("failed");
  });
});
