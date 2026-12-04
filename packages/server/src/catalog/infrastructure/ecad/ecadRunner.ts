import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  EcadReceiptSchema,
  EcadRegistrationSchema,
  type EcadModel,
  type EcadReceipt,
  type EcadRegistration,
} from "./ecadModel";
import { addFaceRoots, hoistNamedComponents } from "./glbFaceRoots";
import {
  ItcAssemblySchema,
  ItcBaseReportSchema,
  ItcGeometrySchema,
  ItcLocalReportSchema,
  ItcReaderReportSchema,
  ItcRegionsSchema,
  buildEcadModel,
  type ItcAssembly,
  type ItcGeometry,
  type ItcLocalReport,
  type ItcRegions,
} from "./itcOutputs";

export const ECAD_INSTALL_COMMAND = 'py -3.12 -m pip install --requirement "packages/server/scripts/requirements-ecad.txt"' as const;
export const ECAD_VENDOR_COMMAND = "powershell -NoProfile -ExecutionPolicy Bypass -File packages\\server\\scripts\\vendor-itc.ps1" as const;
export const ECAD_READER_ID = "inside-the-circuit/board-library" as const;

/** Vendored files the route needs, relative to `vendor/inside-the-circuit/board-library`. Hashed into every receipt. */
export const ITC_REQUIRED_FILES = [
  "ecad-readers/common.py", "ecad-readers/compose.py", "ecad-readers/altium.py", "ecad-readers/kicad.py",
  "ecad-readers/eagle.py", "ecad-readers/gerber.py", "ecad-readers/excellon.py",
  "build-ecad-base.py", "extract-pcb-presentation.py", "ecad-substrate-artwork.py", "reconstruction-presentation-policy.json",
  "local-ecad-components.py", "kicad-data.py", "package_index.py", "package_compatibility.py", "technical_paths.py",
  "ecad_coordinates.py", "technical-policy.json",
  "supplement-ecad-regions.py", "native-ecad-frame.py", "ecad-geometry.py",
  "register-ecad.py", "physical-registration-policy.json",
  "assemble-local-components.py", "convert-step.py", "cad_face_diagnostics.py",
  "native-package-supplement.py", "physical-recovery.py", "mechanical-dimensions.py",
] as const;

/** Beyond the Circuit wrapper (not vendored): one-PcbDoc ZIP + reader geometry from ITC ecad-geometry.py. */
export const ALTIUM_NATIVE_GEOMETRY_SCRIPT = "btc:altium-native-geometry.py" as const;
const OWN_SCRIPTS: Readonly<Record<string, string>> = {
  [ALTIUM_NATIVE_GEOMETRY_SCRIPT]: resolve(import.meta.dirname, "../../../../scripts/ecad/altium-native-geometry.py"),
};

/** Absolute path of a vendored ITC script or of a Beyond the Circuit wrapper. */
export function ecadScriptPath(libraryDir: string, script: string): string {
  return OWN_SCRIPTS[script] ?? join(libraryDir, script);
}

/** Install commands shown when KiCad is missing (Windows first; the server runs on Windows). */
export const KICAD_INSTALL_COMMAND = "winget install --id KiCad.KiCad -e   (or set BTC_KICAD_CLI to the absolute path of kicad-cli)" as const;
export const PHYSICAL_RECOVERY_INSTALL_COMMAND = 'py -3.12 -m pip install shapely scipy opencv-python-headless "PyMuPDF>=1.23"' as const;

/** Official KiCad 3D package library (ITC technical-policy.json componentLibrary). Library geometry, not manufacturer geometry. */
export const KICAD_PACKAGES3D_BASE_URL = "https://gitlab.com/kicad/libraries/kicad-packages3D/-/raw/10.0/" as const;

export interface KicadRuntime {
  readonly cli: string;
  readonly version: string;
  /** `<install>/share/kicad`, when the CLI path reveals it. */
  readonly share: string | null;
}

/**
 * Finds kicad-cli: BTC_KICAD_CLI / ITC_KICAD_CLI (absolute path), then PATH, then the default Windows install
 * folders. Returns null when none answers `kicad-cli version`.
 */
export function detectKicadRuntime(env: NodeJS.ProcessEnv = process.env): KicadRuntime | null {
  const configured = [env.BTC_KICAD_CLI, env.ITC_KICAD_CLI].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  // Machine-wide installs (Program Files) and per-user installs (%LOCALAPPDATA%\Programs\KiCad).
  const roots = [
    ...[env.ProgramFiles, env["ProgramFiles(x86)"], "C:\\Program Files"].filter((value): value is string => typeof value === "string").map((root) => join(root, "KiCad")),
    ...(typeof env.LOCALAPPDATA === "string" ? [join(env.LOCALAPPDATA, "Programs", "KiCad")] : []),
  ];
  const windows = roots.flatMap((root) => ["10.0", "9.0", "8.0"].map((version) => join(root, version, "bin", "kicad-cli.exe")));
  for (const cli of [...configured, "kicad-cli", ...windows]) {
    if (cli !== "kicad-cli" && !isFile(cli)) continue;
    const probe = spawnSync(cli, ["version"], { encoding: "utf8", windowsHide: true, timeout: 30_000, shell: false });
    if (probe.status !== 0 || probe.error !== undefined) continue;
    const version = probe.stdout.trim().split(/\r?\n/u)[0]?.trim() ?? "unknown";
    const share = cli === "kicad-cli" ? null : resolve(dirname(cli), "../share/kicad");
    return { cli, version, share: share !== null && isDirectory(share) ? share : null };
  }
  return null;
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** A KiCad library folder that actually holds libraries: `*.pretty` (footprints) or `*.3dshapes` (3D models). */
function holdsLibraries(path: string | undefined, suffix: ".pretty" | ".3dshapes"): path is string {
  if (!isDirectory(path)) return false;
  try { return readdirSync(path).some((name) => name.endsWith(suffix) && isDirectory(join(path, name))); } catch { return false; }
}

const VendorManifestSchema = z.object({
  repository: z.string().url(),
  commit: z.string().regex(/^[0-9a-f]{40}$/u),
  license: z.string().min(1),
  reader_suite: z.string().min(1),
});

export interface EcadLibraryPaths {
  /** Installed KiCad `*.pretty` footprint libraries (ITC_KICAD_FOOTPRINT_DIR). */
  readonly footprintDir: string;
  /** Installed KiCad 3D model library (ITC_KICAD_MODEL_DIR). */
  readonly modelDir: string;
}

export interface EcadRuntime {
  readonly executablePath: string;
  readonly launcherArguments: readonly string[];
  /** `vendor/inside-the-circuit`. */
  readonly vendorRoot: string;
  /** `vendor/inside-the-circuit/board-library`: where the scripts run from. */
  readonly libraryDir: string;
  readonly vendor: { readonly repository: string; readonly commit: string; readonly license: string; readonly readerSuite: string };
  /** Exact pinned package versions found, for provenance. */
  readonly packages: Readonly<Record<string, string>>;
  readonly scriptSha256: Readonly<Record<string, string>>;
  /** Local KiCad libraries, or null. Without them no library package body is ever added. */
  readonly library: EcadLibraryPaths | null;
  /** KiCad CLI for native import/export. Null keeps the ITC reader route only. */
  readonly kicad?: KicadRuntime | null;
}

function pinnedRequirements(text: string): Map<string, string> {
  const pins = new Map<string, string>();
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Za-z0-9_.-]+)==([0-9A-Za-z.+!-]+)\s*$/u.exec(line);
    if (match !== null) pins.set(match[1]!, match[2]!);
  }
  return pins;
}

