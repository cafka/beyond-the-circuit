import { describe, expect, it } from "vitest";
import {
  DEFAULT_DISCOVERY_POLICY,
  classifyAsset,
  crawlOfficialDiscovery,
  extractDiscoveryLinks,
  modelTokens,
  nameCoverage,
  parseGithubLink,
  parseGithubTree,
  variantCompatibility,
  type CrawlFetchRequest,
  type CrawlPage,
  type DiscoveryPolicy,
} from "../src/catalog/infrastructure/retrieval/adapters/officialDiscovery";

const enc = new TextEncoder();
const page = (locator: string, body: string, mediaType = "text/html"): CrawlPage => {
  const bytes = enc.encode(body);
  return { locator, mediaType, byteSize: bytes.byteLength, bytes: async () => bytes };
};

describe("link extraction and classification", () => {
  const base = "https://docs.example.com/hardware/";

  it("finds anchors, srcset, data-href, meta refresh, literal JS redirects and embedded JSON URLs", () => {
    const html = `<html><head>
      <meta http-equiv="refresh" content="0; url=/hardware/board-a/">
      <script type="application/ld+json">{"image":"https:\\/\\/cdn.example.com\\/a.png","contentUrl":"https:\\/\\/docs.example.com\\/static\\/board-a.step"}</script>
      <script id="__NEXT_DATA__" type="application/json">{"file":"/static/board-a-cad.zip"}</script>
      <script>window.location.href = "/hardware/moved/";</script></head>
      <body><a href="/files/board-a-schematics.pdf">Schematics</a>
      <img srcset="data:image/svg+xml;utf8,&lt;svg xmlns='x'&gt;, /img/a-512.jpg 512w, /img/a-998.jpg 998w">
      <button data-href="/files/board-a.step">Download STEP</button></body></html>`;
    const urls = extractDiscoveryLinks(html, base).map((link) => link.url);
    expect(urls).toEqual(expect.arrayContaining([
      "https://docs.example.com/hardware/board-a/",
      "https://docs.example.com/static/board-a.step",
      "https://docs.example.com/static/board-a-cad.zip",
      "https://docs.example.com/hardware/moved/",
      "https://docs.example.com/files/board-a-schematics.pdf",
      "https://docs.example.com/img/a-512.jpg",
      "https://docs.example.com/files/board-a.step",
    ]));
    expect(urls.some((url) => url.includes("svg") || url.includes("%22"))).toBe(false);
  });

  it("classifies asset kinds", () => {
    expect(classifyAsset("https://x.com/a/board.STEP")).toBe("step");
    expect(classifyAsset("https://x.com/a/board-cad.zip")).toBe("zip");
    expect(classifyAsset("https://x.com/a/board-schematics.pdf")).toBe("schematic");
    expect(classifyAsset("https://x.com/a/board-pinout.pdf")).toBe("pinout");
    expect(classifyAsset("https://x.com/a/board-datasheet.pdf")).toBe("datasheet");
    expect(classifyAsset("https://x.com/a/board.jpg")).toBe("image");
    expect(classifyAsset("https://x.com/hardware/board/")).toBe("page");
  });

  it("scores model-name coverage and variant compatibility", () => {
    const tokens = modelTokens("Arduino", "Arduino Nano 33 IoT");
    expect(tokens).toEqual(["nano", "33", "iot"]);
    expect(nameCoverage(tokens, "https://x/hardware/nano-33-iot")).toBe(1);
    expect(nameCoverage(tokens, "Nano 33 BLE")).toBeCloseTo(2 / 3);
    expect(variantCompatibility("without headers", "Board with headers").conflict).toBe(true);
    expect(variantCompatibility("without headers", "Board without headers").matches).toBe(1);
    expect(variantCompatibility("without headers", "Board").conflict).toBe(false);
  });

  it("recognizes official GitHub repos and tree listings", () => {
    expect(parseGithubLink("https://github.com/acme/boards/blob/main/cad/a.step")?.raw)
      .toBe("https://raw.githubusercontent.com/acme/boards/main/cad/a.step");
    expect(parseGithubLink("https://example.com/acme/boards")).toBeNull();
    expect(parseGithubTree(JSON.stringify({ tree: [{ path: "a/b.step", type: "blob" }, { path: "a/c.txt", type: "blob" }], truncated: false })).paths)
      .toEqual(["a/b.step"]);
  });
});

