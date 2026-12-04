import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DISCOVERY_POLICY,
  classifyAsset,
  crawlOfficialDiscovery,
  parseGithubTree,
  type CrawlPage,
} from "../src/catalog/infrastructure/retrieval/adapters/officialDiscovery";
import {
  ECAD_FACE_ROOT_NAMES,
  EcadBuilder,
  addFaceRoots,
  buildEcadModel,
  detectEcadRuntime,
  ecadMemberNames,
  extractZipMembers,
  listZipMembers,
  parseGlb,
  pythonFailure,
  selectEcadDesigns,
  selectGeometryRoute,
  selectRegistrationBindings,
  serializeGlb,
  type EcadRuntime,
  type ItcGeometry,
  type RouteInputs,
} from "../src/catalog/infrastructure/ecad";

const here = dirname(fileURLToPath(import.meta.url));
const scripts = resolve(here, "../scripts");
const vendorRoot = resolve(here, "../vendor/inside-the-circuit");
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

function storedZip(entries: Array<{ name: string; bytes: Uint8Array }>): Uint8Array {
  const table = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (bytes: Uint8Array): number => { let c = 0xffffffff; for (const b of bytes) c = table[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc(entry.bytes), 14);
    local.writeUInt32LE(entry.bytes.length, 18); local.writeUInt32LE(entry.bytes.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc(entry.bytes), 16);
    central.writeUInt32LE(entry.bytes.length, 20); central.writeUInt32LE(entry.bytes.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, Buffer.from(entry.bytes));
    centrals.push(central, name);
    offset += 30 + name.length + entry.bytes.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Uint8Array.from(Buffer.concat([...locals, centralBytes, end]));
}

// ------------------------------------------------------------------ vendored ITC scripts, real runtime

/** Hand-written design in the EAGLE XML subset that the vendored ITC reader supports. */
function eagleFixture(): string {
  const wire = (x1: number, y1: number, x2: number, y2: number): string => `<wire x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" width="0" layer="20"/>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE eagle SYSTEM "eagle.dtd">
<eagle version="9.6.2"><drawing>
<layers><layer number="1" name="Top" color="4" fill="1" visible="yes" active="yes"/><layer number="16" name="Bottom" color="1" fill="1" visible="yes" active="yes"/><layer number="20" name="Dimension" color="15" fill="1" visible="yes" active="yes"/><layer number="21" name="tPlace" color="7" fill="1" visible="yes" active="yes"/></layers>
<board><plain>${wire(0, 0, 20, 0)}${wire(20, 0, 20, 10)}${wire(20, 10, 0, 10)}${wire(0, 10, 0, 0)}<hole x="3" y="3" drill="2.5"/></plain>
<libraries><library name="lib"><packages>
<package name="SOT23"><smd name="1" x="-1" y="0" dx="1" dy="0.6" layer="1"/><smd name="2" x="1" y="0" dx="1" dy="0.6" layer="1"/><wire x1="-1.5" y1="-1" x2="1.5" y2="-1" width="0.1" layer="21"/><wire x1="-1.5" y1="1" x2="1.5" y2="1" width="0.1" layer="21"/></package>
<package name="HDR"><pad name="1" x="0" y="0" drill="1.0" diameter="1.8"/></package>
</packages></library></libraries>
<elements><element name="Q1" library="lib" package="SOT23" value="BC847" x="10" y="5" rot="R90"/><element name="J2" library="lib" package="HDR" value="" x="15" y="8" rot="MR0"/></elements>
<signals><signal name="N$1"><wire x1="1" y1="1" x2="5" y2="1" width="0.2" layer="1"/><via x="8" y="8" extent="1-16" drill="0.3"/></signal></signals>
</board></drawing></eagle>`;
}

const runtime: EcadRuntime | null = await detectEcadRuntime({
  requirementsPath: resolve(scripts, "requirements-ecad.txt"),
  vendorRoot,
  cwd: resolve(here, ".."),
}).catch(() => null);

// Skipped (and reported as skipped) when Python 3.12 packages or the vendored files are not installed on this machine.
describe.skipIf(runtime === null)("vendored Inside the Circuit scripts through the adapter", () => {
  it("builds substrate, selectable regions and face roots from an EAGLE design without inventing thickness or heights", async () => {
    const builder = new EcadBuilder(runtime!, { timeoutMs: 120_000, rasterizer: null });
    const result = await builder.build({ format: "eagle", mainFile: "b.brd", files: [{ name: "b.brd", bytes: enc(eagleFixture()) }] });
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    const { model } = result;
    expect(model.reader.id).toBe("inside-the-circuit/board-library");
    expect(model.board).toMatchObject({ width_mm: 20, length_mm: 10, thickness_mm: null, thickness_source: null });
    expect(model.board.display_thickness_basis).not.toBe("measured");
    const q1 = model.components.find((component) => component.designator === "Q1");
    const j2 = model.components.find((component) => component.designator === "J2");
    expect(q1).toMatchObject({ face: "front", footprint: "SOT23", node_name: "Q1", body_height_mm: null });
    expect(j2).toMatchObject({ face: "rear", node_name: "J2", body_height_mm: null });
    const parsed = parseGlb(result.glb);
    const names = (parsed.json.nodes ?? []).map((node) => node.name);
    expect(names).toEqual(expect.arrayContaining([ECAD_FACE_ROOT_NAMES.front, ECAD_FACE_ROOT_NAMES.rear, "Q1", "J2"]));
    expect(result.receipt.steps.map((step) => step.script)).toEqual(expect.arrayContaining(["ecad-readers/common.py", "build-ecad-base.py", "supplement-ecad-regions.py"]));
  }, 150_000);

  it("rejects EAGLE files that declare XML entities before running any script", async () => {
    const builder = new EcadBuilder(runtime!, { timeoutMs: 60_000, rasterizer: null });
    const hostile = eagleFixture().replace("<eagle", '<!ENTITY a "b"><eagle');
    expect(await builder.build({ format: "eagle", mainFile: "b.brd", files: [{ name: "b.brd", bytes: enc(hostile) }] })).toMatchObject({ ok: false, code: "invalid_design" });
  });

  it("reports a Gerber set without a profile layer instead of guessing an outline", async () => {
    const builder = new EcadBuilder(runtime!, { timeoutMs: 60_000, rasterizer: null });
    const result = await builder.build({ format: "gerber", mainFile: null, files: [{ name: "a.gtl", bytes: enc("%FSLAX46Y46*%\n%MOMM*%\nM02*\n") }] });
    expect(result).toMatchObject({ ok: false, code: "outline_unavailable" });
  });
});

describe("ECAD runtime detection", () => {
  it("names the vendoring command when the vendored files are missing", async () => {
    await expect(detectEcadRuntime({
      requirementsPath: resolve(scripts, "requirements-ecad.txt"), vendorRoot: resolve(here, "does-not-exist"), cwd: resolve(here, ".."),
    })).rejects.toThrow(/vendor-itc\.ps1/u);
  });

  it.skipIf(runtime !== null)("names the install command when the pinned packages are missing", async () => {
    await expect(detectEcadRuntime({
      requirementsPath: resolve(scripts, "requirements-ecad.txt"), vendorRoot, cwd: resolve(here, ".."), configuredPython: "python-that-does-not-exist",
    })).rejects.toThrow(/requirements-ecad\.txt|vendor-itc\.ps1/u);
  });

  it("turns a Python failure into a stable code", () => {
    expect(pythonFailure("build-ecad-base.py", "Traceback...\nValueError: unsupported_curved_outline\n", false)).toMatchObject({ code: "unsupported_curved_outline" });
    expect(pythonFailure("ecad-readers/common.py", "Traceback...\nAssertionError\n", false)).toMatchObject({ code: "common_failed" });
    expect(pythonFailure("x.py", "ModuleNotFoundError: No module named 'OCP'", false)).toMatchObject({ code: "missing_dependency" });
    expect(pythonFailure("x.py", "", true)).toMatchObject({ code: "timeout" });
  });
});

// ------------------------------------------------------------------ output mapping (pure)

function itcGeometry(overrides: Partial<ItcGeometry> = {}): ItcGeometry {
  return {
    sourceFormat: "altium_pcbdoc",
    outline: [[0, 0], [40, 0], [40, 30], [0, 30]],
    cutouts: [],
    drillSlots: [],
    components: [
      { index: 0, designator: "U1", value: "MCU", footprint: "QFN", side: "TOP", center: [10, 10], rotation: 0 },
      { index: 1, designator: "C1", value: null, footprint: "0603", side: "BOTTOM", center: [20, 5], rotation: 90 },
      { index: 2, designator: "R9", value: null, footprint: null, side: "TOP", center: [1, 1], rotation: 0 },
      { index: 3, designator: "R9", value: null, footprint: null, side: "TOP", center: [2, 2], rotation: 0 },
      { index: 4, designator: null, value: null, footprint: null, side: "TOP", center: [3, 3], rotation: 0 },
    ],
    pads: [
      { component: 0, center: [9, 10], size: [1, 2], rotation: 0, hole: 0 },
      { component: 0, center: [11, 10], size: [1, 2], rotation: 0, hole: 0 },
      { component: 1, center: [20, 5], size: [1, 1], rotation: 0, hole: 0.3 },
    ],
    thicknessMm: null,
    thicknessBasis: "not_documented",
    omissions: ["Delivered Altium subset: copper fills are not interpreted."],
    ...overrides,
  } as ItcGeometry;
}

const sha = "a".repeat(64);

describe("ITC output mapping", () => {
  const base = { dimensionEvidence: { displayThicknessMm: 1.6, measuredThicknessMm: null, status: "illustrative" }, limitations: [] as string[] };
  const input = {
    geometry: itcGeometry(),
    readerReport: { reader: "r", format: "altium_pcbdoc", counts: { components: 5, pads: 3 }, omissions: [] },
    base,
    regions: {
      sourceSHA256: sha, outputSHA256: sha, volumes: 1, flatRegions: 1,
      components: [
        { component: 0, designator: "U1", status: "simplified_volume", dimensionEvidence: { heightMm: 1.2, heightBasis: "source_ECAD_extruded_extent" } },
        { component: 1, designator: "C1", status: "flat_selectable_region", dimensionEvidence: { heightMm: null, heightBasis: "unknown_flat_contour" } },
      ],
    },
    local: { status: "unavailable", reason: "installed_library_paths_not_configured", components: [] },
    assembly: null,
    inputs: [{ name: "a.PcbDoc", sha256: sha, bytes: 10 }],
    reader: { id: "inside-the-circuit/board-library", version: "delivered-ecad-readers/1@18c0dda52ce5" },
    nodeByDesignator: new Map([["U1", { nodeName: "U1", face: "front" as const }], ["C1", { nodeName: "C1", face: "rear" as const }]]),
    surfaceArtwork: "pending" as const,
  };

  it("keeps display thickness apart from documented thickness and never invents heights", () => {
    const model = buildEcadModel(input as never);
    expect(model.board).toMatchObject({ width_mm: 40, length_mm: 30, thickness_mm: null, thickness_source: null, display_thickness_mm: 1.6, display_thickness_basis: "illustrative" });
    const u1 = model.components.find((component) => component.designator === "U1")!;
    expect(u1).toMatchObject({ face: "front", node_name: "U1", body_height_mm: 1.2, representation: "documented_volume", extent_source: "pads", footprint_width_mm: 3, footprint_height_mm: 2, pad_count: 2 });
    const c1 = model.components.find((component) => component.designator === "C1")!;
    expect(c1).toMatchObject({ face: "rear", node_name: "C1", body_height_mm: null, representation: "flat_selectable_evidence" });
    expect(model.counts.drills).toBe(1);
    expect(model.unsupported).toEqual(expect.arrayContaining(["surface_artwork", "library_component_bodies"]));
  });

  it("drops components without a designator or with a duplicated one, and says so", () => {
    const model = buildEcadModel(input as never);
    expect(model.components.map((component) => component.designator).sort()).toEqual(["C1", "U1"]);
    expect(model.warnings.map((warning) => warning.code)).toEqual(expect.arrayContaining(["components_without_designator", "duplicate_designators_skipped"]));
  });

  it("uses a documented thickness only when the base report measured it", () => {
    const model = buildEcadModel({ ...input, base: { ...base, dimensionEvidence: { displayThicknessMm: 1.2, measuredThicknessMm: 1.2, status: "native_ECAD_general_thickness" } } } as never);
    expect(model.board).toMatchObject({ thickness_mm: 1.2, thickness_source: "native", display_thickness_basis: "native_ECAD_general_thickness" });
  });

  it("binds only a verified registration, with unique designators and unique target node names", () => {
    const geometry = itcGeometry();
    const names = ["root", "body-a", "body-b", "shared", "shared"];
    const verified = { status: "verified" as const, bindings: [
      { component: 0, node: 1, errorMm: 0.01 },
      { component: 1, nodes: [1, 2], errorMm: 0.02 },
      { component: 2, node: 2, errorMm: 0.02 },
      { component: 3, node: 3, errorMm: 0.02 },
    ] };
    const selection = selectRegistrationBindings(verified, geometry, names);
    expect(selection.bound.map((item) => [item.designator, item.nodeName])).toEqual([["U1", "body-a"]]);
    expect(selection.skipped.map((item) => item.reason)).toEqual(["binding_spans_several_nodes", "duplicate_designator", "duplicate_designator"]);
    expect(selectRegistrationBindings({ ...verified, status: "ambiguous" as const }, geometry, names).bound).toEqual([]);
  });
});

describe("GLB face roots", () => {
  function glbWithComponents(): Uint8Array {
    const json = {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0, 1, 2, 3, 4] }],
      nodes: [
        { name: "substrate" },
        { name: "R1", extras: { designator: "R1" } },
        { name: "J1", extras: { designator: "J1" } },
        { name: "X1", extras: { designator: "X1" } },
        { name: "X1", extras: { designator: "Y1" } },
      ],
      buffers: [{ byteLength: 8 }],
    };
    return serializeGlb({ json, bin: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) });
  }

  it("groups tagged components under their face root and leaves the board and ambiguous nodes outside", () => {
    const faces: Record<string, "front" | "rear" | null> = { R1: "front", J1: "rear", X1: "front", Y1: "front" };
    const result = addFaceRoots(glbWithComponents(), (designator) => faces[designator] ?? null);
    expect(result.components).toEqual([{ designator: "R1", nodeName: "R1", face: "front" }, { designator: "J1", nodeName: "J1", face: "rear" }]);
    expect(result.skipped.map((item) => item.reason).sort()).toEqual(["node_name_missing_or_shared", "node_name_missing_or_shared"]);
    const { json, bin } = parseGlb(result.glb);
    const nodes = json.nodes!;
    const front = nodes.find((node) => node.name === ECAD_FACE_ROOT_NAMES.front)!;
    const rear = nodes.find((node) => node.name === ECAD_FACE_ROOT_NAMES.rear)!;
    expect(front.children!.map((index) => nodes[index]!.name)).toEqual(["R1"]);
    expect(rear.children!.map((index) => nodes[index]!.name)).toEqual(["J1"]);
    const roots = json.scenes![0]!.nodes!.map((index) => nodes[index]!.name);
    expect(roots).toEqual(["substrate", "X1", "X1", ECAD_FACE_ROOT_NAMES.front, ECAD_FACE_ROOT_NAMES.rear]);
    expect(Array.from(bin!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("refuses a GLB that already declares face roots", () => {
    const first = addFaceRoots(glbWithComponents(), () => "front");
    expect(() => addFaceRoots(first.glb, () => "front")).toThrow(/already declares face roots/u);
  });
});

// ------------------------------------------------------------------ archive handling and selection

describe("ECAD archives and design selection", () => {
  const limits = { maxArchiveBytes: 10_000_000, maxTotalBytes: 10_000_000, maxEntries: 100 };
  it("lists and extracts ECAD members with CRC validation and rejects traversal", () => {
    const zip = storedZip([{ name: "hw/board.kicad_pcb", bytes: enc("(kicad_pcb)") }, { name: "hw/readme.txt", bytes: enc("x") }, { name: "g/a.gbr", bytes: enc("%FSLAX24Y24*%") }]);
    expect(ecadMemberNames(listZipMembers(zip, limits))).toEqual(["hw/board.kicad_pcb", "g/a.gbr"]);
    const [member] = extractZipMembers(zip, limits, new Set(["hw/board.kicad_pcb"]));
    expect(new TextDecoder().decode(member!.bytes)).toBe("(kicad_pcb)");
    expect(() => listZipMembers(storedZip([{ name: "../evil.brd", bytes: enc("x") }]), limits)).toThrow(/traversal/u);
  });

  it("prefers KiCad over EAGLE over Gerber over Altium", () => {
    const plans = selectEcadDesigns([
      { name: "a/board.PcbDoc" }, { name: "g/x.gtl" }, { name: "g/x.gko" }, { name: "e/board.brd" }, { name: "k/deep/board.kicad_pcb" }, { name: "k/board.kicad_pcb" },
    ]);
    expect(plans.map((plan) => plan.format)).toEqual(["kicad", "eagle", "gerber", "altium"]);
    expect(plans[0]?.mainFile).toBe("k/board.kicad_pcb");
    expect(selectEcadDesigns([{ name: "e/board.brd", head: enc("not xml") }])).toEqual([]);
  });
});

describe("geometry route selection", () => {
  const plans = selectEcadDesigns([{ name: "board.kicad_pcb" }]);
  const base: RouteInputs = { officialGlb: false, officialStep: false, ecadPlans: [], ecadRuntime: true, documentedSubstrate: null, photo: null };
  const substrate = { widthMm: 50, lengthMm: 40, thicknessMm: null };

  it("follows the priority GLB, STEP, native ECAD, documented substrate, photo", () => {
    expect(selectGeometryRoute({ ...base, officialGlb: true, officialStep: true, ecadPlans: plans, documentedSubstrate: substrate }).route).toBe("official_glb");
    expect(selectGeometryRoute({ ...base, officialStep: true, ecadPlans: plans, documentedSubstrate: substrate }).route).toBe("official_step");
    expect(selectGeometryRoute({ ...base, ecadPlans: plans, documentedSubstrate: substrate }).route).toBe("native_ecad");
    expect(selectGeometryRoute({ ...base, ecadPlans: selectEcadDesigns([{ name: "b.PcbDoc" }]) }).route).toBe("native_ecad");
    expect(selectGeometryRoute({ ...base, documentedSubstrate: substrate }).route).toBe("documented_partial_substrate");
    expect(selectGeometryRoute({ ...base, photo: { registered: true, documentedScale: true } }).route).toBe("photo_registered_flat");
  });

  it("falls through with reasons and ends without a route instead of inventing one", () => {
    const noRuntime = selectGeometryRoute({ ...base, ecadPlans: plans, ecadRuntime: false });
    expect(noRuntime.route).toBeNull();
    expect(noRuntime.skipped).toContainEqual({ route: "native_ecad", reason: "ecad_python_runtime_unavailable" });
    const unscaled = selectGeometryRoute({ ...base, photo: { registered: true, documentedScale: false } });
    expect(unscaled.route).toBeNull();
    expect(unscaled.skipped.at(-1)).toEqual({ route: "photo_registered_flat", reason: "no_documented_scale" });
    expect(selectGeometryRoute(base).skipped.map((item) => item.route)).toEqual(["official_glb", "official_step", "native_ecad", "documented_partial_substrate", "photo_registered_flat"]);
  });
});

// ------------------------------------------------------------------ discovery

describe("ECAD asset discovery", () => {
  const page = (locator: string, body: string, mediaType = "text/html"): CrawlPage => {
    const bytes = enc(body);
    return { locator, mediaType, byteSize: bytes.length, bytes: async () => bytes };
  };

  it("classifies native design files as ecad and keeps archives as zip", () => {
    expect(classifyAsset("https://x.com/hw/board.kicad_pcb")).toBe("ecad");
    expect(classifyAsset("https://x.com/hw/board.BRD")).toBe("ecad");
    expect(classifyAsset("https://x.com/hw/board.PcbDoc")).toBe("ecad");
    expect(classifyAsset("https://x.com/hw/design-files.zip")).toBe("zip");
    expect(classifyAsset("https://x.com/hw/board.step")).toBe("step");
  });

  it("records the license reference of an official repository without fetching it", () => {
    const listing = parseGithubTree(JSON.stringify({ tree: [
      { path: "LICENSE.md", type: "blob" }, { path: "hw/board.kicad_pcb", type: "blob" }, { path: "docs/LICENSE", type: "blob" },
    ] }));
    expect(listing.paths).toEqual(["hw/board.kicad_pcb"]);
    expect(listing.licensePaths).toEqual(["LICENSE.md"]);
  });

  const site: Record<string, { media: string; body: string }> = {
    "https://docs.example.com/hardware/": { media: "text/html", body: `<title>Hardware</title><a href="/hardware/nano-x/">Nano X</a>` },
    "https://docs.example.com/hardware/nano-x/": {
      media: "text/html",
      body: `<title>Nano X</title><h1>Nano X</h1><a href="/files/nano-x-design-files.zip">Design files</a><a href="/files/nano-x-cad.zip">CAD</a>`,
    },
    "https://docs.example.com/files/nano-x-design-files.zip": { media: "application/zip", body: "ecad" },
    "https://docs.example.com/files/nano-x-cad.zip": { media: "application/zip", body: "step" },
  };
  const crawl = (withStep: boolean) => crawlOfficialDiscovery({
    manufacturer: "Example", model: "Example Nano X", variant: null, publisherDomains: ["example.com"], ownerHints: ["example"],
    seeds: [page("https://docs.example.com/hardware/", site["https://docs.example.com/hardware/"]!.body)],
    policy: { ...DEFAULT_DISCOVERY_POLICY },
  }, {
    now: () => Date.now(),
    zipStepMembers: (bytes) => (withStep && new TextDecoder().decode(bytes) === "step" ? ["board.step"] : []),
    zipEcadMembers: (bytes) => (new TextDecoder().decode(bytes) === "ecad" ? ["hw/board.kicad_pcb"] : []),
    fetchPage: async (request) => {
      const entry = site[request.locator];
      return entry === undefined ? null : page(request.locator, entry.body, entry.media);
    },
  }, new AbortController().signal);

  it("keeps an ECAD-only archive as a usable candidate when no STEP exists", async () => {
    const result = await crawl(false);
    const ecad = result.cad.find((asset) => asset.locator.endsWith("design-files.zip"))!;
    expect(ecad).toMatchObject({ fetched: true, usable: true, ecadMembers: ["hw/board.kicad_pcb"] });
    expect(result.cad.find((asset) => asset.locator.endsWith("nano-x-cad.zip"))?.usable).toBe(false);
  });

  it("ranks a STEP archive above a native ECAD archive", async () => {
    const result = await crawl(true);
    expect(result.cad[0]?.locator.endsWith("nano-x-cad.zip")).toBe(true);
    expect(result.cad[0]?.stepMembers).toEqual(["board.step"]);
  });
});
