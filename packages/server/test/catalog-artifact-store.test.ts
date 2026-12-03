import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ArtifactStore } from "../src/catalog/ports";
import {
  InMemoryArtifactStore,
  LocalArtifactStore,
} from "../src/catalog/infrastructure/artifacts";
import {
  createTemporaryTestDirectory,
  type TemporaryTestDirectory,
} from "./support/deterministic";

const STORE_LIMIT = 1_024;
const activeDirectories: TemporaryTestDirectory[] = [];

async function chunks(...values: Uint8Array[]): Promise<AsyncIterable<Uint8Array>> {
  return (async function* (): AsyncGenerator<Uint8Array> {
    for (const value of values) yield value;
  })();
}

async function collect(bytes: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of bytes) {
    parts.push(part);
    size += part.byteLength;
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function localStore(): Promise<{
  readonly store: ArtifactStore;
  readonly directory: TemporaryTestDirectory;
}> {
  const directory = await createTemporaryTestDirectory("btc-artifact-contract");
  activeDirectories.push(directory);
  const webRoot = directory.path("web");
  const dataRoot = directory.path("data");
  await mkdir(webRoot);
  await mkdir(dataRoot);
  const store = await LocalArtifactStore.create({
    root: directory.path("artifact-store"),
    webRoot,
    sqlitePath: join(dataRoot, "catalog.sqlite"),
    maxArtifactBytes: STORE_LIMIT,
  });
  return { store, directory };
}

const adapters = [
  {
    name: "local",
    create: async (): Promise<ArtifactStore> => (await localStore()).store,
  },
  {
    name: "in-memory",
    create: async (): Promise<ArtifactStore> => new InMemoryArtifactStore(STORE_LIMIT),
  },
] as const;

afterEach(async () => {
  await Promise.all(activeDirectories.splice(0).map((directory) => directory.cleanup()));
});

describe.each(adapters)("ArtifactStore contract ($name)", ({ create }) => {
  it("streams, hashes, reads, and reuses equal bytes through one opaque key", async () => {
    const store = await create();
    const first = Uint8Array.from([0, 1, 2]);
    const second = Uint8Array.from([255, 128, 64, 32]);
    const all = Uint8Array.from([...first, ...second]);
    const checksum = sha256(all);

    const stored = await store.put(await chunks(first, new Uint8Array(), second), {
      maxBytes: all.byteLength,
      expectedSha256: checksum,
    });
    const reused = await store.put(await chunks(all), {
      maxBytes: all.byteLength,
      expectedSha256: checksum,
    });
    const opened = await store.open(stored.storeKey);

    expect(stored).toEqual({
      storeKey: `sha256:${checksum}`,
      sha256: checksum,
      byteSize: all.byteLength,
      reused: false,
    });
    expect(reused).toEqual({ ...stored, reused: true });
    expect(stored.storeKey).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(stored.storeKey).not.toMatch(/[\\/]/);
    expect(opened.storeKey).toBe(stored.storeKey);
    expect(opened.sha256).toBe(checksum);
    expect(opened.byteSize).toBe(all.byteLength);
    expect(await collect(opened.bytes)).toEqual(all);
  });

  it("assigns different content different keys without media-type or board assumptions", async () => {
    const store = await create();
    const cadInput = Uint8Array.from([1, 2, 3]);
    const sourceSnapshot = Uint8Array.from([1, 2, 4]);

    const first = await store.put(await chunks(cadInput), { maxBytes: 3 });
    const second = await store.put(await chunks(sourceSnapshot), { maxBytes: 3 });

    expect(first.storeKey).not.toBe(second.storeKey);
    expect(first.sha256).toBe(sha256(cadInput));
    expect(second.sha256).toBe(sha256(sourceSnapshot));
  });

  it("rejects streams over the per-operation byte limit without publishing bytes", async () => {
    const store = await create();
    const payload = Uint8Array.from([1, 2, 3, 4]);

    await expect(store.put(await chunks(payload.subarray(0, 2), payload.subarray(2)), {
      maxBytes: 3,
    })).rejects.toMatchObject({
      code: "artifact_too_large",
      maxBytes: 3,
      observedBytes: 4,
    });
    await expect(store.open(`sha256:${sha256(payload)}`)).rejects.toMatchObject({
      code: "artifact_not_found",
    });
  });

  it("rejects checksum mismatches and traversal-shaped or non-opaque keys", async () => {
    const store = await create();
    const payload = Uint8Array.from([9, 8, 7]);

    await expect(store.put(await chunks(payload), {
      maxBytes: payload.byteLength,
      expectedSha256: "0".repeat(64),
    })).rejects.toMatchObject({
      code: "artifact_checksum_mismatch",
      expectedSha256: "0".repeat(64),
      actualSha256: sha256(payload),
    });

    for (const unsafeKey of [
      "../outside",
      "sha256:../../outside",
      `sha256:${"a".repeat(63)}`,
      `SHA256:${"a".repeat(64)}`,
    ]) {
      await expect(store.open(unsafeKey)).rejects.toMatchObject({ code: "artifact_invalid_store_key" });
    }
  });

  it("rejects a per-operation limit that widens the configured store limit", async () => {
    const store = await create();
    await expect(store.put(await chunks(new Uint8Array()), {
      maxBytes: STORE_LIMIT + 1,
    })).rejects.toMatchObject({ code: "artifact_invalid_expectation" });
  });
});

describe("LocalArtifactStore filesystem safety", () => {
  it("keeps committed bytes at the checksum location and removes private temporary files", async () => {
    const { store, directory } = await localStore();
    const payload = new TextEncoder().encode("generated glb or official source bytes");
    const checksum = sha256(payload);

    const stored = await store.put(await chunks(payload), { maxBytes: payload.byteLength });
    const storedPath = directory.path("artifact-store", "objects", "sha256", checksum.slice(0, 2), checksum);

    expect(stored.storeKey).toBe(`sha256:${checksum}`);
    expect(new Uint8Array(await readFile(storedPath))).toEqual(payload);
    expect(await readdir(directory.path("artifact-store", ".tmp"))).toEqual([]);
  });

  it("rejects artifact roots that overlap the web root or contain SQLite", async () => {
    const directory = await createTemporaryTestDirectory("btc-artifact-roots");
    activeDirectories.push(directory);
    const webRoot = directory.path("web");
    const dataRoot = directory.path("data");
    await mkdir(webRoot);
    await mkdir(dataRoot);

    await expect(LocalArtifactStore.create({
      root: join(webRoot, "artifacts"),
      webRoot,
      sqlitePath: join(dataRoot, "catalog.sqlite"),
      maxArtifactBytes: STORE_LIMIT,
    })).rejects.toMatchObject({ code: "artifact_invalid_configuration" });

    const artifactRoot = directory.path("artifact-with-db");
    await expect(LocalArtifactStore.create({
      root: artifactRoot,
      webRoot,
      sqlitePath: join(artifactRoot, "catalog.sqlite"),
      maxArtifactBytes: STORE_LIMIT,
    })).rejects.toMatchObject({ code: "artifact_invalid_configuration" });
  });

  it("rejects a checksum directory redirected through a symlink or junction", async () => {
    const { store, directory } = await localStore();
    const payload = new TextEncoder().encode("symlink escape probe");
    const checksum = sha256(payload);
    const outside = directory.path("outside");
    await mkdir(outside);
    await symlink(
      outside,
      directory.path("artifact-store", "objects", "sha256", checksum.slice(0, 2)),
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(store.put(await chunks(payload), { maxBytes: payload.byteLength })).rejects.toMatchObject({
      code: "artifact_unsafe_path",
    });
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(directory.path("artifact-store", ".tmp"))).toEqual([]);
  });
});