describe("bounded official crawl with a fake fetcher", () => {
  const site: Record<string, { media: string; body: string }> = {
    "https://docs.example.com/hardware/": {
      media: "text/html",
      body: `<title>Hardware</title><a href="/hardware/nano-33-iot/">Nano 33 IoT</a><a href="/hardware/nano-33-ble/">Nano 33 BLE</a><a href="/hardware/uno/">Uno</a>`,
    },
    "https://docs.example.com/hardware/nano-33-iot/": {
      media: "text/html",
      body: `<title>Nano 33 IoT | Docs</title><h1>Nano 33 IoT</h1>
        <a href="https://downloads.example.net/cad/nano-33-iot-with-headers-step.zip">STEP with headers</a>
        <a href="https://downloads.example.net/cad/nano-33-iot-without-headers-step.zip">STEP without headers</a>
        <a href="/datasheets/nano-33-iot-datasheet.pdf">Datasheet</a>`,
    },
    "https://docs.example.com/hardware/nano-33-ble/": { media: "text/html", body: `<title>Nano 33 BLE</title><a href="/x/ble.step">BLE STEP</a>` },
    "https://downloads.example.net/cad/nano-33-iot-with-headers-step.zip": { media: "application/zip", body: "zip:with" },
    "https://downloads.example.net/cad/nano-33-iot-without-headers-step.zip": { media: "application/zip", body: "zip:without" },
    "https://docs.example.com/datasheets/nano-33-iot-datasheet.pdf": { media: "application/pdf", body: "%PDF" },
  };
  const policy: DiscoveryPolicy = { ...DEFAULT_DISCOVERY_POLICY };
  const run = async (overrides: Partial<DiscoveryPolicy> = {}, variant: string | null = "without headers") => {
    const requests: CrawlFetchRequest[] = [];
    let clock = 0;
    const result = await crawlOfficialDiscovery({
      manufacturer: "Example", model: "Example Nano 33 IoT", variant,
      publisherDomains: ["example.com"], ownerHints: ["example"],
      seeds: [page("https://docs.example.com/hardware/", site["https://docs.example.com/hardware/"]!.body)],
      policy: { ...policy, ...overrides },
    }, {
      now: () => (clock += 1),
      zipStepMembers: (bytes) => (new TextDecoder().decode(bytes).startsWith("zip:") ? ["board.step"] : []),
      fetchPage: async (request) => {
        requests.push(request);
        const entry = site[request.locator];
        return entry === undefined ? null : page(request.locator, entry.body, entry.media);
      },
    }, new AbortController().signal);
    return { result, requests };
  };

  it("reaches the product page at depth 2, ignores other models, and prefers the compatible variant", async () => {
    const { result, requests } = await run();
    const fetched = requests.map((request) => request.locator);
    expect(fetched).toContain("https://docs.example.com/hardware/nano-33-iot/");
    expect(fetched).not.toContain("https://docs.example.com/hardware/nano-33-ble/");
    expect(fetched).not.toContain("https://docs.example.com/hardware/uno/");
    expect(result.cad[0]?.locator).toBe("https://downloads.example.net/cad/nano-33-iot-without-headers-step.zip");
    expect(result.cad[0]?.usable).toBe(true);
    expect(result.cad[0]?.stepMembers).toEqual(["board.step"]);
    expect(result.approvedHosts.get("downloads.example.net")).toMatch(/verified official page/);
    expect(result.documents.map((asset) => asset.kind)).toEqual(["datasheet"]);
  });

  it("stops at the configured request and page limits", async () => {
    const limited = await run({ maxCandidatePages: 0 });
    expect(limited.requests).toHaveLength(0);
    expect(limited.result.stats.stoppedBy).toBe("maxCandidatePages");
    const capped = await run({ maxRequests: 2 });
    expect(capped.requests.length).toBeLessThanOrEqual(2);
    expect(capped.result.stats.stoppedBy).toBe("maxRequests");
  });

  it("stops when the run time budget is spent", async () => {
    const { result } = await run({ maxRunMs: 1_000 });
    expect(result.stats.stoppedBy).toBeNull();
    let tick = 0;
    const slow = await crawlOfficialDiscovery({
      manufacturer: "Example", model: "Example Nano 33 IoT", variant: null, publisherDomains: ["example.com"], ownerHints: [],
      seeds: [page("https://docs.example.com/hardware/", site["https://docs.example.com/hardware/"]!.body)],
      policy: { ...policy, maxRunMs: 1_000 },
    }, { now: () => (tick += 2_000), zipStepMembers: () => [], fetchPage: async () => null }, new AbortController().signal);
    expect(slow.stats.stoppedBy).toBe("maxRunMs");
  });
});
