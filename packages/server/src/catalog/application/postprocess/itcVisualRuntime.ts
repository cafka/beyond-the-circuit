import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ECAD_VENDOR_COMMAND, pythonFailure } from "../../infrastructure/ecad";

/**
 * Vendored Inside the Circuit visual-enrichment files (see vendor/inside-the-circuit/NOTICE.md). Paths are relative to
 * `vendor/inside-the-circuit`. Every file is hashed into the stage provenance.
 */
export const ITC_VISUAL_REQUIRED_FILES = [
  "board-library/extract-graphics-source.py",
  "board-library/extract-surface-markings.py",
  "board-library/verify-graphics-frame.py",
  "board-library/prepare-board-surfaces.py",
  "board-library/prepare-physical-details.py",
  "board-library/register-named-ecad.py",
  "board-library/register-ecad.py",
  "board-library/ecad-geometry.py",
  "board-library/extract-pcb-presentation.py",
  "board-library/native-ecad-appearance.py",
  "board-library/native-ecad-frame.py",
  "board-library/ecad-readers/common.py",
  "board-library/physical-registration-policy.json",
  "board-library/enrichment-policy.json",
  "board-library/material-policy.json",
  "board-library/material-library.json",
  "board-library/visual-profile.json",
  "board-library/source-visual-finish.mjs",
  "board-library/glb.mjs",
  "cad-viewer/metal-profile.json",
  "cad-viewer/metal-polished-profile.json",
  "shims/catalog-classify-materials.mjs",
] as const;
export type ItcVisualFile = (typeof ITC_VISUAL_REQUIRED_FILES)[number];

export const ITC_VISUAL_SUITE = "itc-visual-enrichment/1" as const;

const VendorSchema = z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/u), license: z.string().min(1) });

export interface ItcVisualRuntime {
  readonly executablePath: string;
  readonly launcherArguments: readonly string[];
  readonly vendorRoot: string;
  /** Beyond the Circuit STEP converter: the same script that produced the validated GLB on the STEP route. */
  readonly converterScriptPath: string;
  readonly commit: string;
  readonly fileSha256: Readonly<Record<ItcVisualFile, string>>;
  readonly workRoot: string;
}

export class ItcVisualError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ItcVisualError";
  }
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Checks that the vendored files exist and pins their hashes. Python comes from the detected ECAD runtime. */
export async function detectItcVisualRuntime(input: {
  readonly vendorRoot: string;
  readonly executablePath: string;
  readonly launcherArguments: readonly string[];
  readonly converterScriptPath?: string;
  readonly workRoot?: string;
}): Promise<ItcVisualRuntime> {
  let commit: string;
  try {
    commit = VendorSchema.parse(JSON.parse(await readFile(join(input.vendorRoot, "VENDOR.json"), "utf8"))).commit;
  } catch {
    throw new ItcVisualError("vendor_missing", `VENDOR.json is missing or invalid. Copy the files with: ${ECAD_VENDOR_COMMAND}`);
  }
  const hashes: Partial<Record<ItcVisualFile, string>> = {};
  const missing: string[] = [];
  for (const file of ITC_VISUAL_REQUIRED_FILES) {
    try { hashes[file] = sha256(await readFile(join(input.vendorRoot, file))); } catch { missing.push(file); }
  }
  if (missing.length > 0) {
    throw new ItcVisualError("vendor_missing", `Vendored ITC visual files are missing (${missing.slice(0, 4).join(", ")}${missing.length > 4 ? ", ..." : ""}). Copy them with: ${ECAD_VENDOR_COMMAND}`);
  }
  return {
    executablePath: input.executablePath,
    launcherArguments: [...input.launcherArguments],
    vendorRoot: input.vendorRoot,
    converterScriptPath: input.converterScriptPath ?? resolve(input.vendorRoot, "../../scripts/convert-step.py"),
    commit,
    fileSha256: hashes as Record<ItcVisualFile, string>,
    workRoot: input.workRoot ?? tmpdir(),
  };
}

export async function readVendoredJson<T>(runtime: ItcVisualRuntime, file: ItcVisualFile, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(JSON.parse(await readFile(join(runtime.vendorRoot, file), "utf8")));
}

