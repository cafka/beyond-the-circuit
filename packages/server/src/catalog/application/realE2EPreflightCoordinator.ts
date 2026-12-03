import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  BudgetAuthorizationSchema,
  IdentificationResultSchema,
  PreflightManifestSchema,
  PreflightReviewSchema,
  RealE2EAdmissionSchema,
  ResourceKindSchema,
  type BudgetAuthorization,
  type IdentificationResult,
  type PreflightManifest,
  type PreflightOperationLimits,
  type PreflightReview,
  type PublicHtmlRequestHeaderProfile,
  type ResourceKind,
} from "@btc/shared";
import { normalizeSafeHttpsLocator } from "../ports/resourceRetriever";

export const REAL_E2E_PREFLIGHT_COORDINATOR_VERSION = "real-e2e-preflight-coordinator/1.0" as const;

export type PreflightManifestDraft = Omit<PreflightManifest, "manifest_sha256">;

export interface LocalArtifactBinding {
  readonly artifactId: string;
  readonly path: string;
  readonly sha256: string;
}

export interface ConfiguredSourceAdapter {
  readonly id: string;
  readonly version: string;
  readonly resourceKinds: readonly ResourceKind[];
}

export interface ConfiguredConverter {
  readonly id: string;
  readonly version: string;
  readonly executableId: string;
  readonly executableVersion: string;
  readonly executablePath: string;
  readonly fixedArguments: readonly string[];
  readonly shell: false;
  readonly allowedInputFormats: readonly string[];
  readonly outputFormat: "glb";
}

export function configuredConverterFromManifest(
  converter: NonNullable<PreflightManifest["converter"]>,
): ConfiguredConverter {
  return {
    id: converter.id,
    version: converter.version,
    executableId: converter.executable_id,
    executableVersion: converter.executable_version,
    executablePath: converter.executable_path,
    fixedArguments: [...converter.fixed_arguments],
    shell: converter.shell,
    allowedInputFormats: [...converter.allowed_input_formats],
    outputFormat: converter.output_format,
  };
}

/**
 * Local execution facts used to validate a preflight without DNS, processes, providers, or conversion.
 * Paths never enter the persisted manifest; only opaque artifact IDs and checksums do.
 */
export interface OfflinePreflightContext {
  readonly artifactRoots: readonly string[];
  readonly identificationResult: LocalArtifactBinding;
  readonly photographs: readonly LocalArtifactBinding[];
  readonly supportedIdentificationSchemaVersions: readonly string[];
  readonly sourceAdapters: readonly ConfiguredSourceAdapter[];
  readonly requestHeaderProfiles?: readonly PublicHtmlRequestHeaderProfile[];
  readonly storage: PreflightManifest["storage"];
  readonly converter: ConfiguredConverter | null;
  readonly glbValidationLimits: PreflightManifest["glb_validation_limits"];
  readonly isolation: PreflightManifest["isolation"];
  readonly limits: PreflightOperationLimits;
  readonly deterministicPrerequisiteRecordId: string;
}

export interface VerifiedOfflinePreflight {
  readonly manifest: PreflightManifest;
  readonly identificationResult: IdentificationResult;
  readonly verifiedArtifactPaths: readonly string[];
}

export interface RealE2EAdmissionResult extends VerifiedOfflinePreflight {
  readonly review: PreflightReview;
  readonly authorization: BudgetAuthorization;
  readonly requestedAt: string;
}

export class RealE2EPreflightError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly issues: readonly string[] = [],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RealE2EPreflightError";
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RealE2EPreflightError("invalid_number", "Preflight values must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  throw new RealE2EPreflightError("invalid_value", "Preflight values must be JSON-compatible");
}

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The checksum covers every manifest field except the checksum field itself. */
export function calculatePreflightManifestChecksum(
  manifest: PreflightManifest | PreflightManifestDraft,
): string {
  const { manifest_sha256: _ignored, ...payload } = manifest as PreflightManifest;
  return sha256(canonicalJson(payload));
}

function parseJson(text: string, kind: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new RealE2EPreflightError("invalid_json", `${kind} must be one direct JSON object`, [], { cause: error });
  }
}

