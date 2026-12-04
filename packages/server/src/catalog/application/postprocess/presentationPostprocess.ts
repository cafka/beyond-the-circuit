import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
  PRESENTATION_SCHEMA_VERSION,
  ViewerPresentationSchema,
  type PresentationLayer,
  type PresentationMaterialGroup,
  type PresentationVerification,
  type ViewerPresentation,
} from "@btc/shared";
import type { SqliteConnectionPort } from "../../ports";
import { ALTIUM_NATIVE_GEOMETRY_SCRIPT, ecadScriptPath, type EcadDesignPlan } from "../../infrastructure/ecad";
import { ArtifactMetadataRepository, ProvenanceRepository } from "../../infrastructure/sqlite";
import type { ArtifactLifecycleCoordinator } from "../artifactLifecycleCoordinator";
import { buildPythonOcpConverterArguments } from "../groupedRealCycleSupport";
import {
  ITC_VISUAL_SUITE,
  ItcVisualError,
  classifyWithItc,
  readOutputBytes,
  readOutputJson,
  readVendoredJson,
  runProcess,
  runVendoredScript,
  type ItcVisualRuntime,
  type StepRecord,
} from "./itcVisualRuntime";
import { loadPresentationProfile } from "./presentationProfile";

/*
 * Visual post-processing after GLB validation. Follows Inside the Circuit `enrichCAD` / `enrichCADGraphics`
 * (board-library/enrichment.mjs, cad-graphics-enrichment.mjs) with the vendored scripts run unchanged:
 *  - ECAD board surfaces (prepare-board-surfaces.py) only with an independently verified registration;
 *  - otherwise additive official CAD graphics (extract-graphics-source.py + extract-surface-markings.py), whose
 *    verification is that every physical mesh of the validated GLB re-appears unchanged in the graphics export;
 *  - semantic material classes from glb.mjs + catalog.mjs classifyMaterials (and native-ecad-appearance.py roles).
 * The validated GLB is only read. Outputs are separate PNG/JSON artifacts. Anything unverified is dropped.
 */

export const PRESENTATION_STAGE_VERSION = "btc-presentation-postprocess/1.0" as const;
const MAX_PNG_BYTES = 32 * 1024 * 1024;
const MAX_GLB_BYTES = 512 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 180_000;

export interface PresentationSourceRef {
  /** Source id in the analysis that receives the provenance, or null (backfill successor). */
  readonly sourceId: string | null;
  readonly attemptId: string | null;
  readonly locator: string;
  readonly artifactId: string;
  readonly sha256: string;
  /** Link text or label, used only to rank graphics candidates (ITC: filenames rank work, never validate it). */
  readonly label: string;
}

export interface GraphicsCandidate extends PresentationSourceRef {
  readonly bytes: Uint8Array;
}

export interface DesignCandidate {
  readonly ref: PresentationSourceRef;
  readonly format: EcadDesignPlan["format"];
  readonly files: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>;
  readonly mainFile: string | null;
}

export interface PresentationStageInput {
  readonly analysisVersionId: string;
  readonly glb: { readonly artifactId: string; readonly sha256: string; readonly bytes: Uint8Array };
  readonly route: string | null;
  readonly baseStepSha256: string | null;
  readonly graphicsCandidates: readonly GraphicsCandidate[];
  readonly designs: readonly DesignCandidate[];
  readonly signal?: AbortSignal | undefined;
}

export interface PresentationStageResult {
  readonly presentation: ViewerPresentation | null;
  readonly audit: Record<string, unknown>;
}

/** Verified, not yet stored presentation outputs. */
export interface PresentationComputation {
  readonly input: PresentationStageInput;
  readonly body: Omit<ViewerPresentation, "layers" | "manifest_artifact" | "provenance_id">;
  readonly layers: readonly BuiltLayer[];
  readonly audit: Record<string, unknown>;
}

export interface PresentationStageOptions {
  readonly runtime: ItcVisualRuntime;
  readonly connection: SqliteConnectionPort;
  readonly artifactLifecycle: ArtifactLifecycleCoordinator;
  readonly now?: () => string;
  /** When false the stage computes and verifies everything but stores nothing (backfill dry-run). */
  readonly persist?: boolean;
}