/** Reads a bounded JSON file written by a vendored script. */
export async function readOutputJson<T>(file: string, schema: z.ZodType<T>, maxBytes = 64 * 1024 * 1024): Promise<T> {
  const size = (await stat(file)).size;
  if (size > maxBytes) throw new ItcVisualError("output_too_large", `${file} exceeds ${maxBytes} bytes`);
  return schema.parse(JSON.parse(await readFile(file, "utf8")));
}

export async function readOutputBytes(file: string, maxBytes: number): Promise<Uint8Array> {
  const size = (await stat(file)).size;
  if (size > maxBytes) throw new ItcVisualError("output_too_large", `${file} exceeds ${maxBytes} bytes`);
  return new Uint8Array(await readFile(file));
}

export interface StepRecord {
  readonly script: string;
  readonly sha256: string | null;
  readonly duration_ms: number;
  readonly outcome: string;
}

/** One spawned process per script; no shell, minimal environment, bounded stderr and time. */
export async function runProcess(
  runtime: ItcVisualRuntime,
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs: number; readonly signal?: AbortSignal | undefined },
): Promise<{ exitCode: number | null; stderr: string; timedOut: boolean }> {
  await mkdir(options.cwd, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", TEMP: process.env.TEMP ?? tmpdir(),
    PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1",
    ITC_WORK_ROOT: join(options.cwd, "itc-work"),
  };
  return new Promise((resolvePromise) => {
    const child = spawn(runtime.executablePath, [...runtime.launcherArguments, ...args], {
      cwd: options.cwd, windowsHide: true, shell: false, stdio: ["ignore", "ignore", "pipe"], env,
    });
    let stderr = "";
    let timedOut = false;
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 20_000) stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, options.timeoutMs);
    const abort = (): void => { child.kill(); };
    options.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => { clearTimeout(timer); resolvePromise({ exitCode: 1, stderr: String(error.message), timedOut }); });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      resolvePromise({ exitCode, stderr, timedOut });
    });
  });
}

export async function runVendoredScript(
  runtime: ItcVisualRuntime,
  script: ItcVisualFile,
  args: readonly string[],
  steps: StepRecord[],
  options: { readonly cwd: string; readonly timeoutMs: number; readonly signal?: AbortSignal | undefined },
): Promise<void> {
  const started = Date.now();
  const outcome = await runProcess(runtime, [join(runtime.vendorRoot, script), ...args], options);
  if (outcome.exitCode !== 0) {
    const failure = pythonFailure(script, outcome.stderr, outcome.timedOut);
    steps.push({ script, sha256: runtime.fileSha256[script], duration_ms: Date.now() - started, outcome: failure.code });
    throw new ItcVisualError(failure.code, failure.message);
  }
  steps.push({ script, sha256: runtime.fileSha256[script], duration_ms: Date.now() - started, outcome: "ok" });
}

// ------------------------------------------------------------------ vendored ESM (Node, unchanged)

const InventorySchema = z.object({
  sourceHash: z.string().regex(/^[0-9a-f]{64}$/u),
  nodes: z.array(z.object({ id: z.string(), index: z.number().int().nonnegative(), mesh: z.number().int().nullable() }).passthrough()),
}).passthrough();
export type ItcInventory = z.infer<typeof InventorySchema>;

const ClassificationSchema = z.array(z.object({
  nodeId: z.string(),
  nodeIndex: z.number().int().nonnegative(),
  finish: z.string().nullable(),
  status: z.string(),
  evidence: z.array(z.string()),
  policy: z.string(),
}));
export type ItcMaterialClassification = z.infer<typeof ClassificationSchema>;

type GlbModule = { inspectGLB(bytes: Buffer): unknown };
type ClassifyModule = { classifyMaterials(inventory: unknown): unknown; materialPolicy: { version?: unknown } };

interface GltfJson {
  scene?: number;
  scenes?: Array<{ nodes?: number[] }>;
  nodes?: Array<{ name?: string; mesh?: number; children?: number[]; extras?: Record<string, unknown> }>;
  meshes?: Array<{ primitives?: Array<{ material?: number }> }>;
  materials?: Array<{ name?: string; extras?: { finish?: string }; pbrMetallicRoughness?: { metallicFactor?: number } }>;
}

