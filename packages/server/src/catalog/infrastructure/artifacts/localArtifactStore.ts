import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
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

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export interface LocalArtifactStoreOptions {
  /** Dedicated artifact root. Must not overlap the web root or contain the SQLite file. */
  readonly root: string;
  readonly webRoot: string;
  readonly sqlitePath: string;
  readonly maxArtifactBytes: number;
  readonly now?: () => Date;
}

interface PendingMarker {
  readonly storeKey: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly createdAt: string;
  readonly lastFailure: PendingArtifactFailure | null;
}

function pathIsAtOrInside(candidate: string, parent: string): boolean {
  const fromParent = relative(parent, candidate);
  return fromParent === "" || (!fromParent.startsWith("..") && !isAbsolute(fromParent));
}

function invalidConfiguration(message: string, cause?: unknown): ArtifactStoreError {
  return new ArtifactStoreError(
    "artifact_invalid_configuration",
    message,
    cause === undefined ? undefined : { cause },
  );
}

async function canonicalExistingDirectory(path: string, label: string): Promise<string> {
  if (!isAbsolute(path)) throw invalidConfiguration(`${label} must be an absolute path`);
  try {
    const details = await lstat(path);
    if (!details.isDirectory()) throw invalidConfiguration(`${label} must be a directory`);
    return await realpath(path);
  } catch (error) {
    if (error instanceof ArtifactStoreError) throw error;
    throw invalidConfiguration(`${label} must exist and be readable`, error);
  }
}

async function canonicalPlannedFile(path: string, label: string): Promise<string> {
  if (!isAbsolute(path)) throw invalidConfiguration(`${label} must be an absolute path`);
  const parent = await canonicalExistingDirectory(dirname(path), `${label} parent`);
  return resolve(parent, basename(path));
}

async function assertPrivateDirectory(path: string, root: string, label: string): Promise<string> {
  const details = await lstat(path);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new ArtifactStoreError("artifact_unsafe_path", `${label} must be a real private directory`);
  }
  const canonical = await realpath(path);
  if (!pathIsAtOrInside(canonical, root)) {
    throw new ArtifactStoreError("artifact_unsafe_path", `${label} escapes the artifact root`);
  }
  return canonical;
}

async function hashFile(path: string): Promise<{ readonly sha256: string; readonly byteSize: number }> {
  const hash = createHash("sha256");
  let byteSize = 0;
  for await (const chunk of createReadStream(path)) {
    const bytes = chunk as Buffer;
    hash.update(bytes);
    byteSize += bytes.byteLength;
  }
  return { sha256: hash.digest("hex"), byteSize };
}

async function syncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, "r");
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR" && code !== "EBADF") throw error;
  } finally {
    await handle?.close();
  }
}

async function writeAll(
  handle: Awaited<ReturnType<typeof open>>,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const result = await handle.write(bytes, offset, bytes.byteLength - offset);
    if (result.bytesWritten <= 0) throw new Error("Artifact temporary-file write made no progress");
    offset += result.bytesWritten;
  }
}

function parsePendingMarker(value: unknown, expectedSha256: string): PendingMarker {
  if (typeof value !== "object" || value === null) {
    throw new ArtifactStoreError("artifact_integrity_failure", "Pending artifact marker is not an object");
  }
  const marker = value as Partial<PendingMarker>;
  const expectedKey = artifactStoreKey(expectedSha256);
  if (marker.storeKey !== expectedKey || marker.sha256 !== expectedSha256
      || !Number.isSafeInteger(marker.byteSize) || (marker.byteSize ?? -1) < 0
      || typeof marker.createdAt !== "string" || !Number.isFinite(Date.parse(marker.createdAt))) {
    throw new ArtifactStoreError("artifact_integrity_failure", "Pending artifact marker is invalid");
  }
  const failure = marker.lastFailure;
  if (failure !== null && (typeof failure !== "object" || failure === undefined
      || !["metadata", "activation_marker", "sweep"].includes(failure.phase)
      || typeof failure.code !== "string" || failure.code.length === 0
      || typeof failure.occurredAt !== "string" || !Number.isFinite(Date.parse(failure.occurredAt)))) {
    throw new ArtifactStoreError("artifact_integrity_failure", "Pending artifact failure metadata is invalid");
  }
  return marker as PendingMarker;
}