function isDirectory(path: string | undefined): path is string {
  if (path === undefined || path.trim().length === 0) return false;
  try { return statSync(path).isDirectory(); } catch { return false; }
}

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Finds a Python with the pinned packages and checks that the vendored ITC files are present. Fails with the exact
 * command that fixes the missing piece.
 */
export async function detectEcadRuntime(input: {
  readonly requirementsPath: string;
  readonly vendorRoot: string;
  readonly cwd: string;
  readonly configuredPython?: string | undefined;
  readonly library?: { readonly footprintDir?: string | undefined; readonly modelDir?: string | undefined } | undefined;
}): Promise<EcadRuntime> {
  const libraryDir = join(input.vendorRoot, "board-library");
  let manifest: z.infer<typeof VendorManifestSchema>;
  try {
    manifest = VendorManifestSchema.parse(JSON.parse(await readFile(join(input.vendorRoot, "VENDOR.json"), "utf8")));
  } catch {
    throw new Error(`Vendored Inside the Circuit files are missing or VENDOR.json is invalid. Copy them with: ${ECAD_VENDOR_COMMAND}`);
  }
  const scriptSha256: Record<string, string> = {};
  const missing: string[] = [];
  for (const relative of ITC_REQUIRED_FILES) {
    try { scriptSha256[relative] = sha256Of(await readFile(join(libraryDir, relative))); } catch { missing.push(relative); }
  }
  if (missing.length > 0) throw new Error(`Vendored Inside the Circuit files are missing (${missing.slice(0, 4).join(", ")}${missing.length > 4 ? ", ..." : ""}). Copy them with: ${ECAD_VENDOR_COMMAND}`);

  const pins = pinnedRequirements(await readFile(input.requirementsPath, "utf8"));
  if (pins.size === 0) throw new Error("requirements-ecad.txt declares no pinned packages");
  const configured = input.configuredPython?.trim();
  const candidates = configured === undefined || configured.length === 0
    ? [{ command: "py", arguments: ["-3.12"] }, { command: "py", arguments: ["-3"] }, { command: "python", arguments: [] as string[] }, { command: "python3", arguments: [] as string[] }]
    : [{ command: configured, arguments: [] as string[] }];
  const names = [...pins.keys()];
  const probe = [
    "-c",
    `import json,sys; import numpy, PIL.Image, OCP.gp; from importlib.metadata import version; print(json.dumps({'executable':sys.executable,'packages':{n:version(n) for n in ${JSON.stringify(names)}}}))`,
  ];
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, [...candidate.arguments, ...probe], { cwd: input.cwd, encoding: "utf8", windowsHide: true, timeout: 60_000, shell: false });
    if (result.status !== 0 || result.error !== undefined) continue;
    try {
      const parsed = JSON.parse(result.stdout.trim()) as { executable?: unknown; packages?: Record<string, unknown> };
      if (typeof parsed.executable !== "string" || parsed.packages === undefined) continue;
      if (names.every((name) => parsed.packages![name] === pins.get(name))) {
        // KiCad libraries: explicit settings first, then the share folder of the detected KiCad install (ITC kicad-environment).
        const kicad = detectKicadRuntime();
        const footprintDir = input.library?.footprintDir ?? process.env.ITC_KICAD_FOOTPRINT_DIR ?? (kicad?.share == null ? undefined : join(kicad.share, "footprints"));
        const modelDir = input.library?.modelDir ?? process.env.ITC_KICAD_MODEL_DIR ?? (kicad?.share == null ? undefined : join(kicad.share, "3dmodels"));
        return {
          executablePath: parsed.executable,
          launcherArguments: [],
          vendorRoot: input.vendorRoot,
          libraryDir,
          vendor: { repository: manifest.repository, commit: manifest.commit, license: manifest.license, readerSuite: manifest.reader_suite },
          packages: Object.fromEntries(names.map((name) => [name, pins.get(name)!])),
          scriptSha256,
          library: holdsLibraries(footprintDir, ".pretty") && holdsLibraries(modelDir, ".3dshapes") ? { footprintDir, modelDir } : null,
          kicad,
        };
      }
    } catch {
      // Try the next launcher.
    }
  }
  const required = [...pins].map(([name, version]) => `${name}==${version}`).join(", ");
  throw new Error(`Native ECAD geometry needs Python 3.12 with ${required}. Install exactly with: ${ECAD_INSTALL_COMMAND}`);
}

export interface EcadInputFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface EcadBuildRequest {
  readonly format: "kicad" | "eagle" | "gerber" | "altium";
  readonly files: readonly EcadInputFile[];
  readonly mainFile: string | null;
  /**
   * Official PDF documents already retrieved for this board (publisher-linked). Used only as candidate sources of
   * documented package dimensions (ITC mechanical-dimensions); a document must state the exact part, package, pin
   * count and a literal dimension table to contribute anything.
   */
  readonly documents?: ReadonlyArray<{ readonly url: string; readonly bytes: Uint8Array }>;
}

export type EcadBuildResult =
  | {
    readonly ok: true;
    readonly glb: Uint8Array;
    readonly glbSha256: string;
    readonly model: EcadModel;
    readonly receipt: EcadReceipt;
    readonly runtime: EcadRuntime;
    /** Optional steps that failed or were unavailable. The route continued without them. */
    readonly notes: readonly string[];
  }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type EcadRegistrationResult =
  | { readonly ok: true; readonly registration: EcadRegistration; readonly geometry: ItcGeometry; readonly runtime: EcadRuntime }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type SvgRasterizer = (svgPath: string, pngPath: string) => Promise<void>;

export interface EcadBuilderOptions {
  readonly timeoutMs?: number;
  readonly workRoot?: string;
  /** Renders reader SVG to PNG. `undefined` loads `sharp` if installed; `null` disables surface artwork. */
  readonly rasterizer?: SvgRasterizer | null | undefined;
}

class EcadStepError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const MAX_JSON_BYTES = 128 * 1024 * 1024;
const MAX_GLB_BYTES = 256 * 1024 * 1024;
/** ITC maxComponentResourceSearches is 12 per design; a full board references more packages. */
const MAX_LIBRARY_MODEL_SEARCHES = 120;
const MAX_LIBRARY_MODEL_BYTES = 64 * 1024 * 1024;
/** Total time for official-library downloads per design; local and cached models are not counted. */
const MAX_LIBRARY_DOWNLOAD_MS = 120_000;

const nativePoint = z.array(z.number().finite()).min(2);
/** `ecad.json` written by kicad-data.py (kicad-normalized/1); only the fields this route reads. */
const KicadDocumentSchema = z.object({
  geometry: z.object({
    components: z.array(z.object({
      index: z.number().int().nonnegative(),
      designator: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      value: z.string().nullable().optional(),
      footprint: z.string().nullable().optional(),
      side: z.string().nullable().optional(),
      center: nativePoint,
      rotation: z.number().finite().nullable().optional(),
    }).passthrough()).default([]),
    pads: z.array(z.object({
      component: z.number().int().nullable().optional(),
      center: nativePoint,
      size: z.array(z.number().finite()).optional(),
      rotation: z.number().finite().nullable().optional(),
      hole: z.number().finite().nullable().optional(),
    }).passthrough()).default([]),
    models: z.array(z.object({ uri: z.string(), status: z.string(), designator: z.string().nullable().optional() }).passthrough()).default([]),
    outlinePrimitives: z.array(z.unknown()).default([]),
    thicknessMm: z.number().finite().nullable().optional(),
    thicknessBasis: z.string().nullable().optional(),
    exportLayerAudit: z.object({ blocked: z.boolean().optional() }).passthrough().optional(),
  }).passthrough(),
}).passthrough();
type KicadDocument = z.infer<typeof KicadDocumentSchema>;