export function parsePreflightManifest(text: string): PreflightManifest {
  const parsed = PreflightManifestSchema.safeParse(parseJson(text, "Preflight manifest"));
  if (!parsed.success) {
    throw new RealE2EPreflightError(
      "invalid_manifest",
      "Preflight manifest does not match the versioned contract",
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`),
    );
  }
  const expected = calculatePreflightManifestChecksum(parsed.data);
  if (parsed.data.manifest_sha256.toLowerCase() !== expected) {
    throw new RealE2EPreflightError(
      "manifest_checksum_mismatch",
      "Preflight manifest checksum does not match its immutable payload",
    );
  }
  return parsed.data;
}

export function parsePreflightReview(text: string): PreflightReview {
  const parsed = PreflightReviewSchema.safeParse(parseJson(text, "Preflight review"));
  if (!parsed.success) {
    throw new RealE2EPreflightError(
      "invalid_review",
      "Preflight review does not match the versioned contract",
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "review"}: ${issue.message}`),
    );
  }
  return parsed.data;
}

export function parseBudgetAuthorization(text: string): BudgetAuthorization {
  const parsed = BudgetAuthorizationSchema.safeParse(parseJson(text, "Budget authorization"));
  if (!parsed.success) {
    throw new RealE2EPreflightError(
      "invalid_authorization",
      "Budget authorization does not match the versioned contract",
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "authorization"}: ${issue.message}`),
    );
  }
  return parsed.data;
}

function exactStrings(values: readonly string[], field: string): void {
  if (values.some((value) => value.trim() !== value || value.length === 0 || value.includes("*"))) {
    throw new RealE2EPreflightError("inexact_scope", `${field} must contain only exact non-wildcard values`);
  }
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item));
}

function sameStringSequence(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function sameLimits(left: PreflightOperationLimits, right: PreflightOperationLimits): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function containsPath(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

async function verifyLocalArtifact(
  binding: LocalArtifactBinding,
  roots: readonly string[],
): Promise<{ readonly bytes: Uint8Array; readonly path: string }> {
  if (!/^[a-f0-9]{64}$/i.test(binding.sha256)) {
    throw new RealE2EPreflightError("artifact_checksum_invalid", `Artifact ${binding.artifactId} has no SHA-256 checksum`);
  }
  const resolved = resolve(binding.path);
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(resolved);
  } catch (error) {
    throw new RealE2EPreflightError("artifact_missing", `Artifact ${binding.artifactId} is unavailable`, [], { cause: error });
  }
  if (!roots.some((root) => containsPath(root, canonicalPath))) {
    throw new RealE2EPreflightError("artifact_root_mismatch", `Artifact ${binding.artifactId} is outside configured artifact roots`);
  }
  const metadata = await stat(canonicalPath);
  if (!metadata.isFile()) {
    throw new RealE2EPreflightError("artifact_not_file", `Artifact ${binding.artifactId} is not a regular file`);
  }
  const bytes = Uint8Array.from(await readFile(canonicalPath));
  if (sha256(bytes) !== binding.sha256.toLowerCase()) {
    throw new RealE2EPreflightError("artifact_checksum_mismatch", `Artifact ${binding.artifactId} checksum mismatch`);
  }
  return { bytes, path: canonicalPath };
}

function assertExactLocator(locator: string): void {
  exactStrings([locator], "resource locator");
  let normalized: string;
  try {
    normalized = normalizeSafeHttpsLocator(locator);
  } catch (error) {
    throw new RealE2EPreflightError(
      "invalid_locator",
      `Resource locator must be exact credential-free HTTPS: ${locator}`,
      [],
      { cause: error },
    );
  }
  if (normalized !== locator) {
    throw new RealE2EPreflightError("noncanonical_locator", `Resource locator must use its canonical exact form: ${locator}`);
  }
}

function assertRuntimeConfiguration(manifest: PreflightManifest, context: OfflinePreflightContext): void {
  exactStrings(context.artifactRoots, "artifact roots");
  exactStrings(manifest.isolation ? Object.values(manifest.isolation) : [], "isolation controls");
  if (context.deterministicPrerequisiteRecordId !== manifest.deterministic_prerequisite_record_id) {
    throw new RealE2EPreflightError("prerequisite_mismatch", "Deterministic prerequisite record does not match local configuration");
  }
  if (canonicalJson(manifest.isolation) !== canonicalJson(context.isolation)) {
    throw new RealE2EPreflightError("isolation_mismatch", "Manifest isolation controls do not match local execution controls");
  }
  if (!sameLimits(manifest.limits, context.limits)) {
    throw new RealE2EPreflightError("limit_mismatch", "Manifest limits do not exactly match local execution limits");
  }

  const adapters = new Map(context.sourceAdapters.map((adapter) => [`${adapter.id}@${adapter.version}`, adapter] as const));
  const requestHeaderProfiles = new Map((context.requestHeaderProfiles ?? []).map((profile) => [
    `${profile.id}@${profile.version}:${profile.profile_sha256}`,
    profile,
  ] as const));
  for (const resource of manifest.resources) {
    assertExactLocator(resource.exact_locator);
    const resourceKind = ResourceKindSchema.safeParse(resource.resource_kind);
    if (!resourceKind.success) {
      throw new RealE2EPreflightError("resource_kind_mismatch", `Unsupported exact resource kind ${resource.resource_kind}`);
    }
    const identity = `${resource.source_adapter_id}@${resource.source_adapter_version}`;
    const adapter = adapters.get(identity);
    if (adapter === undefined || !adapter.resourceKinds.includes(resourceKind.data)) {
      throw new RealE2EPreflightError(
        "adapter_mismatch",
        `Configured adapter ${identity} does not support ${resource.resource_kind}`,
      );
    }
    if (resource.request_header_profile !== undefined) {
      const reference = resource.request_header_profile;
      const profile = requestHeaderProfiles.get(`${reference.id}@${reference.version}:${reference.sha256}`);
      if (profile === undefined || profile.publisher !== resource.publisher) {
        throw new RealE2EPreflightError(
          "request_header_profile_mismatch",
          `Configured request header profile ${reference.id}@${reference.version} does not match ${resource.publisher}`,
        );
      }
      const { profile_sha256: _ignored, ...payload } = profile;
      if (sha256(canonicalJson(payload)) !== reference.sha256) {
        throw new RealE2EPreflightError(
          "request_header_profile_checksum_mismatch",
          `Request header profile ${reference.id}@${reference.version} changed after manifest creation`,
        );
      }
    }
  }

  if (canonicalJson(manifest.storage) !== canonicalJson(context.storage)) {
    throw new RealE2EPreflightError("storage_mismatch", "Manifest storage roots do not match local execution configuration");
  }
  if (canonicalJson(manifest.glb_validation_limits) !== canonicalJson(context.glbValidationLimits)) {
    throw new RealE2EPreflightError("glb_limit_mismatch", "Manifest GLB limits do not match local execution configuration");
  }
  if ((manifest.converter === undefined) !== (context.converter === null)) {
    throw new RealE2EPreflightError("converter_mismatch", "Manifest converter does not match local converter configuration");
  }
  if (manifest.converter !== undefined && context.converter !== null) {
    if (manifest.converter.id !== context.converter.id
      || manifest.converter.version !== context.converter.version
      || manifest.converter.executable_id !== context.converter.executableId
      || manifest.converter.executable_version !== context.converter.executableVersion
      || manifest.converter.executable_path !== context.converter.executablePath
      || manifest.converter.shell !== context.converter.shell
      || !sameStringSequence(manifest.converter.fixed_arguments, context.converter.fixedArguments)
      || manifest.converter.output_format !== context.converter.outputFormat
      || !sameStringSet(manifest.converter.allowed_input_formats, context.converter.allowedInputFormats)) {
      throw new RealE2EPreflightError("converter_mismatch", "Converter identity, executable, arguments, version, or formats do not match local configuration");
    }
  }
}

function assertManifestReady(manifest: PreflightManifest, now: string): void {
  const timestamp = Date.parse(now);
  if (!Number.isFinite(timestamp)) throw new RealE2EPreflightError("invalid_time", "Requested time is invalid");
  if (manifest.state !== "ready" || manifest.blocking_conditions.length > 0) {
    throw new RealE2EPreflightError("manifest_blocked", "Preflight manifest has unresolved blockers", manifest.blocking_conditions);
  }
  if (timestamp < Date.parse(manifest.valid_from) || timestamp >= Date.parse(manifest.valid_until)) {
    throw new RealE2EPreflightError("manifest_expired", "Preflight manifest is outside its validity interval");
  }
  exactStrings(manifest.operations.map((operation) => operation.exact_resource), "planned operation resources");
  if (manifest.operations.some((operation) => !Number.isFinite(operation.conservative_amount) || operation.conservative_amount < 0)) {
    throw new RealE2EPreflightError("invalid_conservative_amount", "Every operation requires an explicit conservative zero or paid amount");
  }
}

export class RealE2EPreflightCoordinator {
  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  createManifest(draft: PreflightManifestDraft): PreflightManifest {
    const manifest = PreflightManifestSchema.parse({
      ...draft,
      manifest_sha256: calculatePreflightManifestChecksum(draft),
    });
    for (const resource of manifest.resources) assertExactLocator(resource.exact_locator);
    return manifest;
  }

  async validateOffline(
    manifestInput: PreflightManifest,
    context: OfflinePreflightContext,
    requestedAt = this.now(),
  ): Promise<VerifiedOfflinePreflight> {
    const manifest = parsePreflightManifest(JSON.stringify(manifestInput));
    assertManifestReady(manifest, requestedAt);
    assertRuntimeConfiguration(manifest, context);

    if (context.artifactRoots.length === 0) {
      throw new RealE2EPreflightError("artifact_root_missing", "At least one local artifact root is required");
    }
    const canonicalRoots = await Promise.all(context.artifactRoots.map(async (root) => realpath(resolve(root))));
    const identificationReference = manifest.identification_result;
    if (context.identificationResult.artifactId !== identificationReference.artifact_id
      || context.identificationResult.sha256.toLowerCase() !== identificationReference.sha256.toLowerCase()) {
      throw new RealE2EPreflightError("identification_reference_mismatch", "Manifest identification reference does not match local configuration");
    }
    const identificationArtifact = await verifyLocalArtifact(context.identificationResult, canonicalRoots);
    let identificationJson: unknown;
    try {
      identificationJson = JSON.parse(Buffer.from(identificationArtifact.bytes).toString("utf8")) as unknown;
    } catch (error) {
      throw new RealE2EPreflightError("identification_invalid_json", "Stored IdentificationResult is not valid JSON", [], { cause: error });
    }
    const identification = IdentificationResultSchema.safeParse(identificationJson);
    if (!identification.success) {
      throw new RealE2EPreflightError(
        "identification_invalid",
        "Stored IdentificationResult does not match its versioned contract",
        identification.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      );
    }
    if (identification.data.schema_version !== identificationReference.schema_version
      || !context.supportedIdentificationSchemaVersions.includes(identification.data.schema_version)) {
      throw new RealE2EPreflightError(
        "identification_version_unsupported",
        `Unsupported IdentificationResult schema version ${identification.data.schema_version}`,
      );
    }

    const localPhotographs = new Map(context.photographs.map((photograph) => [photograph.artifactId, photograph] as const));
    if (localPhotographs.size !== context.photographs.length || manifest.photographs.length !== context.photographs.length) {
      throw new RealE2EPreflightError("photograph_scope_mismatch", "Manifest and local photograph sets must match exactly");
    }
    const verifiedArtifactPaths = [identificationArtifact.path];
    for (const photograph of manifest.photographs) {
      const local = localPhotographs.get(photograph.artifact_id);
      if (local === undefined || local.sha256.toLowerCase() !== photograph.sha256.toLowerCase()) {
        throw new RealE2EPreflightError("photograph_scope_mismatch", `Photograph ${photograph.artifact_id} does not match local configuration`);
      }
      verifiedArtifactPaths.push((await verifyLocalArtifact(local, canonicalRoots)).path);
    }

    return { manifest, identificationResult: identification.data, verifiedArtifactPaths };
  }

  async admit(
    input: {
      readonly manifest: PreflightManifest;
      readonly review: PreflightReview;
      readonly authorization: BudgetAuthorization;
      readonly context: OfflinePreflightContext;
      readonly requestedAt?: string;
    },
  ): Promise<RealE2EAdmissionResult> {
    const requestedAt = input.requestedAt ?? this.now();
    const verified = await this.validateOffline(input.manifest, input.context, requestedAt);
    const review = PreflightReviewSchema.parse(input.review);
    const authorization = BudgetAuthorizationSchema.parse(input.authorization);

    if (Date.parse(review.reviewed_at) < Date.parse(verified.manifest.created_at)) {
      throw new RealE2EPreflightError("review_before_manifest", "Manifest review predates the immutable manifest");
    }
    if (review.decision !== "approved") {
      throw new RealE2EPreflightError("review_not_approved", "The exact manifest requires explicit approved review");
    }
    if (Date.parse(authorization.created_at) <= Date.parse(review.reviewed_at)) {
      throw new RealE2EPreflightError("authorization_not_subsequent", "Budget authorization must be created after manifest review");
    }

    const admission = RealE2EAdmissionSchema.safeParse({
      schema_version: verified.manifest.schema_version,
      id: `admission:${verified.manifest.id}:${authorization.id}`,
      manifest: verified.manifest,
      review,
      authorization,
      requested_at: requestedAt,
      decision: "admitted",
      blocker_codes: [],
    });
    if (!admission.success) {
      throw new RealE2EPreflightError(
        "admission_rejected",
        "Reviewed manifest and BudgetAuthorization do not admit the real E2E run",
        admission.error.issues.map((issue) => `${issue.path.join(".") || "admission"}: ${issue.message}`),
      );
    }

    return { ...verified, review, authorization, requestedAt };
  }
}
