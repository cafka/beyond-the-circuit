import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  GlbValidationLimitsSchema,
  IsolationControlsSchema,
  PreflightOperationLimitsSchema,
  PreflightStorageRequirementsSchema,
  ResourceKindSchema,
} from "@btc/shared";
import { z } from "zod";
import {
  parseBudgetAuthorization,
  parsePreflightManifest,
  parsePreflightReview,
  RealE2EPreflightCoordinator,
  type OfflinePreflightContext,
} from "../src/catalog/application/realE2EPreflightCoordinator";
import type { RealE2ERunner } from "../src/catalog/application/realE2ERunner";

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i);
const LocalArtifactSchema = z.strictObject({
  artifact_id: z.string().trim().min(1),
  path: z.string().trim().min(1),
  sha256: Sha256Schema,
});
const OfflineContextSchema = z.strictObject({
  artifact_roots: z.array(z.string().trim().min(1)).min(1),
  identification_result: LocalArtifactSchema,
  photographs: z.array(LocalArtifactSchema).min(1),
  supported_identification_schema_versions: z.array(z.string().trim().min(1)).min(1),
  source_adapters: z.array(z.strictObject({
    id: z.string().trim().min(1),
    version: z.string().trim().min(1),
    resource_kinds: z.array(ResourceKindSchema).min(1),
  })).min(1),
  storage: PreflightStorageRequirementsSchema,
  converter: z.strictObject({
    id: z.string().trim().min(1),
    version: z.string().trim().min(1),
    executable_id: z.string().trim().min(1),
    executable_version: z.string().trim().min(1),
    executable_path: z.string().trim().min(1),
    fixed_arguments: z.array(z.string().trim().min(1)).min(1),
    shell: z.literal(false),
    allowed_input_formats: z.array(z.string().trim().min(1)).min(1),
    output_format: z.literal("glb"),
  }).nullable(),
  glb_validation_limits: GlbValidationLimitsSchema.optional(),
  isolation: IsolationControlsSchema,
  limits: PreflightOperationLimitsSchema,
  deterministic_prerequisite_record_id: z.string().trim().min(1),
});

interface RuntimeModule {
  createRealE2ERunner(): RealE2ERunner | Promise<RealE2ERunner>;
}

function parseFlags(arguments_: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < arguments_.length; index += 2) {
    const flag = arguments_[index];
    const value = arguments_[index + 1];
    if (flag === undefined || value === undefined || !flag.startsWith("--") || value.startsWith("--") || values.has(flag)) {
      throw new Error("Arguments must be unique --flag value pairs");
    }
    values.set(flag, value);
  }
  return values;
}

async function text(path: string): Promise<string> {
  return readFile(path, "utf8");
}

function parseContext(source: string, contextPath: string): OfflinePreflightContext {
  const raw = OfflineContextSchema.parse(JSON.parse(source) as unknown);
  const base = dirname(contextPath);
  const binding = (artifact: z.infer<typeof LocalArtifactSchema>) => ({
    artifactId: artifact.artifact_id,
    path: resolve(base, artifact.path),
    sha256: artifact.sha256,
  });
  return {
    artifactRoots: raw.artifact_roots.map((root) => resolve(base, root)),
    identificationResult: binding(raw.identification_result),
    photographs: raw.photographs.map(binding),
    supportedIdentificationSchemaVersions: raw.supported_identification_schema_versions,
    sourceAdapters: raw.source_adapters.map((adapter) => ({
      id: adapter.id,
      version: adapter.version,
      resourceKinds: adapter.resource_kinds,
    })),
    storage: raw.storage,
    converter: raw.converter === null ? null : {
      id: raw.converter.id,
      version: raw.converter.version,
      executableId: raw.converter.executable_id,
      executableVersion: raw.converter.executable_version,
      executablePath: raw.converter.executable_path,
      fixedArguments: raw.converter.fixed_arguments,
      shell: raw.converter.shell,
      allowedInputFormats: raw.converter.allowed_input_formats,
      outputFormat: raw.converter.output_format,
    },
    glbValidationLimits: raw.glb_validation_limits,
    isolation: raw.isolation,
    limits: raw.limits,
    deterministicPrerequisiteRecordId: raw.deterministic_prerequisite_record_id,
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const required = ["--manifest", "--review", "--authorization", "--context", "--runtime-module"];
  const missing = required.filter((flag) => !flags.has(flag));
  if (missing.length > 0) throw new Error(`Missing required inputs: ${missing.join(", ")}`);

  const manifestPath = resolve(flags.get("--manifest")!);
  const reviewPath = resolve(flags.get("--review")!);
  const authorizationPath = resolve(flags.get("--authorization")!);
  const contextPath = resolve(flags.get("--context")!);
  const runtimePath = resolve(flags.get("--runtime-module")!);
  const [manifestText, reviewText, authorizationText, contextText] = await Promise.all([
    text(manifestPath), text(reviewPath), text(authorizationPath), text(contextPath),
  ]);
  const manifest = parsePreflightManifest(manifestText);
  const review = parsePreflightReview(reviewText);
  const authorization = parseBudgetAuthorization(authorizationText);
  const context = parseContext(contextText, contextPath);

  // Complete admission before loading any executable runtime composition.
  const preflight = new RealE2EPreflightCoordinator();
  await preflight.admit({ manifest, review, authorization, context });

  const runtime = await import(pathToFileURL(runtimePath).href) as Partial<RuntimeModule>;
  if (typeof runtime.createRealE2ERunner !== "function") {
    throw new Error("Runtime module must export createRealE2ERunner()");
  }
  const runner = await runtime.createRealE2ERunner();
  const report = await runner.run({ manifest, review, authorization, context });
  process.stdout.write(`${JSON.stringify({
    classification: report.classification,
    catalog_url: report.catalogUrl,
    viewer_url: report.viewerUrl,
    steps: report.steps.map((step) => ({
      operation: step.operationKind,
      resource: step.exactResource,
      status: step.classification,
      completed_attempts: step.completedAttempts,
      required_attempts: step.requiredAttempts,
      detail: step.detail,
    })),
  })}\n`);
  process.exitCode = report.classification === "real" ? 0 : 2;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown real E2E failure";
  process.stderr.write(`REAL E2E REJECTED: ${message}. No result was labeled real.\n`);
  process.exitCode = 2;
});