/**
 * Tolerant node/material inventory with the same shape as glb.mjs `inspectGLB`. It only reads the JSON chunk, so it
 * works on GLBs that the strict reader rejects: required extensions (meshopt/Draco/quantization, which only affect the
 * binary chunk), meshes shared by several nodes, and non-triangle primitives. Node indices are glTF node indices.
 */
export function inspectGlbTolerant(glb: Uint8Array): ItcInventory {
  const bytes = Buffer.from(glb.buffer, glb.byteOffset, glb.byteLength);
  if (bytes.length < 28 || bytes.readUInt32LE(0) !== 0x46546c67) throw new ItcVisualError("invalid_glb", "Not a binary glTF");
  const jsonLength = bytes.readUInt32LE(12);
  if (bytes.readUInt32LE(16) !== 0x4e4f534a || jsonLength > bytes.length - 20) throw new ItcVisualError("invalid_glb_json", "GLB JSON chunk is invalid");
  const gltf = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString("utf8")) as GltfJson;
  const sourceHash = sha256(bytes);
  const list = gltf.nodes ?? [];
  const nodes: Array<Record<string, unknown>> = [];
  const visiting = new Set<number>();
  const visited = new Set<number>();
  const visit = (index: number, ancestors: string[], indices: number[]): void => {
    const node = list[index];
    if (node === undefined || visiting.has(index) || visited.has(index)) return;
    visiting.add(index);
    visited.add(index);
    const names = [...ancestors, node.name ?? `node-${index}`];
    const chain = [...indices, index];
    const primitives = node.mesh === undefined ? [] : gltf.meshes?.[node.mesh]?.primitives ?? [];
    nodes.push({
      id: `${sourceHash.slice(0, 16)}:node:${index}`, index, name: node.name ?? null, path: names, chain,
      mesh: node.mesh ?? null, primitives: primitives.length,
      sourceMaterials: primitives.map((primitive) => {
        const material = primitive.material === undefined ? undefined : gltf.materials?.[primitive.material];
        return { name: material?.name ?? null, finish: material?.extras?.finish ?? null, metalness: material?.pbrMetallicRoughness?.metallicFactor ?? null };
      }),
      extras: node.extras ?? {},
    });
    for (const child of node.children ?? []) visit(child, names, chain);
    visiting.delete(index);
  };
  const roots = gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? [];
  for (const root of roots) visit(root, [], []);
  return InventorySchema.parse({ sourceHash, bytes: bytes.length, nodes, meshes: nodes.filter((node) => node.mesh !== null).length });
}

/**
 * `classifyMaterials` (verbatim catalog.mjs excerpt) over the strict `inspectGLB` inventory (glb.mjs, unchanged).
 * When the strict reader rejects the file, the same classifier runs over the tolerant inventory and the reason is
 * returned in `strictError`.
 */
export async function classifyWithItc(runtime: ItcVisualRuntime, glb: Uint8Array): Promise<{ inventory: ItcInventory; classes: ItcMaterialClassification; policy: string; strictError: string | null }> {
  const glbModule = await import(pathToFileURL(join(runtime.vendorRoot, "board-library", "glb.mjs")).href) as GlbModule;
  const classify = await import(pathToFileURL(join(runtime.vendorRoot, "shims", "catalog-classify-materials.mjs")).href) as ClassifyModule;
  let inventory: ItcInventory;
  let strictError: string | null = null;
  try {
    inventory = InventorySchema.parse(glbModule.inspectGLB(Buffer.from(glb.buffer, glb.byteOffset, glb.byteLength)));
  } catch (error) {
    strictError = (error instanceof Error ? error.message : String(error)).slice(0, 200);
    inventory = inspectGlbTolerant(glb);
  }
  const classes = ClassificationSchema.parse(classify.classifyMaterials(inventory));
  const policy = typeof classify.materialPolicy.version === "string" ? classify.materialPolicy.version : "cad-semantic-materials";
  return { inventory, classes, policy, strictError };
}