export class LocalArtifactStore implements ArtifactStore {
  private constructor(
    private readonly root: string,
    private readonly temporaryRoot: string,
    private readonly objectRoot: string,
    private readonly pendingRoot: string,
    private readonly quarantineRoot: string,
    private readonly maxArtifactBytes: number,
    private readonly now: () => Date,
  ) {}

  /** Validates and prepares an isolated local content-addressed store. */
  static async create(options: LocalArtifactStoreOptions): Promise<LocalArtifactStore> {
    const maxArtifactBytes = validateArtifactStoreLimit(options.maxArtifactBytes);
    if (!isAbsolute(options.root)) throw invalidConfiguration("Artifact root must be an absolute path");

    await mkdir(options.root, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    const rootDetails = await lstat(options.root);
    if (!rootDetails.isDirectory() || rootDetails.isSymbolicLink()) {
      throw invalidConfiguration("Artifact root must be a real directory, not a symbolic link");
    }

    const root = await realpath(options.root);
    const webRoot = await canonicalExistingDirectory(options.webRoot, "Web root");
    const sqlitePath = await canonicalPlannedFile(options.sqlitePath, "SQLite path");

    if (pathIsAtOrInside(root, webRoot) || pathIsAtOrInside(webRoot, root)) {
      throw invalidConfiguration("Artifact root and web root must not overlap");
    }
    if (pathIsAtOrInside(sqlitePath, root)) {
      throw invalidConfiguration("The SQLite database must remain outside the artifact root");
    }

    const temporaryRoot = join(root, ".tmp");
    const objectRoot = join(root, "objects", "sha256");
    const pendingRoot = join(root, ".pending");
    const quarantineRoot = join(root, "quarantine");
    for (const directory of [temporaryRoot, objectRoot, pendingRoot, quarantineRoot]) {
      await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
      await chmod(directory, PRIVATE_DIRECTORY_MODE);
    }

    return new LocalArtifactStore(
      root,
      await assertPrivateDirectory(temporaryRoot, root, "Artifact temporary root"),
      await assertPrivateDirectory(objectRoot, root, "Artifact object root"),
      await assertPrivateDirectory(pendingRoot, root, "Artifact pending root"),
      await assertPrivateDirectory(quarantineRoot, root, "Artifact quarantine root"),
      maxArtifactBytes,
      options.now ?? (() => new Date()),
    );
  }

  async put(input: AsyncIterable<Uint8Array>, expected: ArtifactExpectation): Promise<StoredArtifact> {
    const expectation = validateArtifactExpectation(expected, this.maxArtifactBytes);
    await assertPrivateDirectory(this.temporaryRoot, this.root, "Artifact temporary root");

    const temporaryPath = join(this.temporaryRoot, `${randomUUID()}.pending`);
    const hash = createHash("sha256");
    let byteSize = 0;
    let handle: Awaited<ReturnType<typeof open>> | undefined;

    try {
      handle = await open(temporaryPath, "wx", PRIVATE_FILE_MODE);
      for await (const chunk of input) {
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError("Artifact streams must yield Uint8Array chunks");
        }
        byteSize += chunk.byteLength;
        if (byteSize > expectation.maxBytes) {
          throw new ArtifactTooLargeError(expectation.maxBytes, byteSize);
        }
        hash.update(chunk);
        await writeAll(handle, chunk);
      }
      await handle.sync();
      await handle.close();
      handle = undefined;

      const sha256 = hash.digest("hex");
      if (expectation.expectedSha256 !== undefined && expectation.expectedSha256 !== sha256) {
        await this.quarantineTemporary(temporaryPath, sha256, "expected_checksum_mismatch");
        throw new ArtifactChecksumMismatchError(expectation.expectedSha256, sha256, byteSize);
      }

      const storeKey = artifactStoreKey(sha256);
      const destinationDirectory = join(this.objectRoot, sha256.slice(0, 2));
      await mkdir(destinationDirectory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
      const canonicalDestinationDirectory = await assertPrivateDirectory(
        destinationDirectory,
        this.root,
        "Artifact checksum directory",
      );
      const destinationPath = join(canonicalDestinationDirectory, sha256);

      try {
        const existing = await lstat(destinationPath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new ArtifactStoreError("artifact_unsafe_path", "Artifact object path is not a regular file");
        }
        const current = await hashFile(destinationPath);
        if (current.sha256 !== sha256 || current.byteSize !== byteSize) {
          throw new ArtifactStoreError("artifact_integrity_failure", "Existing content-addressed bytes failed integrity validation");
        }
        await rm(temporaryPath, { force: true });
        return { storeKey, sha256, byteSize, reused: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      await this.createPendingMarker({
        storeKey,
        sha256,
        byteSize,
        createdAt: this.now().toISOString(),
        lastFailure: null,
      });
      try {
        await rename(temporaryPath, destinationPath);
        await chmod(destinationPath, PRIVATE_FILE_MODE);
        await syncDirectory(canonicalDestinationDirectory);
        return { storeKey, sha256, byteSize, reused: false };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "EPERM") {
          await rm(this.pendingPath(sha256), { force: true }).catch(() => undefined);
          throw error;
        }
        const current = await hashFile(destinationPath);
        if (current.sha256 !== sha256 || current.byteSize !== byteSize) {
          throw new ArtifactStoreError("artifact_integrity_failure", "Concurrent artifact publication produced different bytes", { cause: error });
        }
        await rm(temporaryPath, { force: true });
        return { storeKey, sha256, byteSize, reused: true };
      }
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async open(storeKey: string): Promise<ArtifactRead> {
    const sha256 = checksumFromArtifactStoreKey(storeKey);
    const objectPath = await this.objectPath(sha256);
    const objectSize = (await stat(objectPath)).size;
    const bytes = (async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of createReadStream(objectPath)) yield chunk as Buffer;
    })();
    return { storeKey, sha256, byteSize: objectSize, bytes };
  }

  async verify(storeKey: string, expectedInput: ArtifactIntegrityExpectation): Promise<ArtifactIntegrityResult> {
    const sha256 = checksumFromArtifactStoreKey(storeKey);
    const expected = validateIntegrityExpectation(expectedInput);
    let objectPath: string;
    try {
      objectPath = await this.objectPath(sha256);
    } catch (error) {
      if (error instanceof ArtifactStoreError && error.code === "artifact_not_found") {
        return {
          status: "missing", storeKey, expectedSha256: expected.sha256, actualSha256: null,
          expectedByteSize: expected.byteSize, actualByteSize: null,
        };
      }
      throw error;
    }
    const actual = await hashFile(objectPath);
    const status = sha256 === expected.sha256 && actual.sha256 === expected.sha256
      && actual.byteSize === expected.byteSize ? "valid" : "mismatch";
    return {
      status,
      storeKey,
      expectedSha256: expected.sha256,
      actualSha256: actual.sha256,
      expectedByteSize: expected.byteSize,
      actualByteSize: actual.byteSize,
    };
  }

  async markActive(storeKey: string): Promise<void> {
    const sha256 = checksumFromArtifactStoreKey(storeKey);
    await this.objectPath(sha256);
    await rm(this.pendingPath(sha256), { force: true });
  }

  async quarantine(storeKey: string, reason: string): Promise<void> {
    const sha256 = checksumFromArtifactStoreKey(storeKey);
    if (reason.trim().length === 0) {
      throw new ArtifactStoreError("artifact_invalid_expectation", "Quarantine reason cannot be empty");
    }
    let source: string;
    try {
      source = await this.objectPath(sha256);
    } catch (error) {
      if (error instanceof ArtifactStoreError && error.code === "artifact_not_found") {
        await rm(this.pendingPath(sha256), { force: true });
        return;
      }
      throw error;
    }
    const destinationDirectory = join(this.quarantineRoot, sha256.slice(0, 2));
    await mkdir(destinationDirectory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    const destination = join(destinationDirectory, `${sha256}-${randomUUID()}.bin`);
    await rename(source, destination);
    await chmod(destination, PRIVATE_FILE_MODE);
    await writeFile(`${destination}.json`, JSON.stringify({ storeKey, reason, quarantinedAt: this.now().toISOString() }), {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
      flag: "wx",
    });
    await rm(this.pendingPath(sha256), { force: true });
  }

  async listPending(queryInput: PendingArtifactQuery): Promise<PendingStoredArtifact[]> {
    const query = validatePendingQuery(queryInput);
    const entries = (await readdir(this.pendingRoot)).filter((entry) => /^[0-9a-f]{64}\.json$/.test(entry)).sort();
    const pending: PendingStoredArtifact[] = [];
    for (const entry of entries) {
      const sha256 = entry.slice(0, 64);
      const marker = await this.readPendingMarker(sha256);
      if (Date.parse(marker.createdAt) < Date.parse(query.before)) pending.push(marker);
      if (pending.length === query.limit) break;
    }
    return pending;
  }

  async recordPendingFailure(storeKey: string, failure: PendingArtifactFailure): Promise<void> {
    const sha256 = checksumFromArtifactStoreKey(storeKey);
    const marker = await this.readPendingMarker(sha256);
    const next = { ...marker, lastFailure: failure };
    await writeFile(this.pendingPath(sha256), JSON.stringify(next), {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
      flag: "w",
    });
  }

  async deletePending(storeKey: string): Promise<boolean> {
    const sha256 = checksumFromArtifactStoreKey(storeKey);
    try {
      await this.readPendingMarker(sha256);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    let deleted = false;
    try {
      const objectPath = await this.objectPath(sha256);
      await rm(objectPath);
      deleted = true;
    } catch (error) {
      if (!(error instanceof ArtifactStoreError && error.code === "artifact_not_found")) throw error;
    }
    await rm(this.pendingPath(sha256), { force: true });
    return deleted;
  }

  private pendingPath(sha256: string): string {
    return join(this.pendingRoot, `${sha256}.json`);
  }

  private async createPendingMarker(marker: PendingMarker): Promise<void> {
    try {
      await writeFile(this.pendingPath(marker.sha256), JSON.stringify(marker), {
        encoding: "utf8",
        mode: PRIVATE_FILE_MODE,
        flag: "wx",
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  private async readPendingMarker(sha256: string): Promise<PendingMarker> {
    const text = await readFile(this.pendingPath(sha256), "utf8");
    let value: unknown;
    try {
      value = JSON.parse(text) as unknown;
    } catch (error) {
      throw new ArtifactStoreError("artifact_integrity_failure", "Pending artifact marker is not valid JSON", { cause: error });
    }
    return parsePendingMarker(value, sha256);
  }

  private async objectPath(sha256: string): Promise<string> {
    const checksumDirectory = join(this.objectRoot, sha256.slice(0, 2));
    let canonicalDirectory: string;
    try {
      canonicalDirectory = await assertPrivateDirectory(checksumDirectory, this.root, "Artifact checksum directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ArtifactStoreError("artifact_not_found", "Artifact bytes were not found", { cause: error });
      }
      throw error;
    }
    const objectPath = join(canonicalDirectory, sha256);
    let details;
    try {
      details = await lstat(objectPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ArtifactStoreError("artifact_not_found", "Artifact bytes were not found", { cause: error });
      }
      throw error;
    }
    if (!details.isFile() || details.isSymbolicLink()) {
      throw new ArtifactStoreError("artifact_unsafe_path", "Artifact object is not a regular file");
    }
    const canonicalObject = await realpath(objectPath);
    if (!pathIsAtOrInside(canonicalObject, this.objectRoot)) {
      throw new ArtifactStoreError("artifact_unsafe_path", "Artifact object escapes the artifact root");
    }
    return canonicalObject;
  }

  private async quarantineTemporary(path: string, sha256: string, reason: string): Promise<void> {
    const destinationDirectory = join(this.quarantineRoot, "incoming");
    await mkdir(destinationDirectory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    const destination = join(destinationDirectory, `${sha256}-${randomUUID()}.bin`);
    await rename(path, destination);
    await chmod(destination, PRIVATE_FILE_MODE);
    await writeFile(`${destination}.json`, JSON.stringify({ reason, quarantinedAt: this.now().toISOString() }), {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
      flag: "wx",
    });
  }
}