const PhysicalReportSchema = z.object({
  sourceSHA256: z.string(),
  outputSHA256: z.string(),
  preservedOriginalBinary: z.boolean(),
  bodies: z.array(z.object({
    designator: z.string().nullable().optional(),
    mountingYmm: z.array(z.number().finite()).optional(),
    evidence: z.object({ selectionMethod: z.string().optional(), heightBasis: z.string().optional() }).passthrough().optional(),
  }).passthrough()).default([]),
  pending: z.array(z.unknown()).default([]),
}).passthrough();

/** Points of KiCad Edge.Cuts primitives (start/end/mid/xy, circles by centre and radius). Values arrive as strings. */
function outlinePoints(primitives: readonly unknown[]): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  const pair = (node: unknown): [number, number] | null => {
    if (!Array.isArray(node) || node.length < 3) return null;
    const x = Number(node[1]); const y = Number(node[2]);
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
  };
  const visit = (node: unknown): void => {
    if (!Array.isArray(node) || node.length === 0) return;
    if (node[0] === "gr_circle") {
      const center = pair(node.find((item) => Array.isArray(item) && item[0] === "center"));
      const end = pair(node.find((item) => Array.isArray(item) && item[0] === "end"));
      if (center !== null && end !== null) {
        const radius = Math.hypot(end[0] - center[0], end[1] - center[1]);
        points.push([center[0] - radius, center[1] - radius], [center[0] + radius, center[1] + radius]);
      }
      return;
    }
    for (const item of node) {
      if (Array.isArray(item) && ["start", "end", "mid", "xy"].includes(String(item[0]))) {
        const point = pair(item);
        if (point !== null) points.push(point);
      } else if (Array.isArray(item)) visit(item);
    }
  };
  for (const primitive of primitives) visit(primitive);
  return points;
}

/** kicad-data.py geometry as the reader geometry `buildEcadModel` expects (bounding outline for board size). */
function nativeGeometry(doc: KicadDocument, format: EcadBuildRequest["format"]): ItcGeometry {
  const points = outlinePoints(doc.geometry.outlinePrimitives);
  if (points.length < 2) throw new EcadStepError("no_documented_board_outline", "Edge.Cuts primitives carry no coordinates");
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  return ItcGeometrySchema.parse({
    sourceFormat: format === "kicad" ? "kicad_pcb" : format === "eagle" ? "eagle_xml" : "altium_pcbdoc",
    outline: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
    components: doc.geometry.components.map(({ index, designator, description, value, footprint, side, center, rotation }) => ({ index, designator, description, value, footprint, side, center, rotation })),
    pads: doc.geometry.pads.map(({ component, center, size, rotation, hole }) => ({ component, center, size, rotation, hole })),
    thicknessMm: doc.geometry.thicknessMm ?? null,
    thicknessBasis: doc.geometry.thicknessBasis ?? null,
    omissions: [],
  });
}

function safeRelative(name: string): string {
  const normalized = name.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized) || normalized.split("/").some((part) => part === ".." || part === "")) {
    throw new EcadStepError("unsafe_input_name", `Unsafe ECAD input name: ${name}`);
  }
  return normalized;
}

/** Exit text of a failed Python script as a stable code: `ValueError: some_code` becomes `some_code`. */
export function pythonFailure(step: string, stderr: string, timedOut: boolean): { code: string; message: string } {
  const label = (step.split("/").pop() ?? step).replace(/\.[^.]+$/u, "").replace(/[^A-Za-z0-9]+/gu, "_");
  if (timedOut) return { code: "timeout", message: `${step} exceeded its time limit` };
  if (/ModuleNotFoundError|ImportError/u.test(stderr)) return { code: "missing_dependency", message: stderr.trim().split(/\r?\n/u).at(-1)?.slice(0, 300) ?? "missing dependency" };
  const last = stderr.trim().split(/\r?\n/u).filter((line) => line.trim().length > 0).at(-1) ?? "";
  const match = /^[A-Za-z_.]*(?:Error|Exception|Exit):\s*([a-z0-9_]+)\s*$/u.exec(last);
  return { code: match?.[1] ?? `${label}_failed`, message: (last.length > 0 ? last : `${step} failed`).slice(0, 500) };
}

async function readJson<T>(file: string, schema: z.ZodType<T>): Promise<T> {
  const size = (await stat(file)).size;
  if (size > MAX_JSON_BYTES) throw new EcadStepError("output_too_large", `${basename(file)} exceeds the size limit`);
  return schema.parse(JSON.parse(await readFile(file, "utf8")));
}

async function readBounded(file: string, limit: number): Promise<Uint8Array> {
  const size = (await stat(file)).size;
  if (size > limit) throw new EcadStepError("output_too_large", `${basename(file)} exceeds the size limit`);
  return new Uint8Array(await readFile(file));
}

type SharpFactory = (input: string, options: { density: number; limitInputPixels: number }) => {
  resize(options: { width: number; height: number; fit: string }): { png(): { toFile(path: string): Promise<unknown> } };
};

/** Same settings as the ITC reader pipeline: 300 dpi, fitted inside 2048 px. Null when `sharp` is not installed. */
export async function loadSharpRasterizer(): Promise<SvgRasterizer | null> {
  try {
    const specifier = "sharp";
    const module = (await import(specifier)) as { default?: unknown };
    const sharp = (module.default ?? module) as SharpFactory;
    if (typeof sharp !== "function") return null;
    return async (svgPath, pngPath) => {
      await sharp(svgPath, { density: 300, limitInputPixels: 32_000_000 }).resize({ width: 2048, height: 2048, fit: "inside" }).png().toFile(pngPath);
    };
  } catch {
    return null;
  }
}

interface RunContext {
  readonly root: string;
  readonly signal: AbortSignal | undefined;
  readonly steps: Array<{ script: string; sha256: string; duration_ms: number }>;
}

/** Runs the vendored ITC scripts in a private working directory, one spawned process per script, and validates their output. */
export class EcadBuilder {
  private rasterizer: SvgRasterizer | null | undefined;

  constructor(readonly runtime: EcadRuntime, private readonly options: EcadBuilderOptions = {}) {
    this.rasterizer = options.rasterizer;
  }

