import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  EcadReceiptSchema,
  EcadRegistrationSchema,
  type EcadModel,
  type EcadReceipt,
  type EcadRegistration,
} from "./ecadModel";
import { addFaceRoots } from "./glbFaceRoots";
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
] as const;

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
        const footprintDir = input.library?.footprintDir ?? process.env.ITC_KICAD_FOOTPRINT_DIR;
        const modelDir = input.library?.modelDir ?? process.env.ITC_KICAD_MODEL_DIR;
        return {
          executablePath: parsed.executable,
          launcherArguments: [],
          vendorRoot: input.vendorRoot,
          libraryDir,
          vendor: { repository: manifest.repository, commit: manifest.commit, license: manifest.license, readerSuite: manifest.reader_suite },
          packages: Object.fromEntries(names.map((name) => [name, pins.get(name)!])),
          scriptSha256,
          library: isDirectory(footprintDir) && isDirectory(modelDir) ? { footprintDir, modelDir } : null,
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

  async build(request: EcadBuildRequest, signal?: AbortSignal): Promise<EcadBuildResult> {
    const started = Date.now();
    const root = await mkdtemp(join(this.options.workRoot ?? tmpdir(), "btc-itc-"));
    const ctx: RunContext = { root, signal, steps: [] };
    const notes: string[] = [];
    try {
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
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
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
      await this.python("ecad-readers/common.py", [prepared.source, readDir], ctx);
      const geometry = await readJson(join(readDir, "geometry.json"), ItcGeometrySchema);
      const target = join(root, "target.glb");
      await writeFile(target, targetGlb);
      const output = join(root, "registration.json");
      await this.python("register-ecad.py", [join(readDir, "ecad.json"), target, output], ctx);
      const registration = await readJson(output, EcadRegistrationSchema);
      return { ok: true, registration, geometry, runtime: this.runtime };
    } catch (error) {
      if (error instanceof EcadStepError) return { ok: false, code: error.code, message: error.message.slice(0, 500) };
      return { ok: false, code: "invalid_output", message: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "registration output was invalid" };
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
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
    script: (typeof ITC_REQUIRED_FILES)[number],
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
      if (process.env.ITC_LIBRARY_CACHE !== undefined) env.ITC_LIBRARY_CACHE = process.env.ITC_LIBRARY_CACHE;
    }
    const outcome = await new Promise<{ exitCode: number | null; stderr: string; timedOut: boolean }>((resolve) => {
      const child = spawn(this.runtime.executablePath, [...this.runtime.launcherArguments, join(this.runtime.libraryDir, script), ...args], {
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
    ctx.steps.push({ script, sha256: this.runtime.scriptSha256[script]!, duration_ms: Date.now() - started });
  }
}
