import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  classifyNodeNetworkError,
  NodeHttpsTransport,
  NodeNetworkError,
} from "../src/catalog/infrastructure/retrieval";

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error("sensitive detail C:\\private\\transport.log"), { code });
}

async function reserveThenCloseLocalPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  });
  return port;
}

describe("Node HTTPS transport diagnostics", () => {
  it.each([
    ["CERT_HAS_EXPIRED", "certificate"],
    ["ECONNREFUSED", "socket"],
    ["ERR_INVALID_IP_ADDRESS", "family"],
    ["ENOTFOUND", "lookup"],
    ["ABORT_ERR", "abort"],
    ["EPROTO", "protocol"],
  ] as const)("classifies %s without retaining the original error text", (code, expectedKind) => {
    const error = classifyNodeNetworkError(codedError(code));

    expect(error).toMatchObject({ kind: expectedKind, nodeCode: code });
    expect(error.message).not.toContain("sensitive detail");
    expect(error.message).not.toContain("private");
  });

  it("reaches a focused pinned port on Node 26 without invoking family auto-selection", async () => {
    const port = await reserveThenCloseLocalPort();
    const transport = new NodeHttpsTransport();

    const failure = await transport.request({
      locator: `https://transport.test:${port}/probe?mode=pinned`,
      hostname: "transport.test",
      address: { address: "127.0.0.1", family: 4 },
      headers: { accept: "text/plain" },
      signal: AbortSignal.timeout(2_000),
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(NodeNetworkError);
    expect(failure).toMatchObject({ kind: "socket", nodeCode: "ECONNREFUSED" });
  });
});