  /** `skipNative`: use only the ITC reader route (alternative when a native KiCad export was rejected). */
  async build(request: EcadBuildRequest, signal?: AbortSignal, options: { readonly skipNative?: boolean } = {}): Promise<EcadBuildResult> {
    const started = Date.now();
    const root = await mkdtemp(join(this.options.workRoot ?? tmpdir(), "btc-itc-"));
    const ctx: RunContext = { root, signal, steps: [] };
    const notes: string[] = [];
    try {
      // ITC technical-model: native KiCad import/export with the design's own and library 3D models first.
      // Any failure keeps the ITC reader route below as the alternative.
      if (options.skipNative === true) {
        notes.push("native_kicad_skipped: native export was rejected; ITC reader route used");
      } else if (this.runtime.kicad != null && request.format !== "gerber") {
        try {
          const native = await this.buildNative(request, ctx, started, notes);
          if (native !== null) return native;
        } catch (error) {
          notes.push(`native_kicad_route_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 400));
        }
      } else if (this.runtime.kicad == null) {
        notes.push(`native_kicad_unavailable: install KiCad for volumetric ECAD export (${KICAD_INSTALL_COMMAND})`);
      }
      const prepared = await this.prepareInputs(request, join(root, "in"));
      const readDir = join(root, "read");
      const baseDir = join(root, "base");
      await this.python("ecad-readers/common.py", [prepared.source, readDir], ctx);
      const ecadJson = join(readDir, "ecad.json");
      const geometry = await readJson(join(readDir, "geometry.json"), ItcGeometrySchema);
      const readerReport = await readJson(join(readDir, "reader-report.json"), ItcReaderReportSchema);

      const rasterized = await this.rasterize(readDir);
      if (!rasterized) notes.push("surface_artwork_rasterizer_unavailable: install `sharp` (npm) to texture the board faces");

      await this.python("build-ecad-base.py", [ecadJson, baseDir], ctx);
      const base = await readJson(join(baseDir, "base-report.json"), ItcBaseReportSchema);
      const thickness = String(base.dimensionEvidence.displayThicknessMm);
      const modelGlb = join(baseDir, "model.glb");

      // Optional: compatible installed-library packages. Absent libraries leave an "unavailable" report.
      const localFile = join(baseDir, "local.json");
      let local: ItcLocalReport | null = null;
      try {
        await this.python("local-ecad-components.py", [ecadJson, localFile], ctx, { timeoutMs: this.libraryTimeout(), library: true });
        local = await readJson(localFile, ItcLocalReportSchema);
      } catch (error) {
        notes.push(`local_components_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300));
        await writeFile(localFile, JSON.stringify({ components: [] }));
      }

      let assembly: ItcAssembly | null = null;
      if (this.runtime.library !== null && (local?.matched ?? 0) > 0) {
        try {
          const assembled = join(baseDir, "assembled.glb");
          await this.python("assemble-local-components.py", [modelGlb, localFile, assembled, thickness], ctx, { timeoutMs: this.libraryTimeout(), library: true });
          const receipt = await readJson(join(baseDir, "assembled.components.json"), ItcAssemblySchema);
          const candidate = join(baseDir, receipt.outputFile);
          if (basename(receipt.outputFile) !== receipt.outputFile) throw new EcadStepError("assembly_output_path", "assembly output is outside the workspace");
          const sourceBytes = await readBounded(modelGlb, MAX_GLB_BYTES);
          const candidateBytes = await readBounded(candidate, MAX_GLB_BYTES);
          if (receipt.sourceSHA256 !== sha256Of(sourceBytes) || receipt.outputSHA256 !== sha256Of(candidateBytes)) throw new EcadStepError("assembly_checkpoint_invalid", "assembly checksum mismatch");
          if (receipt.assembled > 0) { await copyFile(candidate, modelGlb); assembly = receipt; }
        } catch (error) {
          notes.push(`library_assembly_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300));
        }
      }

      // Source-dimensional regions and documented volumes; heights are never assigned (ITC supplement-ecad-regions).
      let regions: ItcRegions | null = null;
      let finalGlb = modelGlb;
      try {
        const supplemented = join(baseDir, "supplemented.glb");
        await this.python("supplement-ecad-regions.py", [modelGlb, ecadJson, localFile, supplemented, thickness, "delivered"], ctx);
        const parsed = await readJson(join(baseDir, "supplemented.regions.json"), ItcRegionsSchema);
        const sourceBytes = await readBounded(modelGlb, MAX_GLB_BYTES);
        const outputBytes = await readBounded(supplemented, MAX_GLB_BYTES);
        if (parsed.sourceSHA256 !== sha256Of(sourceBytes) || parsed.outputSHA256 !== sha256Of(outputBytes)) throw new EcadStepError("regions_checkpoint_invalid", "regions checksum mismatch");
        regions = parsed;
        if (parsed.volumes + parsed.flatRegions > 0) finalGlb = supplemented;
      } catch (error) {
        notes.push(`component_regions_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300));
      }

      const faceOf = new Map<string, "front" | "rear" | null>();
      const counts = new Map<string, number>();
      for (const component of geometry.components) if (typeof component.designator === "string") counts.set(component.designator, (counts.get(component.designator) ?? 0) + 1);
      for (const component of geometry.components) {
        if (typeof component.designator !== "string" || counts.get(component.designator) !== 1) continue;
        faceOf.set(component.designator, component.side === "TOP" ? "front" : component.side === "BOTTOM" ? "rear" : null);
      }
      const wrapped = addFaceRoots(await readBounded(finalGlb, MAX_GLB_BYTES), (designator) => faceOf.get(designator) ?? null);
      const artworkStatus = base.sourceArtwork?.status === "applied" ? "applied" as const : base.sourceArtwork?.status === "missing_source_artwork" ? "missing" as const : "pending" as const;
      const version = `${this.runtime.vendor.readerSuite}@${this.runtime.vendor.commit.slice(0, 12)}`;
      const model = buildEcadModel({
        geometry, readerReport, base, regions, local, assembly,
        inputs: prepared.inputs,
        reader: { id: ECAD_READER_ID, version },
        nodeByDesignator: new Map(wrapped.components.map((item) => [item.designator, { nodeName: item.nodeName, face: item.face }])),
        surfaceArtwork: artworkStatus,
      });
      for (const item of wrapped.skipped) notes.push(`component_not_mapped: ${item.designator ?? "?"}:${item.reason}`.slice(0, 200));
      const glbSha256 = sha256Of(wrapped.glb);
      const receipt = EcadReceiptSchema.parse({
        schema_version: "btc-ecad-receipt/2.0",
        reader: { id: ECAD_READER_ID, suite_version: this.runtime.vendor.readerSuite, vendor_commit: this.runtime.vendor.commit },
        input_format: request.format,
        output: { glb_sha256: glbSha256, glb_bytes: wrapped.glb.byteLength },
        steps: ctx.steps,
        duration_ms: Date.now() - started,
      });
      return { ok: true, glb: wrapped.glb, glbSha256, model, receipt, runtime: this.runtime, notes: notes.slice(0, 40) };
    } catch (error) {
      if (error instanceof EcadStepError) return { ok: false, code: error.code, message: error.message.slice(0, 500) };
      return { ok: false, code: "invalid_output", message: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "ECAD output was invalid" };
    } finally {
      // BTC_ECAD_KEEP_WORK=1 keeps the private working folder for diagnosis (never set in normal runs).
      if (process.env.BTC_ECAD_KEEP_WORK === "1") notes.push(`work_dir_kept: ${root}`);
      else await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Runs ITC's own registration (`register-ecad.py`) of the design onto an existing GLB. Returns what the script
   * reports, `verified` or not; the caller decides what a verified registration may be used for.
   */
  async register(request: EcadBuildRequest, targetGlb: Uint8Array, signal?: AbortSignal): Promise<EcadRegistrationResult> {
    const root = await mkdtemp(join(this.options.workRoot ?? tmpdir(), "btc-itc-"));
    const ctx: RunContext = { root, signal, steps: [] };
    try {
      const prepared = await this.prepareInputs(request, join(root, "in"));
      const readDir = join(root, "read");
      let designInput: string;
      if (request.format === "altium") {
        // ITC registers Altium from the native PcbDoc records (ecad-geometry.py on a one-PcbDoc ZIP); a curved outline
        // only contributes vertices as landmarks. The delivered-reader route rejects curved outlines.
        designInput = await this.altiumNativeGeometry(prepared.source, readDir, ctx);
      } else {
        await this.python("ecad-readers/common.py", [prepared.source, readDir], ctx);
        designInput = join(readDir, "ecad.json");
      }
      const geometry = await readJson(join(readDir, "geometry.json"), ItcGeometrySchema);
      const target = join(root, "target.glb");
      await writeFile(target, targetGlb);
      const output = join(root, "registration.json");
      await this.python("register-ecad.py", [designInput, target, output], ctx);
      const registration = await readJson(output, EcadRegistrationSchema);
      return { ok: true, registration, geometry, runtime: this.runtime };
    } catch (error) {
      if (error instanceof EcadStepError) return { ok: false, code: error.code, message: error.message.slice(0, 500) };
      return { ok: false, code: "invalid_output", message: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "registration output was invalid" };
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- native KiCad route (ITC technical-model.mjs)

  /**
   * EAGLE/Altium are imported with `kicad-cli pcb import`; KiCad designs are used as delivered. `kicad-data.py`
   * normalizes the board, keeps archive-local models and receives library models resolved from the installed or
   * official KiCad packages3D library. `kicad-cli pcb export glb` exports the board with every available model.
   * Components still without a body get a compatible library package (native-package-supplement), then a documented
   * volume (physical-recovery, registry dimensions) or, last, a flat selectable region (supplement-ecad-regions).
   */
  private async buildNative(request: EcadBuildRequest, ctx: RunContext, started: number, notes: string[]): Promise<EcadBuildResult | null> {
    const kicad = this.runtime.kicad!;
    const src = join(ctx.root, "src");
    const out = join(ctx.root, "native");
    await mkdir(out, { recursive: true });
    const inputs: Array<{ name: string; sha256: string; bytes: number }> = [];
    for (const file of request.files) {
      const relative = safeRelative(file.name);
      const target = join(src, ...relative.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.bytes);
      inputs.push({ name: relative, sha256: sha256Of(file.bytes), bytes: file.bytes.byteLength });
    }
    const mainName = request.mainFile === null ? (request.files.length === 1 ? request.files[0]!.name : null) : request.mainFile;
    if (mainName === null) throw new EcadStepError("design_file_missing", "No main design file for the native route");
    const main = join(src, ...safeRelative(mainName).split("/"));
    if (request.format === "eagle" && Buffer.from((await readFile(main)).subarray(0, 65_536)).toString("utf8").includes("<!ENTITY")) {
      throw new EcadStepError("invalid_design", "EAGLE XML declares entities");
    }
    const imported = request.format !== "kicad";
    let board = main;
    if (imported) {
      board = join(out, "imported.kicad_pcb");
      await this.kicadTool(kicad, ["pcb", "import", "--format", "auto", "--report-format", "json", "--report-file", join(out, "import-report.json"), "--output", board, main], ctx);
    }
    const normalizeArgs = [board, out, ctx.root, "--reference-source", main, ...(imported ? ["--imported"] : [])];
    await this.python("kicad-data.py", normalizeArgs, ctx);
    let doc = await readJson(join(out, "ecad.json"), KicadDocumentSchema);
    const library = await this.libraryModels(doc, ctx.root, notes);
    if (Object.keys(library).length > 0) {
      const mapFile = join(out, "model-map.json");
      await writeFile(mapFile, JSON.stringify(library));
      await this.python("kicad-data.py", [...normalizeArgs, "--models", mapFile], ctx);
      doc = await readJson(join(out, "ecad.json"), KicadDocumentSchema);
    }
    if (doc.geometry.exportLayerAudit?.blocked === true) throw new EcadStepError("unresolved_electrical_layer_assignment", "The import left electrical records on unresolved layers");
    if (doc.geometry.outlinePrimitives.length === 0) throw new EcadStepError("no_documented_board_outline", "The design has no Edge.Cuts outline");
    const safe = join(out, "safe.kicad_pcb");
    const ecadJson = join(out, "ecad.json");
    const exported = join(out, "native.glb");
    const exportArgs = ["pcb", "export", "glb", "--force", "--no-dnp", "--user-origin", "0x0mm", "--output", exported];
    let layersExported = true;
    try {
      await this.kicadTool(kicad, [...exportArgs, "--cut-vias-in-body", "--include-tracks", "--include-pads", "--include-zones", "--include-silkscreen", "--include-soldermask", safe], ctx);
    } catch (error) {
      layersExported = false;
      notes.push(`native_layer_export_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300));
      await this.kicadTool(kicad, [...exportArgs, safe], ctx);
    }
    let current = exported;
    const available = doc.geometry.models.filter((model) => model.status === "available").length;
    notes.push(`native_kicad_export: ${kicad.version}; ${available}/${doc.geometry.models.length} referenced 3D models available`);

    const thickness = doc.geometry.thicknessMm;
    const localFile = join(out, "local.json");
    let local: ItcLocalReport | null = null;
    let assembly: ItcAssembly | null = null;
    let regions: ItcRegions | null = null;
    let physicalResult: { bodies: Array<{ designator: string; heightMm: number | null; basis: string }>; pending: number } | null = null;
    await writeFile(localFile, JSON.stringify({ components: [] }));
    if (typeof thickness === "number" && thickness > 0) {
      // Compatible installed-library packages for components the export left without a body.
      if (this.runtime.library !== null) {
        try {
          await this.python("local-ecad-components.py", [ecadJson, localFile], ctx, { timeoutMs: this.libraryTimeout(), library: true });
          local = await readJson(localFile, ItcLocalReportSchema);
          if ((local.matched ?? 0) > 0) {
            const parts = join(out, "parts.kicad_pcb");
            const partsGlb = join(out, "parts.glb");
            const assembled = join(out, "assembled.glb");
            await this.python("native-package-supplement.py", ["prepare", safe, localFile, parts], ctx, { timeoutMs: this.libraryTimeout(), library: true });
            await this.kicadTool(kicad, ["pcb", "export", "glb", "--force", "--no-dnp", "--no-board-body", "--user-origin", "0x0mm", "--output", partsGlb, parts], ctx);
            await this.python("native-package-supplement.py", ["merge", current, partsGlb, parts, assembled], ctx, { timeoutMs: this.libraryTimeout(), library: true });
            const receipt = await readJson(join(out, "assembled.components.json"), ItcAssemblySchema);
            const before = await readBounded(current, MAX_GLB_BYTES);
            const after = await readBounded(assembled, MAX_GLB_BYTES);
            if (receipt.sourceSHA256 !== sha256Of(before) || receipt.outputSHA256 !== sha256Of(after)) throw new EcadStepError("assembly_checkpoint_invalid", "native package checksum mismatch");
            if (receipt.assembled > 0) { assembly = receipt; current = assembled; }
          }
        } catch (error) {
          notes.push(`native_library_packages_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300));
          await writeFile(localFile, JSON.stringify({ components: [] }));
        }
      } else {
        notes.push("library_packages_unavailable: KiCad footprint and 3D model libraries were not found");
      }
      // Flat selectable regions (or source-extruded volumes) for components that still have no body.
      try {
        const supplemented = join(out, "supplemented.glb");
        await this.python("supplement-ecad-regions.py", [current, ecadJson, localFile, supplemented, String(thickness), "native"], ctx);
        const parsed = await readJson(join(out, "supplemented.regions.json"), ItcRegionsSchema);
        if (parsed.sourceSHA256 !== sha256Of(await readBounded(current, MAX_GLB_BYTES)) || parsed.outputSHA256 !== sha256Of(await readBounded(supplemented, MAX_GLB_BYTES))) {
          throw new EcadStepError("regions_checkpoint_invalid", "regions checksum mismatch");
        }
        regions = parsed;
        if (parsed.volumes + parsed.flatRegions > 0) current = supplemented;
        // Documented-dimension volumes replace flat regions where the dimension registry has the package.
        if (parsed.flatRegions > 0) {
          try {
            const requestFile = join(out, "physical-request.json");
            const physical = join(out, "physical.glb");
            const dimensions = await this.documentedDimensions(doc, request.documents ?? [], localFile, out, ctx, notes);
            await writeFile(requestFile, JSON.stringify({ directory: ctx.root, base: current, ecad: ecadJson, nativeSource: safe, frame: "native", photo: join(ctx.root, "photo-evidence.json"), dimensions }));
            await this.python("physical-recovery.py", [requestFile, physical], ctx);
            const report = await readJson(join(out, "physical.physical.json"), PhysicalReportSchema);
            if (report.sourceSHA256 !== sha256Of(await readBounded(current, MAX_GLB_BYTES)) || report.outputSHA256 !== sha256Of(await readBounded(physical, MAX_GLB_BYTES)) || report.preservedOriginalBinary !== true) {
              throw new EcadStepError("physical_checkpoint_invalid", "physical recovery checksum mismatch");
            }
            if (report.bodies.length > 0) current = physical;
            physicalResult = {
              bodies: report.bodies.flatMap((body) => {
                if (typeof body.designator !== "string" || body.designator.length === 0) return [];
                const span = body.mountingYmm;
                const height = span !== undefined && span.length === 2 ? Math.abs(span[1]! - span[0]!) : null;
                const basis = `documented_mechanical_dimensions:${body.evidence?.selectionMethod ?? "registry"}${body.evidence?.heightBasis === undefined ? "" : `:${body.evidence.heightBasis}`}`;
                return [{ designator: body.designator, heightMm: height, basis: basis.slice(0, 200) }];
              }),
              pending: report.pending.length,
            };
            notes.push(`documented_volumes: ${report.bodies.length}; pending ${report.pending.length}`);
          } catch (error) {
            const message = error instanceof Error ? error.message : "error";
            notes.push(`documented_volumes_failed: ${message}${/missing_dependency|ModuleNotFound/u.test(message) ? ` (install: ${PHYSICAL_RECOVERY_INSTALL_COMMAND})` : ""}`.slice(0, 400));
          }
        }
      } catch (error) {
        notes.push(`component_regions_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300));
      }
    } else {
      notes.push("native_vertical_frame_unknown: board thickness not documented; no package or region was added");
    }

    // Face roots: native footprint nodes carry their designator as name; region/package nodes carry extras.designator.
    const geometry = nativeGeometry(doc, request.format);
    const faceOf = new Map<string, "front" | "rear" | null>();
    const counts = new Map<string, number>();
    for (const component of geometry.components) if (typeof component.designator === "string") counts.set(component.designator, (counts.get(component.designator) ?? 0) + 1);
    for (const component of geometry.components) {
      if (typeof component.designator !== "string" || counts.get(component.designator) !== 1) continue;
      faceOf.set(component.designator, component.side === "TOP" ? "front" : component.side === "BOTTOM" ? "rear" : null);
    }
    const lifted = hoistNamedComponents(await readBounded(current, MAX_GLB_BYTES), new Set(faceOf.keys()));
    const wrapped = addFaceRoots(lifted.glb, (designator) => faceOf.get(designator) ?? null);
    if (wrapped.components.length === 0) notes.push("native_components_not_selectable: the exported GLB names no component node by designator");
    const version = `${this.runtime.vendor.readerSuite}@${this.runtime.vendor.commit.slice(0, 12)}+kicad-${kicad.version}`;
    const base = {
      dimensionEvidence: {
        displayThicknessMm: typeof thickness === "number" && thickness > 0 ? thickness : 1.6,
        measuredThicknessMm: null,
        status: typeof thickness === "number" && thickness > 0 ? (imported ? "importer_nominal_not_independently_verified" : "source_design_nominal") : "display_default_not_documented",
      },
      limitations: ["Native KiCad export: library and source models are representative packages, not manufacturer measurements."],
    };
    const model = buildEcadModel({
      geometry, readerReport: null, base: ItcBaseReportSchema.parse(base), regions, local, assembly, inputs,
      reader: { id: ECAD_READER_ID, version },
      nodeByDesignator: new Map(wrapped.components.map((item) => [item.designator, { nodeName: item.nodeName, face: item.face }])),
      surfaceArtwork: layersExported ? "applied" : "missing",
      nativeModels: new Set(doc.geometry.models.flatMap((item) => item.status === "available" && typeof item.designator === "string" ? [item.designator] : [])),
      physical: physicalResult,
      nativeExport: { kicadVersion: kicad.version, layersExported, modelsAvailable: available, modelsReferenced: doc.geometry.models.length },
    });
    for (const item of wrapped.skipped.slice(0, 20)) notes.push(`component_not_mapped: ${item.designator ?? "?"}:${item.reason}`.slice(0, 200));
    const glbSha256 = sha256Of(wrapped.glb);
    const receipt = EcadReceiptSchema.parse({
      schema_version: "btc-ecad-receipt/2.0",
      reader: { id: ECAD_READER_ID, suite_version: this.runtime.vendor.readerSuite, vendor_commit: this.runtime.vendor.commit },
      input_format: request.format,
      output: { glb_sha256: glbSha256, glb_bytes: wrapped.glb.byteLength },
      steps: ctx.steps,
      duration_ms: Date.now() - started,
    });
    return { ok: true, glb: wrapped.glb, glbSha256, model, receipt, runtime: this.runtime, notes: notes.slice(0, 40) };
  }

  /**
   * `${KICADn_3DMODEL_DIR}/...` references that kicad-data.py left unresolved, mapped to STEP files inside the
   * workspace: installed library first, then the official packages3D library over HTTPS (cached by member path).
   */
  private async libraryModels(doc: KicadDocument, workspace: string, notes: string[]): Promise<Record<string, string>> {
    const mapping: Record<string, string> = {};
    const wanted: Array<{ uri: string; member: string; target: string }> = [];
    const seen = new Set<string>();
    for (const model of doc.geometry.models) {
      if (model.status === "available" || seen.has(model.uri)) continue;
      seen.add(model.uri);
      const match = /^\$\{KICAD\d+_3DMODEL_DIR\}\/([^?#]+\.(?:step|stp|wrl))$/iu.exec(model.uri);
      if (match === null || match[1]!.split("/").some((part) => part === ".." || part === "")) continue;
      if (wanted.length >= MAX_LIBRARY_MODEL_SEARCHES) break;
      wanted.push({
        uri: model.uri,
        member: match[1]!.replace(/\.wrl$/iu, ".step"),
        target: join(workspace, "m", `${sha256Of(new TextEncoder().encode(model.uri)).slice(0, 24)}.step`),
      });
    }
    if (wanted.length === 0) return mapping;
    await mkdir(join(workspace, "m"), { recursive: true });
    // Pass 1: installed library (fast, no network) for every reference.
    const localRoot = this.runtime.library?.modelDir;
    let fromLocal = 0;
    for (const item of wanted) {
      const local = localRoot === undefined ? null : resolve(localRoot, ...item.member.split("/"));
      if (local === null || !local.startsWith(resolve(localRoot!)) || !isFile(local)) continue;
      await copyFile(local, item.target);
      mapping[item.uri] = item.target;
      fromLocal += 1;
    }
    // Pass 2: official library over HTTPS within one total time budget; whatever arrived before it ends is kept.
    const deadline = Date.now() + MAX_LIBRARY_DOWNLOAD_MS;
    let downloaded = 0;
    let missing = 0;
    let notTried = 0;
    for (const item of wanted) {
      if (mapping[item.uri] !== undefined) continue;
      const remaining = deadline - Date.now();
      const outOfTime = remaining <= 1_000;
      const bytes = await this.officialLibraryModel(item.member, outOfTime ? 0 : Math.min(60_000, remaining));
      if (bytes === null) { if (outOfTime) notTried += 1; else missing += 1; continue; }
      await writeFile(item.target, bytes);
      mapping[item.uri] = item.target;
      downloaded += 1;
    }
    notes.push(`library_models: ${Object.keys(mapping).length}/${wanted.length} resolved (${fromLocal} local, ${downloaded} from ${KICAD_PACKAGES3D_BASE_URL}), ${missing} missing${notTried > 0 ? `, ${notTried} not tried: ${MAX_LIBRARY_DOWNLOAD_MS / 1000} s download budget reached` : ""}`);
    return mapping;
  }

  /** Bounded HTTPS read of one packages3D member from the fixed official library host, with a local cache. */
  private async officialLibraryModel(member: string, timeoutMs: number): Promise<Uint8Array | null> {
    const cacheRoot = join(this.options.workRoot ?? tmpdir(), "kicad-packages3d-cache");
    const cached = join(cacheRoot, ...member.split("/"));
    if (cached.startsWith(resolve(cacheRoot)) && isFile(cached)) {
      const bytes = new Uint8Array(await readFile(cached));
      if (Buffer.from(bytes.subarray(0, 200)).toString("latin1").includes("ISO-10303-21")) return bytes;
    }
    // No time left in the download budget: cache only.
    if (timeoutMs <= 0) return null;
    const url = KICAD_PACKAGES3D_BASE_URL + member.split("/").map(encodeURIComponent).join("/");
    try {
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "BeyondTheCircuit/0.1 (+local educational catalog)" } });
      if (!response.ok || response.body === null) return null;
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > MAX_LIBRARY_MODEL_BYTES) return null;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > MAX_LIBRARY_MODEL_BYTES) return null;
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(Buffer.concat(chunks));
      if (!Buffer.from(bytes.subarray(0, 200)).toString("latin1").includes("ISO-10303-21")) return null;
      await mkdir(dirname(cached), { recursive: true });
      await writeFile(cached, bytes);
      return bytes;
    } catch {
      return null;
    }
  }

  /** kicad-cli in the private workspace, no shell, bounded time and stderr. */
  private async kicadTool(kicad: KicadRuntime, args: readonly string[], ctx: RunContext): Promise<void> {
    const work = join(ctx.root, "w");
    await mkdir(work, { recursive: true });
    const env: Record<string, string> = {};
    for (const key of ["PATH", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME", "HOMEDRIVE", "HOMEPATH", "ProgramFiles", "ProgramData"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    const outcome = await new Promise<{ exitCode: number | null; stderr: string; timedOut: boolean }>((done) => {
      const child = spawn(kicad.cli, [...args], { cwd: work, windowsHide: true, shell: false, stdio: ["ignore", "ignore", "pipe"], env });
      let stderr = "";
      let timedOut = false;
      child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 20_000) stderr += chunk.toString("utf8"); });
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, Math.max(this.options.timeoutMs ?? 180_000, 300_000));
      const abort = (): void => { child.kill(); };
      ctx.signal?.addEventListener("abort", abort, { once: true });
      child.on("error", (error) => { clearTimeout(timer); done({ exitCode: 1, stderr: String(error.message), timedOut }); });
      child.on("close", (exitCode) => { clearTimeout(timer); ctx.signal?.removeEventListener("abort", abort); done({ exitCode, stderr, timedOut }); });
    });
    if (outcome.exitCode !== 0) {
      const last = outcome.stderr.trim().split(/\r?\n/u).filter((line) => line.trim().length > 0).at(-1) ?? "";
      throw new EcadStepError(outcome.timedOut ? "timeout" : "kicad_cli_failed", `kicad-cli ${args.slice(0, 3).join(" ")}: ${last || `exit ${outcome.exitCode}`}`.slice(0, 400));
    }
  }

  /**
   * ITC mechanical-dimensions.mjs without web search: queries for discrete components with an exact part number,
   * pins and mounting that have no compatible library package; documents are the official PDFs of this board.
   * `mechanical-dimensions.py` accepts a value only from a literal dimension table bound to part, package and pins.
   * Returns the dimensions file for physical-recovery.py, or null when nothing could be queried.
   */
  private async documentedDimensions(
    doc: KicadDocument,
    documents: ReadonlyArray<{ readonly url: string; readonly bytes: Uint8Array }>,
    localFile: string,
    out: string,
    ctx: RunContext,
    notes: string[],
  ): Promise<string | null> {
    if (documents.length === 0) { notes.push("documented_dimensions: no official PDF available"); return null; }
    let compatible = new Set<string>();
    try {
      const local = await readJson(localFile, ItcLocalReportSchema);
      compatible = new Set(local.components.filter((row) => ["compatible", "preserved_native", "excluded"].includes(row.status)).map((row) => row.designator ?? ""));
    } catch { /* no library report */ }
    const electrical = /^\s*\d+(?:[.,]\d+)?\s*(?:[pnumkmgµ]?\s*(?:[Ωohmva%fw]|hz|henry|farad)|[pnumkµ]|[rkm](?:\d+)?)\s*$/iu;
    const queries: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const component of doc.geometry.components) {
      const raw = component as Record<string, unknown>;
      const designator = typeof component.designator === "string" ? component.designator : null;
      if (designator === null || compatible.has(designator)) continue;
      const part = [raw.partNumber, component.value].find((value): value is string => typeof value === "string" && value.length >= 3) ?? null;
      if (part === null || !/[a-z]/iu.test(part) || !/\d/u.test(part) || electrical.test(part)) continue;
      const pads = doc.geometry.pads.filter((pad) => pad.component === component.index && String((pad as Record<string, unknown>).pin ?? "").trim().length > 0);
      if (pads.length === 0) continue;
      const plated = pads.map((pad) => (pad as Record<string, unknown>).plated === true);
      const holes = pads.map((pad) => (pad.hole ?? 0) > 0);
      const mounting = plated.every(Boolean) ? "TH" : holes.every((hole) => !hole) ? "SMD" : "unknown";
      const footprint = typeof component.footprint === "string" ? component.footprint.split(":").at(-1) ?? null : null;
      const packages = [...new Set([raw.package, footprint].filter((value): value is string => typeof value === "string" && value.length > 0))];
      const query = { component: component.index, designator, manufacturer: typeof raw.manufacturer === "string" ? raw.manufacturer : null, part, packages, pins: new Set(pads.map((pad) => String((pad as Record<string, unknown>).pin))).size, mounting };
      const key = JSON.stringify([query.part, query.packages, query.pins, query.mounting, query.component]);
      if (!seen.has(key)) { seen.add(key); queries.push(query); }
    }
    if (queries.length === 0) { notes.push("documented_dimensions: no component with an exact part number lacks a body"); return null; }
    const docsDir = join(out, "mechanical-docs");
    await mkdir(docsDir, { recursive: true });
    const sources: Array<Record<string, unknown>> = [];
    for (const document of documents.slice(0, 24)) {
      if (Buffer.from(document.bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") continue;
      const sha = sha256Of(document.bytes);
      const file = join(docsDir, `${sha.slice(0, 24)}.pdf`);
      await writeFile(file, document.bytes);
      sources.push({ url: document.url, sha256: sha, file, authorityBasis: "publisher_link", origins: [{ url: document.url }], license: { status: "undetermined", redistributionAuthorized: false } });
    }
    if (sources.length === 0) { notes.push("documented_dimensions: no official PDF available"); return null; }
    const requestFile = join(out, "mechanical-request.json");
    const output = join(out, "mechanical-dimensions.json");
    await writeFile(requestFile, JSON.stringify({ queries, documents: sources, indexDirectory: join(out, "mechanical-index") }));
    try {
      await this.python("mechanical-dimensions.py", [requestFile, output], ctx, { timeoutMs: this.libraryTimeout() });
      const result = await readJson(output, z.object({ components: z.array(z.object({ status: z.string() }).passthrough()).default([]) }).passthrough());
      notes.push(`documented_dimensions: ${result.components.filter((row) => row.status === "documented_candidate").length}/${queries.length} parts with a documented body table in ${sources.length} official PDF(s)`);
      return output;
    } catch (error) {
      notes.push(`documented_dimensions_failed: ${error instanceof Error ? error.message : "error"}`.slice(0, 300));
      return null;
    }
  }

  /** Packs the PcbDoc into a one-member ZIP and writes `geometry.json` with ITC's native Altium reader. Returns the ZIP. */
  private async altiumNativeGeometry(pcbdoc: string, readDir: string, ctx: RunContext): Promise<string> {
    await this.python(ALTIUM_NATIVE_GEOMETRY_SCRIPT, [pcbdoc, this.runtime.libraryDir, readDir], ctx);
    return join(readDir, "design.zip");
  }

  private libraryTimeout(): number {
    return Math.max(this.options.timeoutMs ?? 180_000, 240_000);
  }

  private async rasterize(readDir: string): Promise<boolean> {
    if (this.rasterizer === undefined) this.rasterizer = await loadSharpRasterizer();
    if (this.rasterizer === null) return false;
    let ok = true;
    for (const side of ["top", "bottom"]) {
      try { await this.rasterizer(join(readDir, `${side}-full.svg`), join(readDir, `${side}-full.png`)); } catch { ok = false; }
    }
    return ok;
  }

  private async prepareInputs(request: EcadBuildRequest, dir: string): Promise<{ source: string; inputs: Array<{ name: string; sha256: string; bytes: number }> }> {
    await mkdir(dir, { recursive: true });
    const inputs = request.files.map((file) => ({ name: safeRelative(file.name), sha256: sha256Of(file.bytes), bytes: file.bytes.byteLength }));
    if (request.format === "gerber") {
      // The ITC Gerber reader reads every regular file next to the profile layer, so the set goes in one flat folder.
      const seen = new Set<string>();
      const profiles: string[] = [];
      for (const file of request.files) {
        const name = basename(safeRelative(file.name));
        if (seen.has(name.toLowerCase())) throw new EcadStepError("input_name_collision", `Two Gerber members share the file name ${name}`);
        seen.add(name.toLowerCase());
        const target = join(dir, name);
        await writeFile(target, file.bytes);
        const head = Buffer.from(file.bytes.subarray(0, 16_384)).toString("latin1");
        if (head.includes("TF.FileFunction,Profile") && !head.trimStart().startsWith("M48")) profiles.push(target);
      }
      if (profiles.length !== 1) {
        throw new EcadStepError("outline_unavailable", profiles.length === 0 ? "No Gerber profile layer (TF.FileFunction,Profile) in the set" : "More than one Gerber profile layer in the set");
      }
      return { source: profiles[0]!, inputs };
    }
    const wanted = request.mainFile === null ? undefined : safeRelative(request.mainFile);
    const file = request.files.find((item) => safeRelative(item.name) === wanted) ?? (request.files.length === 1 ? request.files[0] : undefined);
    if (file === undefined) throw new EcadStepError("design_file_missing", "The design file is not among the provided members");
    if (request.format === "eagle" && Buffer.from(file.bytes.subarray(0, 65_536)).toString("utf8").includes("<!ENTITY")) {
      throw new EcadStepError("invalid_design", "EAGLE XML declares entities");
    }
    const source = join(dir, `design${request.format === "kicad" ? ".kicad_pcb" : request.format === "eagle" ? ".brd" : ".pcbdoc"}`);
    await writeFile(source, file.bytes);
    return { source, inputs };
  }

  private async python(
    script: (typeof ITC_REQUIRED_FILES)[number] | typeof ALTIUM_NATIVE_GEOMETRY_SCRIPT,
    args: readonly string[],
    ctx: RunContext,
    options: { timeoutMs?: number; library?: boolean } = {},
  ): Promise<void> {
    const started = Date.now();
    const work = join(ctx.root, "w");
    await mkdir(work, { recursive: true });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", TEMP: process.env.TEMP ?? tmpdir(),
      PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1",
      ITC_WORK_ROOT: join(ctx.root, "itc-work"),
    };
    if (options.library === true && this.runtime.library !== null) {
      env.ITC_KICAD_FOOTPRINT_DIR = this.runtime.library.footprintDir;
      env.ITC_KICAD_MODEL_DIR = this.runtime.library.modelDir;
      // The footprint index (one SQLite row per installed footprint, invalidated by mtime/size) must outlive the
      // private run folder; otherwise every run re-indexes the whole library and the package search times out.
      env.ITC_LIBRARY_CACHE = process.env.ITC_LIBRARY_CACHE ?? join(this.options.workRoot ?? tmpdir(), "kicad-library-index");
    }
    const outcome = await new Promise<{ exitCode: number | null; stderr: string; timedOut: boolean }>((resolve) => {
      const child = spawn(this.runtime.executablePath, [...this.runtime.launcherArguments, ecadScriptPath(this.runtime.libraryDir, script), ...args], {
        cwd: work, windowsHide: true, shell: false, stdio: ["ignore", "ignore", "pipe"], env,
      });
      let stderr = "";
      let timedOut = false;
      child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 20_000) stderr += chunk.toString("utf8"); });
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, options.timeoutMs ?? this.options.timeoutMs ?? 180_000);
      const abort = (): void => { child.kill(); };
      ctx.signal?.addEventListener("abort", abort, { once: true });
      child.on("error", (error) => { clearTimeout(timer); resolve({ exitCode: 1, stderr: String(error.message), timedOut }); });
      child.on("close", (exitCode) => { clearTimeout(timer); ctx.signal?.removeEventListener("abort", abort); resolve({ exitCode, stderr, timedOut }); });
    });
    if (outcome.exitCode !== 0) {
      const failure = pythonFailure(script, outcome.stderr, outcome.timedOut);
      throw new EcadStepError(failure.code, failure.message);
    }
    const scriptSha = this.runtime.scriptSha256[script] ?? sha256Of(await readFile(ecadScriptPath(this.runtime.libraryDir, script)));
    ctx.steps.push({ script, sha256: scriptSha, duration_ms: Date.now() - started });
  }
}
