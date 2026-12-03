import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { describe, expect, it } from "vitest";
import {
  assertFixtureChecksum,
  createDeterministicIdGenerator,
  createTemporaryTestDirectory,
  DeterministicIdGenerator,
  FakeClock,
  fixtureChecksum,
  fixtureFileChecksum,
  FixtureChecksumMismatchError,
  installDenyAllNetworkGuard,
  NetworkAccessDeniedError,
  withTemporaryTestDirectory,
} from "./support/deterministic";

describe("deterministic test clock and IDs", () => {
  it("advances only when requested and returns defensive Date copies", () => {
    const clock = new FakeClock("2026-02-03T04:05:06.000Z");

    const first = clock.now();
    first.setUTCFullYear(2030);

    expect(clock.nowIso()).toBe("2026-02-03T04:05:06.000Z");
    expect(clock.advanceBy(250).toISOString()).toBe("2026-02-03T04:05:06.250Z");
    expect(clock.nowMs()).toBe(Date.parse("2026-02-03T04:05:06.250Z"));
    expect(clock.set(0).toISOString()).toBe("1970-01-01T00:00:00.000Z");
    expect(() => clock.advanceBy(-1)).toThrow(RangeError);
  });

  it("generates repeatable monotonic IDs without random or time input", () => {
    const first = new DeterministicIdGenerator("analysis", 7);
    const second = createDeterministicIdGenerator("analysis", 7);

    expect([first.next(), first.next(), second(), second()]).toEqual([
      "analysis-7",
      "analysis-8",
      "analysis-7",
      "analysis-8",
    ]);
    expect(() => new DeterministicIdGenerator("", 0)).toThrow(RangeError);
    expect(() => new DeterministicIdGenerator("id", -1)).toThrow(RangeError);
  });
});

describe("temporary paths and fixture checksums", () => {
  it("keeps derived paths inside the temporary root and cleans up idempotently", async () => {
    const directory = await createTemporaryTestDirectory("btc-catalog");
    const root = directory.root;
    const fixturePath = directory.path("fixtures", "board.json");

    expect(fixturePath.startsWith(root)).toBe(true);
    expect(() => directory.path("..", "outside.json")).toThrow(RangeError);

    await directory.cleanup();
    await directory.cleanup();
    expect(existsSync(root)).toBe(false);
  });

  it("always removes temporary directories when the callback fails", async () => {
    let root = "";

    await expect(withTemporaryTestDirectory("btc-failure", (directory) => {
      root = directory.root;
      throw new Error("expected test failure");
    })).rejects.toThrow("expected test failure");

    expect(existsSync(root)).toBe(false);
  });

  it("computes and verifies SHA-256 from fixture bytes and files", async () => {
    await withTemporaryTestDirectory("btc-checksum", async (directory) => {
      const fixturePath = directory.path("fixture.txt");
      await writeFile(fixturePath, "abc");
      const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

      expect(fixtureChecksum("abc")).toBe(expected);
      expect(await fixtureFileChecksum(fixturePath)).toBe(expected);
      await expect(assertFixtureChecksum(fixturePath, expected)).resolves.toBe(expected);
      await expect(assertFixtureChecksum(fixturePath, "0".repeat(64))).rejects.toMatchObject({
        code: "fixture_checksum_mismatch",
        expected: "0".repeat(64),
        actual: expected,
      } satisfies Partial<FixtureChecksumMismatchError>);
      await expect(assertFixtureChecksum(fixturePath, "invalid")).rejects.toThrow(RangeError);
    });
  });
});

describe("deny-all network guard", () => {
  it("blocks standard outbound entry points and restores them without making requests", () => {
    const originalFetch = globalThis.fetch;
    const originalHttpGet = http.get;
    const originalNetConnect = net.connect;
    const guard = installDenyAllNetworkGuard();

    try {
      expect(() => fetch("https://example.invalid")).toThrowError(NetworkAccessDeniedError);
      expect(() => http.get("http://example.invalid")).toThrowError(NetworkAccessDeniedError);
      expect(() => net.connect(443, "example.invalid")).toThrowError(NetworkAccessDeniedError);
      expect(() => installDenyAllNetworkGuard()).toThrow("already active");
    } finally {
      guard.restore();
      guard.restore();
    }

    expect(globalThis.fetch).toBe(originalFetch);
    expect(http.get).toBe(originalHttpGet);
    expect(net.connect).toBe(originalNetConnect);
  });
});