const EnrichmentPolicy = z.object({
  version: z.string(),
  maxGraphicsCandidates: z.number().int().positive(),
  graphicsConversionTimeoutMs: z.number().int().positive(),
  maxExpandedSTEPBytes: z.number().int().positive(),
  graphicsMaxInkMm: z.number().positive(),
  graphicsResolution: z.number().int().positive(),
  maxECADCandidates: z.number().int().positive(),
}).passthrough();

const Vec3 = z.tuple([z.number(), z.number(), z.number()]);
const Corners = z.tuple([Vec3, Vec3, Vec3, Vec3]);
const MarkingsReport = z.object({
  version: z.string(),
  physicalMeshesUnchanged: z.number().int().nonnegative(),
  additiveMeshes: z.number().int().nonnegative(),
  layers: z.array(z.object({
    file: z.string(), sha256: z.string(), bytes: z.number(), size: z.tuple([z.number().int(), z.number().int()]),
    corners: Corners, normal: Vec3,
  }).passthrough()),
}).passthrough();
const SourceEvidence = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/u), bytes: z.number(), member: z.string().nullable() }).passthrough();
const SurfacesReport = z.object({
  // ITC writes `reason: null` (and may write `policy: null`) for a verified registration.
  registration: z.object({ status: z.string(), reason: z.string().nullable().optional(), policy: z.string().nullable().optional() }).passthrough(),
  files: z.array(z.object({
    file: z.string(), sha256: z.string(), bytes: z.number(), corners: Corners, normal: Vec3,
    side: z.enum(["top", "bottom"]), kind: z.enum(["silk", "contacts"]),
    material: z.object({ metalness: z.number(), roughness: z.number() }).optional(),
  }).passthrough()),
  baseGLBSHA256: z.string().optional(),
}).passthrough();
const NativeAppearanceReport = z.object({
  layers: z.array(z.object({ node: z.number().int().nonnegative(), roles: z.array(z.string()) }).passthrough()),
}).passthrough();

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const short = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 12);
const text = (value: unknown, max = 280): string => (value instanceof Error ? value.message : String(value)).slice(0, max) || "error";

function safeName(name: string): string {
  const normalized = name.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized) || normalized.split("/").some((part) => part === ".." || part === "")) {
    throw new ItcVisualError("unsafe_input_name", `Unsafe design member name: ${name}`);
  }
  return normalized;
}

function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 24 || view.getUint32(0) !== 0x89504e47 || view.getUint32(12) !== 0x49484452) {
    throw new ItcVisualError("invalid_png", "Layer is not a PNG");
  }
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function httpsOr(locator: string, fallback: string | null): string | null {
  return locator.startsWith("https://") ? locator : fallback;
}

export interface BuiltLayer {
  readonly layer: Omit<PresentationLayer, "artifact">;
  readonly bytes: Uint8Array;
  readonly ref: PresentationSourceRef;
}

export class PresentationPostprocessStage {
  private readonly now: () => string;

  constructor(private readonly o: PresentationStageOptions) {
    this.now = o.now ?? (() => new Date().toISOString());
  }

  /** Computes, verifies and (unless `persist: false`) stores the presentation for `input.analysisVersionId`. */
  async run(input: PresentationStageInput): Promise<PresentationStageResult> {
    const computed = await this.compute(input);
    if (computed.computation === null) return { presentation: null, audit: computed.audit };
    return { presentation: await this.commit(computed.computation, input.analysisVersionId, this.o.persist !== false), audit: computed.audit };
  }

  /** Stores a computation's artifacts and provenance under `analysisVersionId` (must be a mutable analysis). */
  async commit(computation: PresentationComputation, analysisVersionId: string, persist = true): Promise<ViewerPresentation> {
    return this.persist({ ...computation.input, analysisVersionId }, computation.layers, computation.body, computation.audit, persist);
  }

