import { createHash } from "node:crypto";
import dns from "node:dns";
import dgram from "node:dgram";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import tls from "node:tls";

const DEFAULT_INSTANT = "2026-01-01T00:00:00.000Z";

function epochMilliseconds(value: Date | string | number): number {
  const milliseconds = value instanceof Date
    ? value.getTime()
    : typeof value === "string"
      ? Date.parse(value)
      : value;

  if (!Number.isFinite(milliseconds)) {
    throw new RangeError("The fake clock instant must be a valid finite date");
  }

  return milliseconds;
}

/** Mutable clock for tests. Returned dates are copies and cannot mutate clock state. */
export class FakeClock {
  private milliseconds: number;

  constructor(initial: Date | string | number = DEFAULT_INSTANT) {
    this.milliseconds = epochMilliseconds(initial);
  }

  readonly now = (): Date => new Date(this.milliseconds);

  readonly nowMs = (): number => this.milliseconds;

  readonly nowIso = (): string => this.now().toISOString();

  set(value: Date | string | number): Date {
    this.milliseconds = epochMilliseconds(value);
    return this.now();
  }

  advanceBy(milliseconds: number): Date {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new RangeError("Fake clock advances must be finite and non-negative");
    }

    this.milliseconds += milliseconds;
    return this.now();
  }
}

/** Monotonic IDs with no random or wall-clock input. */
export class DeterministicIdGenerator {
  private nextValue: number;

  constructor(
    private readonly prefix = "id",
    startAt = 1,
  ) {
    if (prefix.length === 0) {
      throw new RangeError("The deterministic ID prefix cannot be empty");
    }
    if (!Number.isSafeInteger(startAt) || startAt < 0) {
      throw new RangeError("The deterministic ID start must be a non-negative safe integer");
    }
    this.nextValue = startAt;
  }

  readonly next = (): string => `${this.prefix}-${this.nextValue++}`;
}

export function createDeterministicIdGenerator(prefix = "id", startAt = 1): () => string {
  return new DeterministicIdGenerator(prefix, startAt).next;
}

export interface TemporaryTestDirectory {
  readonly root: string;
  path(...segments: string[]): string;
  cleanup(): Promise<void>;
}

function validateTemporaryPrefix(prefix: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(prefix)) {
    throw new RangeError("Temporary directory prefixes may contain only letters, numbers, underscores, and hyphens");
  }
}

/** Creates an isolated path under the operating-system temporary directory. */
export async function createTemporaryTestDirectory(prefix = "btc-test"): Promise<TemporaryTestDirectory> {
  validateTemporaryPrefix(prefix);
  const root = await mkdtemp(join(tmpdir(), `${prefix}-`));
  let removed = false;

  return {
    root,
    path(...segments: string[]): string {
      const candidate = resolve(root, ...segments);
      const fromRoot = relative(root, candidate);
      if (fromRoot === "" || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot))) {
        return candidate;
      }
      throw new RangeError("Temporary test paths must remain inside their temporary directory");
    },
    async cleanup(): Promise<void> {
      if (removed) return;
      removed = true;
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Runs a callback with an isolated temporary directory and always removes it. */
export async function withTemporaryTestDirectory<T>(
  prefix: string,
  callback: (directory: TemporaryTestDirectory) => Promise<T> | T,
): Promise<T> {
  const directory = await createTemporaryTestDirectory(prefix);
  try {
    return await callback(directory);
  } finally {
    await directory.cleanup();
  }
}

export function fixtureChecksum(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function fixtureFileChecksum(fixturePath: string): Promise<string> {
  return fixtureChecksum(await readFile(fixturePath));
}

export class FixtureChecksumMismatchError extends Error {
  readonly code = "fixture_checksum_mismatch";

  constructor(
    readonly fixturePath: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`Fixture checksum mismatch: expected ${expected}, received ${actual}`);
    this.name = "FixtureChecksumMismatchError";
  }
}

export async function assertFixtureChecksum(fixturePath: string, expected: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new RangeError("Expected fixture checksums must be lowercase SHA-256 hex strings");
  }

  const actual = await fixtureFileChecksum(fixturePath);
  if (actual !== expected) {
    throw new FixtureChecksumMismatchError(fixturePath, expected, actual);
  }
  return actual;
}

export class NetworkAccessDeniedError extends Error {
  readonly code = "network_access_denied";

  constructor(readonly operation: string) {
    super(`Network access is disabled for deterministic tests (${operation})`);
    this.name = "NetworkAccessDeniedError";
  }
}

export interface DenyAllNetworkGuard {
  restore(): void;
}

type Restorer = () => void;
let activeNetworkGuard: symbol | null = null;

function replaceFunction(target: object, key: string, operation: string, restorers: Restorer[]): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined || typeof descriptor.value !== "function") return;

  Object.defineProperty(target, key, {
    ...descriptor,
    value: () => {
      throw new NetworkAccessDeniedError(operation);
    },
  });
  restorers.push(() => Object.defineProperty(target, key, descriptor));
}

/**
 * Blocks standard Node.js outbound network entry points until restored.
 * Install it explicitly in deterministic suites so existing tests remain unchanged.
 */
export function installDenyAllNetworkGuard(): DenyAllNetworkGuard {
  if (activeNetworkGuard !== null) {
    throw new Error("A deny-all network guard is already active");
  }

  const token = Symbol("deny-all-network-guard");
  const restorers: Restorer[] = [];
  activeNetworkGuard = token;

  try {
    replaceFunction(globalThis, "fetch", "fetch", restorers);
    replaceFunction(http, "request", "http.request", restorers);
    replaceFunction(http, "get", "http.get", restorers);
    replaceFunction(https, "request", "https.request", restorers);
    replaceFunction(https, "get", "https.get", restorers);
    replaceFunction(net, "connect", "net.connect", restorers);
    replaceFunction(net, "createConnection", "net.createConnection", restorers);
    replaceFunction(tls, "connect", "tls.connect", restorers);
    replaceFunction(dgram, "createSocket", "dgram.createSocket", restorers);

    for (const method of [
      "lookup",
      "resolve",
      "resolve4",
      "resolve6",
      "resolveAny",
      "resolveCaa",
      "resolveCname",
      "resolveMx",
      "resolveNaptr",
      "resolveNs",
      "resolvePtr",
      "resolveSoa",
      "resolveSrv",
      "resolveTxt",
      "reverse",
    ]) {
      replaceFunction(dns, method, `dns.${method}`, restorers);
      replaceFunction(dns.promises, method, `dns.promises.${method}`, restorers);
    }
  } catch (error) {
    for (const restore of restorers.reverse()) restore();
    activeNetworkGuard = null;
    throw error;
  }

  let restored = false;
  return {
    restore(): void {
      if (restored) return;
      restored = true;
      for (const restore of restorers.reverse()) restore();
      if (activeNetworkGuard === token) activeNetworkGuard = null;
    },
  };
}