  async compute(input: PresentationStageInput): Promise<{ computation: PresentationComputation | null; audit: Record<string, unknown> }> {
    const steps: StepRecord[] = [];
    const audit: Record<string, unknown> = { stage: PRESENTATION_STAGE_VERSION, vendor_commit: this.o.runtime.commit, route: input.route, steps };
    if (sha256(input.glb.bytes) !== input.glb.sha256) throw new ItcVisualError("base_glb_checksum_mismatch", "Validated GLB bytes do not match their checksum");
    const work = await mkdtemp(join(this.o.runtime.workRoot, "btc-presentation-"));
    try {
      const policy = await readVendoredJson(this.o.runtime, "board-library/enrichment-policy.json", EnrichmentPolicy);
      const profile = await loadPresentationProfile(this.o.runtime);
      const model = join(work, "model.glb");
      await writeFile(model, input.glb.bytes);

      // ---- surfaces: ECAD design first (ITC enrichCAD), then additive CAD graphics (enrichCADGraphics)
      let boardSurfaces: PresentationVerification["board_surfaces"] = { status: "not_available", reason: "no_design_candidate", registration: null, source_locator: null };
      let graphics: PresentationVerification["graphics"] = { status: "not_available", reason: "no_additive_cad_source", method: null, source_locator: null, physical_meshes_unchanged: null };
      let layers: BuiltLayer[] = [];
      let ecadJsonForAppearance: string | null = null;

      if (input.route === "native_ecad") {
        boardSurfaces = { status: "not_needed", reason: "ecad_route_artwork_in_base_glb", registration: null, source_locator: null };
        graphics = { status: "not_needed", reason: "verified_ecad_artwork_retained", method: null, source_locator: null, physical_meshes_unchanged: null };
        const design = input.designs[0];
        if (design !== undefined) {
          try { ecadJsonForAppearance = await this.readDesign(design, join(work, "native-design"), steps, input.signal); }
          catch (error) { audit.native_design_read = text(error); }
        }
      } else if (input.route === "official_step") {
        const surfaces = await this.boardSurfaces(input, model, work, policy.maxECADCandidates, steps);
        boardSurfaces = surfaces.verification;
        audit.board_surface_candidates = surfaces.candidates;
        if (surfaces.layers.length > 0) {
          layers = surfaces.layers;
          if (surfaces.layers.some((item) => item.layer.kind === "silk")) {
            graphics = { status: "not_needed", reason: "verified_ecad_artwork_retained", method: null, source_locator: null, physical_meshes_unchanged: null };
          }
        }
        if (graphics.status !== "not_needed") {
          const extracted = await this.cadGraphics(input, model, work, policy, steps);
          graphics = extracted.verification;
          audit.graphics_candidates = extracted.candidates;
          layers = [...layers, ...extracted.layers];
        }
      } else {
        audit.surfaces = "route_without_source_surfaces";
      }

      // ---- semantic material classes (ITC catalog.mjs classifyMaterials over glb.mjs inspectGLB)
      const byNode = new Map<number, { finish: string; evidence: string }>();
      let meshNodes = 0;
      let policyVersion = "cad-semantic-materials";
      try {
        const classified = await classifyWithItc(this.o.runtime, input.glb.bytes);
        policyVersion = classified.policy;
        if (classified.strictError !== null) audit.material_inventory = `tolerant reader used: ${classified.strictError}`;
        meshNodes = classified.inventory.nodes.filter((node) => node.mesh !== null).length;
        for (const item of classified.classes) {
          if (item.finish !== null && profile.finishes[item.finish] !== undefined) {
            byNode.set(item.nodeIndex, { finish: item.finish, evidence: item.evidence[0]?.slice(0, 280) ?? "cad_semantics" });
          }
        }
      } catch (error) {
        audit.material_classification = text(error);
      }
      if (ecadJsonForAppearance !== null) {
        try {
          for (const [node, finish] of await this.nativeEcadRoles(model, ecadJsonForAppearance, work, steps, input.signal)) {
            if (!byNode.has(node)) byNode.set(node, { finish, evidence: "native ECAD layer ownership (native-ecad-appearance.py)" });
          }
        } catch (error) {
          audit.native_ecad_appearance = text(error);
        }
      }
      const groups = new Map<string, { nodes: number[]; evidence: Set<string> }>();
      for (const [node, value] of [...byNode].sort((a, b) => a[0] - b[0])) {
        const group = groups.get(value.finish) ?? { nodes: [], evidence: new Set<string>() };
        group.nodes.push(node);
        if (group.evidence.size < 8) group.evidence.add(value.evidence);
        groups.set(value.finish, group);
      }
      const materials: PresentationMaterialGroup[] = [...groups].map(([finish, group]) => ({ finish, node_indices: group.nodes, evidence: [...group.evidence] }));
      const classifiedCount = byNode.size;
      const unknown = Math.max(0, meshNodes - classifiedCount);

      // The source model is never rewritten: compare the bytes the stage was given with the file it worked on.
      const after = await readOutputBytes(model, MAX_GLB_BYTES);
      if (sha256(after) !== input.glb.sha256) throw new ItcVisualError("enrichment_mutated_source_CAD", "A vendored step modified the working copy of the validated GLB");

      // Finish and lighting do not depend on document retrieval: with no classified node and no layer the profile
      // still ships lighting and the metal studio, and every unclassified node keeps its original material.
      if (classifiedCount === 0 && layers.length === 0) audit.materials_note = "no_material_classified_original_materials_kept_lighting_applied";

      const usedFinishes = Object.fromEntries(materials.map((group) => [group.finish, profile.finishes[group.finish]!]));
      const verification: PresentationVerification = {
        graphics,
        board_surfaces: boardSurfaces,
        materials: { status: classifiedCount === 0 ? "none" : unknown > 0 ? "partial" : "complete", classified: classifiedCount, unknown, policy: policyVersion },
        base_glb_unchanged: true,
      };
      const body: PresentationComputation["body"] = {
        schema_version: PRESENTATION_SCHEMA_VERSION,
        base_glb_sha256: input.glb.sha256,
        profile_version: `${profile.version}+${policyVersion}`,
        presentation_only: true,
        finishes: usedFinishes,
        materials,
        lighting: profile.lighting,
        metal_environment: profile.environment,
        grain: Object.values(usedFinishes).some((finish) => finish.grain) ? profile.grain : null,
        verification,
      };
      audit.outcome = "presentation_built";
      return { computation: { input, body, layers, audit }, audit };
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ ECAD board surfaces

  /** Reads one design with the vendored readers; returns the path of the normalized `ecad.json`. */
  private async readDesign(design: DesignCandidate, dir: string, steps: StepRecord[], signal?: AbortSignal): Promise<string> {
    const input = join(dir, "in");
    await mkdir(input, { recursive: true });
    let source: string;
    if (design.format === "gerber") {
      const profiles: string[] = [];
      const seen = new Set<string>();
      for (const file of design.files) {
        const name = basename(safeName(file.name));
        if (seen.has(name.toLowerCase())) throw new ItcVisualError("input_name_collision", `Two Gerber members share ${name}`);
        seen.add(name.toLowerCase());
        await writeFile(join(input, name), file.bytes);
        const head = Buffer.from(file.bytes.subarray(0, 16_384)).toString("latin1");
        if (head.includes("TF.FileFunction,Profile") && !head.trimStart().startsWith("M48")) profiles.push(join(input, name));
      }
      if (profiles.length !== 1) throw new ItcVisualError("outline_unavailable", "Gerber set needs exactly one profile layer");
      source = profiles[0]!;
    } else {
      const wanted = design.mainFile === null ? undefined : safeName(design.mainFile);
      const file = design.files.find((item) => safeName(item.name) === wanted) ?? (design.files.length === 1 ? design.files[0] : undefined);
      if (file === undefined) throw new ItcVisualError("design_file_missing", "Design file is not among the members");
      if (design.format === "eagle" && Buffer.from(file.bytes.subarray(0, 65_536)).toString("utf8").includes("<!ENTITY")) {
        throw new ItcVisualError("invalid_design", "EAGLE XML declares entities");
      }
      source = join(input, `design${design.format === "kicad" ? ".kicad_pcb" : design.format === "eagle" ? ".brd" : ".pcbdoc"}`);
      await writeFile(source, file.bytes);
    }
    const read = join(dir, "read");
    if (design.format === "altium") {
      // ITC enrichCAD: the registration scripts read the native PcbDoc records from a one-PcbDoc ZIP
      // (ecad-geometry.py). The delivered reader rejects curved Altium outlines.
      const started = Date.now();
      const result = await runProcess(this.o.runtime, [ecadScriptPath(join(this.o.runtime.vendorRoot, "board-library"), ALTIUM_NATIVE_GEOMETRY_SCRIPT), source, join(this.o.runtime.vendorRoot, "board-library"), read], { cwd: join(dir, "w"), timeoutMs: DEFAULT_TIMEOUT_MS, signal });
      steps.push({ script: "packages/server/scripts/ecad/altium-native-geometry.py", sha256: null, duration_ms: Date.now() - started, outcome: result.exitCode === 0 ? "ok" : "failed" });
      if (result.exitCode !== 0) throw new ItcVisualError("altium_native_read_failed", result.stderr.trim().split(/\r?\n/u).at(-1)?.slice(0, 280) ?? "Altium read failed");
      return join(read, "design.zip");
    }
    await runVendoredScript(this.o.runtime, "board-library/ecad-readers/common.py", [source, read], steps, { cwd: join(dir, "w"), timeoutMs: DEFAULT_TIMEOUT_MS, signal });
    return join(read, "ecad.json");
  }

  private async boardSurfaces(input: PresentationStageInput, model: string, work: string, maxCandidates: number, steps: StepRecord[]): Promise<{
    verification: PresentationVerification["board_surfaces"]; layers: BuiltLayer[]; candidates: Array<Record<string, unknown>>;
  }> {
    const candidates: Array<Record<string, unknown>> = [];
    const accepted: Array<{ design: DesignCandidate; out: string; report: z.infer<typeof SurfacesReport> }> = [];
    for (const [index, design] of input.designs.slice(0, maxCandidates).entries()) {
      const record: Record<string, unknown> = { source: design.ref.locator, format: design.format };
      candidates.push(record);
      try {
        const dir = join(work, `design-${index}`);
        const ecadJson = await this.readDesign(design, dir, steps, input.signal);
        // Altium: the ZIP is read natively by the vendored scripts; its body count comes from the wrapper's geometry.json.
        const bodies = ecadJson.endsWith(".zip")
          ? (await readOutputJson(join(dirname(ecadJson), "geometry.json"), z.object({ bodies: z.array(z.unknown()).optional() }).passthrough())).bodies?.length ?? 0
          : (await readOutputJson(ecadJson, z.object({ geometry: z.object({ bodies: z.array(z.unknown()).optional() }).passthrough() }).passthrough())).geometry.bodies?.length ?? 0;
        // ITC: a normalized export without independent package bodies cannot be registered to a CAD frame.
        if (bodies === 0) { record.outcome = "no_independent_package_body_extents"; continue; }
        const images = join(dir, "images.json");
        await writeFile(images, "[]");
        const out = join(dir, "surfaces");
        await runVendoredScript(this.o.runtime, "board-library/prepare-board-surfaces.py", [ecadJson, model, out, images], steps, { cwd: join(dir, "w"), timeoutMs: DEFAULT_TIMEOUT_MS, signal: input.signal });
        const report = await readOutputJson(join(out, "surfaces.json"), SurfacesReport);
        record.registration = { status: report.registration.status, reason: report.registration.reason ?? null };
        if (report.registration.status === "verified" && report.baseGLBSHA256 === input.glb.sha256) accepted.push({ design, out, report });
        else record.outcome = "registration_not_verified";
      } catch (error) {
        record.outcome = text(error);
      }
    }
    if (accepted.length !== 1) {
      return {
        verification: {
          status: input.designs.length === 0 ? "not_available" : "blocked",
          reason: input.designs.length === 0 ? "no_design_candidate" : accepted.length > 1 ? "ambiguous_registered_design_sources" : "no_independently_registered_design",
          registration: null, source_locator: null,
        },
        layers: [], candidates,
      };
    }
    const { design, out, report } = accepted[0]!;
    const layers: BuiltLayer[] = [];
    for (const file of report.files) {
      const bytes = await readOutputBytes(join(out, basename(file.file)), MAX_PNG_BYTES);
      if (sha256(bytes) !== file.sha256) throw new ItcVisualError("surface_layer_hash_mismatch", "Surface layer changed after it was written");
      const size = pngSize(bytes);
      layers.push({
        bytes, ref: design.ref,
        layer: {
          face: file.side === "top" ? "front" : "rear", kind: file.kind, source_type: "ecad_design",
          source_locator: design.ref.locator,
          corners: file.corners, normal: file.normal, width_px: size.width, height_px: size.height,
          metalness: file.material?.metalness ?? (file.kind === "contacts" ? 1 : 0), roughness: file.material?.roughness ?? (file.kind === "contacts" ? 0.32 : 0.78),
        },
      });
    }
    return {
      verification: { status: "verified", reason: null, registration: (report.registration.policy ?? "register-named-ecad").slice(0, 280), source_locator: httpsOr(design.ref.locator, null) },
      layers, candidates,
    };
  }

  // ------------------------------------------------------------------ additive official CAD graphics

  private async convertStep(step: string, sha: string, out: string, timeoutMs: number, steps: StepRecord[], signal?: AbortSignal): Promise<string> {
    const output = join(out, "graphics.glb");
    const started = Date.now();
    const result = await runProcess(this.o.runtime, buildPythonOcpConverterArguments({
      launcherArguments: [], converterScriptPath: this.o.runtime.converterScriptPath,
      inputPath: step, outputPath: output, inputFormat: "step", inputSha256: sha,
    }), { cwd: out, timeoutMs, signal });
    steps.push({ script: "packages/server/scripts/convert-step.py", sha256: null, duration_ms: Date.now() - started, outcome: result.exitCode === 0 ? "ok" : result.timedOut ? "timeout" : "conversion_failed" });
    if (result.exitCode !== 0) throw new ItcVisualError(result.timedOut ? "timeout" : "graphics_conversion_failed", result.stderr.trim().split(/\r?\n/u).at(-1)?.slice(0, 280) ?? "conversion failed");
    return output;
  }

  private async cadGraphics(input: PresentationStageInput, model: string, work: string, policy: z.infer<typeof EnrichmentPolicy>, steps: StepRecord[]): Promise<{
    verification: PresentationVerification["graphics"]; layers: BuiltLayer[]; candidates: Array<Record<string, unknown>>;
  }> {
    const graphicsHint = (candidate: GraphicsCandidate): number => Number(/graphics|artwork|silk/iu.test(`${candidate.label} ${candidate.locator}`));
    const seen = new Set<string>();
    const ordered = [...input.graphicsCandidates]
      .filter((candidate) => { if (seen.has(candidate.sha256)) return false; seen.add(candidate.sha256); return true; })
      .sort((a, b) => graphicsHint(b) - graphicsHint(a))
      .slice(0, policy.maxGraphicsCandidates);
    const candidates: Array<Record<string, unknown>> = [];
    if (ordered.length === 0) {
      return { verification: { status: "not_available", reason: "no_additive_cad_source", method: null, source_locator: null, physical_meshes_unchanged: null }, layers: [], candidates };
    }
    const accepted: Array<{ candidate: GraphicsCandidate; out: string; report: z.infer<typeof MarkingsReport>; sourceSha: string }> = [];
    for (const [index, candidate] of ordered.entries()) {
      const record: Record<string, unknown> = { source: candidate.locator, sha256: candidate.sha256 };
      candidates.push(record);
      try {
        if (sha256(candidate.bytes) !== candidate.sha256) throw new ItcVisualError("graphics_source_hash_mismatch", "Graphics source bytes changed");
        const out = join(work, `graphics-${index}`);
        await mkdir(out, { recursive: true });
        const source = join(out, "source.bin");
        await writeFile(source, candidate.bytes);
        const step = join(out, "input.step");
        await runVendoredScript(this.o.runtime, "board-library/extract-graphics-source.py", [source, step, String(policy.maxExpandedSTEPBytes)], steps, { cwd: out, timeoutMs: DEFAULT_TIMEOUT_MS, signal: input.signal });
        const evidence = await readOutputJson(join(out, "input.source.json"), SourceEvidence);
        record.step_sha256 = evidence.sha256;
        if (evidence.sha256 === input.baseStepSha256) { record.outcome = "same_step_as_base_model"; continue; }
        if (accepted.some((item) => item.sourceSha === evidence.sha256)) { record.outcome = "equivalent_source_preserved"; continue; }
        const graphicsGlb = await this.convertStep(step, evidence.sha256, out, policy.graphicsConversionTimeoutMs, steps, input.signal);
        const layersDir = join(out, "layers");
        await runVendoredScript(this.o.runtime, "board-library/extract-surface-markings.py", [
          model, graphicsGlb, layersDir, "--max-ink-mm", String(policy.graphicsMaxInkMm), "--resolution", String(policy.graphicsResolution),
        ], steps, { cwd: out, timeoutMs: DEFAULT_TIMEOUT_MS, signal: input.signal });
        const report = await readOutputJson(join(layersDir, "markings-extraction.json"), MarkingsReport);
        record.outcome = "verified";
        record.layers = report.layers.length;
        accepted.push({ candidate, out: layersDir, report, sourceSha: evidence.sha256 });
      } catch (error) {
        record.outcome = error instanceof ItcVisualError ? `${error.code}: ${error.message}`.slice(0, 280) : text(error);
      }
    }
    if (accepted.length !== 1) {
      return {
        verification: { status: "blocked", reason: accepted.length > 1 ? "ambiguous_additive_cad_sources" : "no_verified_additive_graphics", method: null, source_locator: null, physical_meshes_unchanged: null },
        layers: [], candidates,
      };
    }
    const { candidate, out, report } = accepted[0]!;
    const layers: BuiltLayer[] = [];
    for (const item of report.layers) {
      const bytes = await readOutputBytes(join(out, basename(item.file)), MAX_PNG_BYTES);
      if (sha256(bytes) !== item.sha256) throw new ItcVisualError("graphics_layer_hash_mismatch", "Graphics layer changed after it was written");
      const axis = item.normal.findIndex((value) => value !== 0);
      layers.push({
        bytes, ref: candidate,
        layer: {
          face: axis >= 0 && item.normal[axis]! < 0 ? "rear" : "front", kind: "silk", source_type: "step_graphics",
          source_locator: candidate.locator,
          corners: item.corners, normal: item.normal, width_px: item.size[0], height_px: item.size[1], metalness: 0, roughness: 0.78,
        },
      });
    }
    return {
      verification: {
        status: "verified", reason: null,
        method: `${report.version}: every physical mesh of the validated GLB found unchanged (positions, indices, colour) in the graphics export; only thin planar additions on an unchanged support plane`,
        source_locator: httpsOr(candidate.locator, null), physical_meshes_unchanged: report.physicalMeshesUnchanged,
      },
      layers, candidates,
    };
  }

  // ------------------------------------------------------------------ native ECAD material roles

  /** Runs native-ecad-appearance.py on a copy and keeps only its per-node roles; the copy is discarded. */
  private async nativeEcadRoles(model: string, ecadJson: string, work: string, steps: StepRecord[], signal?: AbortSignal): Promise<Map<number, string>> {
    const dir = join(work, "native-appearance");
    await mkdir(dir, { recursive: true });
    const copy = join(dir, "copy.glb");
    await copyFile(model, copy);
    const colour = join(dir, "colour.json");
    await writeFile(colour, "{}");
    await runVendoredScript(this.o.runtime, "board-library/native-ecad-appearance.py", [copy, ecadJson, colour], steps, { cwd: dir, timeoutMs: DEFAULT_TIMEOUT_MS, signal });
    const report = await readOutputJson(join(dir, "appearance-report.json"), NativeAppearanceReport);
    const roles = new Map<number, string>();
    for (const layer of report.layers) {
      const finishes = new Set(layer.roles.map((role) => role === "pcb_soldermask" ? "pcb_soldermask" : role === "source_copper" || role === "metal_contact" ? "source_metal" : null));
      // Mixed or detail-only nodes keep their source material.
      if (finishes.size === 1 && !finishes.has(null)) roles.set(layer.node, [...finishes][0]!);
    }
    return roles;
  }

  // ------------------------------------------------------------------ artifacts, provenance

  private async persist(
    input: PresentationStageInput,
    layers: readonly BuiltLayer[],
    body: PresentationComputation["body"],
    audit: Record<string, unknown>,
    persist: boolean,
  ): Promise<ViewerPresentation> {
    const stored: Array<{ id: string; sha256: string; layer: PresentationLayer; ref: PresentationSourceRef }> = [];
    for (const item of layers) {
      const sha = sha256(item.bytes);
      let id = `artifact-presentation-${sha.slice(0, 24)}`;
      if (persist) {
        const result = await this.o.artifactLifecycle.storeAndActivate({
          schemaVersion: "1.0", artifactId: id, mediaType: "image/png", createdAt: this.now(),
          bytes: (async function* () { yield item.bytes; })(), expectation: { maxBytes: MAX_PNG_BYTES, expectedSha256: sha },
        } as never);
        if (result.artifact.media_type !== "image/png") throw new ItcVisualError("layer_artifact_media_conflict", "An artifact with the same bytes is not a PNG");
        id = result.artifact.id;
      }
      stored.push({ id, sha256: sha, ref: item.ref, layer: { ...item.layer, artifact: { id, checksum: sha, media_type: "image/png" } } });
    }
    const manifest = { ...body, layers: stored.map((item) => item.layer), audit, vendor: { commit: this.o.runtime.commit, suite: ITC_VISUAL_SUITE, files: this.o.runtime.fileSha256 } };
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const manifestSha = sha256(manifestBytes);
    let manifestId = `artifact-presentation-manifest-${manifestSha.slice(0, 24)}`;
    const provenanceId = `prov-presentation-${short(`${input.analysisVersionId}|${manifestSha}`)}`;
    if (persist) {
      const result = await this.o.artifactLifecycle.storeAndActivate({
        schemaVersion: "1.0", artifactId: manifestId, mediaType: "application/json", createdAt: this.now(),
        bytes: (async function* () { yield manifestBytes; })(), expectation: { maxBytes: MAX_PNG_BYTES, expectedSha256: manifestSha },
      } as never);
      manifestId = result.artifact.id;
      this.recordProvenance(input, provenanceId, stored, { id: manifestId, sha256: manifestSha }, audit);
    }
    return ViewerPresentationSchema.parse({
      ...body,
      layers: stored.map((item) => item.layer),
      manifest_artifact: { id: manifestId, checksum: manifestSha, media_type: "application/json" },
      provenance_id: provenanceId,
    });
  }

  private recordProvenance(
    input: PresentationStageInput,
    provenanceId: string,
    stored: ReadonlyArray<{ id: string; sha256: string; ref: PresentationSourceRef }>,
    manifest: { id: string; sha256: string },
    audit: Record<string, unknown>,
  ): void {
    const provenance = new ProvenanceRepository(this.o.connection);
    const artifacts = new ArtifactMetadataRepository(this.o.connection);
    const refs = [...new Map(stored.map((item) => [item.ref.artifactId, item.ref])).values()];
    const outputs = [...stored.map((item) => ({ id: item.id, sha256: item.sha256 })), manifest];
    const createdAt = this.now();
    if (provenance.getById(provenanceId) === null) {
      provenance.save({
        schema_version: "1.0", id: provenanceId, analysis_version_id: input.analysisVersionId, kind: "derivation",
        source_ids: [...new Set(refs.flatMap((ref) => ref.sourceId === null ? [] : [ref.sourceId]))],
        source_locators: [...new Set(refs.map((ref) => ref.locator))],
        resource_attempt_ids: [...new Set(refs.flatMap((ref) => ref.sourceId === null || ref.attemptId === null ? [] : [ref.attemptId]))],
        artifact_ids: [...new Set([input.glb.artifactId, ...refs.map((ref) => ref.artifactId), ...outputs.map((item) => item.id)])],
        artifact_checksums: [...new Set([input.glb.sha256, ...refs.map((ref) => ref.sha256), ...outputs.map((item) => item.sha256)])],
        transformations: [{
          id: `transform-presentation-${short(provenanceId)}`, kind: "presentation_postprocess",
          tool_id: "inside-the-circuit/board-library", tool_version: `${ITC_VISUAL_SUITE}@${this.o.runtime.commit.slice(0, 12)}`,
          parameters: JSON.parse(JSON.stringify({ stage: PRESENTATION_STAGE_VERSION, route: input.route, steps: audit.steps, base_glb_unchanged: true })),
          input_checksums: [...new Set([input.glb.sha256, ...refs.map((ref) => ref.sha256)])],
          output_checksum: manifest.sha256, created_at: createdAt,
        }],
        adapters: [{ id: "btc-presentation-postprocess", version: PRESENTATION_STAGE_VERSION.split("/")[1]! }], created_at: createdAt,
      } as never);
    }
    for (const output of outputs) {
      const linkId = `lnk-presentation-${short(`${input.analysisVersionId}|${output.id}`)}`;
      if (artifacts.getLinkById(linkId) === null) {
        artifacts.addLink({ schema_version: "1.0", id: linkId, artifact_id: output.id, analysis_version_id: input.analysisVersionId, role: "geometry_output", provenance_id: provenanceId });
      }
    }
  }
}
