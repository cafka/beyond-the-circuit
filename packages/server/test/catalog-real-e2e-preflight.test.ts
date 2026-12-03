import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetAuthorization, PreflightManifest, PreflightReview } from "@btc/shared";
import {
  BudgetGuard,
  OperationalRecorder,
  RealE2ERunner,
  type CatalogAnalysisRunResult,
  type RealE2EOperationEvidence,
} from "../src/catalog/application";
import {
  calculateRequestHeaderProfileChecksum,
  requestHeaderProfileReference,
  validatePublicHtmlRequestHeaderProfile,
} from "../src/catalog/infrastructure/retrieval/requestHeaderProfile";
import {
  BudgetRepository,
  OperationRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
} from "../src/catalog/infrastructure/sqlite";
import {
  DeterministicIdGenerator,
  installDenyAllNetworkGuard,
  type DenyAllNetworkGuard,
} from "./support/deterministic";
import {
  configuredConverterFromManifest,
  parseBudgetAuthorization,
  parsePreflightManifest,
  parsePreflightReview,
  RealE2EPreflightCoordinator,
  RealE2EPreflightError,
  type OfflinePreflightContext,
  type PreflightManifestDraft,
} from "../src/catalog/application/realE2EPreflightCoordinator";

const FIXTURE_ROOT = fileURLToPath(new URL("../../../fixtures/catalog/raspberry-pi-5/", import.meta.url));
const IDENTIFICATION_PATH = fileURLToPath(new URL("../../../fixtures/catalog/raspberry-pi-5/identification-result.v1.json", import.meta.url));
const PHOTO_PATH = fileURLToPath(new URL("../../../fixtures/catalog/raspberry-pi-5/artifacts/board-front.simulated.v1.svg", import.meta.url));
const NOW = "2026-12-10T13:00:00.000Z";
const LOCATOR = "https://www.raspberrypi.com/products/raspberry-pi-5/";
const ISOLATION = {
  workspace_policy: "private-artifact-workspace-v1",
  process_policy: "direct-no-shell-v1",
  network_egress_policy: "exact-publisher-allowlist-v1",
  credential_policy: "server-only-no-artifact-access-v1",
} as const;
const LIMITS = {
  network_attempts: 1,
  conversion_attempts: 1,
  concurrent_operations: 1,
  redirects: 0,
  response_bytes: 1_000_000,
  decompressed_bytes: 2_000_000,
  operation_timeout_ms: 10_000,
  converter_cpu_ms: 1_000,
  converter_output_bytes: 1_000_000,
} as const;

const STORAGE = {
  catalog_database_path: "C:/btc/catalog/catalog.sqlite",
  artifact_root: "C:/btc/catalog-artifacts",
  private_working_root: "C:/btc/catalog-workspaces",
} as const;
const GLB_LIMITS = {
  max_bytes: 1_000_000,
  max_nodes: 10_000,
  max_meshes: 5_000,
  max_materials: 5_000,
  max_buffers: 16,
  max_buffer_views: 20_000,
  max_accessors: 20_000,
  max_primitives: 20_000,
  max_triangles: 1_000_000,
  max_textures: 512,
  max_images: 512,
  max_dimension_mm: 1_000,
  allowed_extensions: [],
} as const;

function approvedRaspberryPiRequestHeaderProfile() {
  const draft = {
    schema_version: "btc-request-header-profile/1.0" as const,
    id: "raspberry-pi-public-resources",
    version: "1.0.0",
    publisher: "Raspberry Pi Ltd",
    purpose: "public_html_discovery" as const,
    approval: { status: "project_owner_approved" as const, approved_for: "Raspberry Pi Ltd" },
    headers: {
      "user-agent": "BeyondTheCircuit/0.1 (+local educational catalog; no credentials)",
      accept: "text/html,application/pdf,application/zip;q=0.9,*/*;q=0.1",
      "accept-language": "en,es;q=0.8",
      "accept-encoding": "gzip, deflate, br",
    },
  };
  return validatePublicHtmlRequestHeaderProfile({
    ...draft,
    profile_sha256: calculateRequestHeaderProfileChecksum(draft),
  });
}

let networkGuard: DenyAllNetworkGuard;

beforeEach(() => {
  networkGuard = installDenyAllNetworkGuard();
});

afterEach(() => {
  networkGuard.restore();
});

function fixture(): {
  coordinator: RealE2EPreflightCoordinator;
  context: OfflinePreflightContext;
  manifest: ReturnType<RealE2EPreflightCoordinator["createManifest"]>;
  review: PreflightReview;
  authorization: BudgetAuthorization;
} {
  const coordinator = new RealE2EPreflightCoordinator(() => NOW);
  const draft: PreflightManifestDraft = {
    schema_version: "1.0",
    preflight_contract_version: "2.0",
    id: "rpi5-real-e2e-preflight",
    version: 1,
    stage: "full_real_e2e",
    state: "ready",
    created_at: "2026-12-10T12:00:00.000Z",
    valid_from: "2026-12-10T12:00:00.000Z",
    valid_until: "2026-12-10T18:00:00.000Z",
    identification_result: {
      artifact_id: "rpi5-identification-result-v1",
      sha256: "57f300435ed9874abd02ed9a24fa751655c43e70f5573503abf0547b9f70b593",
      schema_version: "1.0",
    },
    photographs: [{
      artifact_id: "rpi5-front-photo-v1",
      sha256: "e7e8841d416926e31e8c4e6a90aec380ee9d3dddddb2befc756a32e89c54fbcf",
      label: "front",
    }],
    resources: [{
      operation_kind: "discover",
      resource_kind: "product_page",
      exact_locator: LOCATOR,
      source_adapter_id: "official-publisher-raspberry-pi",
      source_adapter_version: "1.0.0",
      publisher: "Raspberry Pi Ltd",
      official_only: true,
      accepted_media_types: ["text/html"],
    }],
    storage: STORAGE,
    converter: {
      id: "test-cad-converter",
      version: "1.0",
      executable_id: "test-converter",
      executable_version: "1.0",
      executable_path: "C:/btc/tools/test-converter.exe",
      fixed_arguments: ["--input", "{input}", "--output", "{output}"],
      shell: false,
      allowed_input_formats: ["step"],
      output_format: "glb",
    },
    glb_validation_limits: GLB_LIMITS,
    isolation: ISOLATION,
    limits: LIMITS,
    operations: [{
      operation_kind: "documentation_discovery",
      method: "GET",
      exact_resource: LOCATOR,
      required_attempts: 1,
      conservative_amount: 0,
      currency_or_credit: "USD",
    }, {
      operation_kind: "cad_conversion",
      method: null,
      exact_resource: "artifact:rpi5-official-cad",
      required_attempts: 1,
      conservative_amount: 0,
      currency_or_credit: "USD",
    }],
    conservative_totals: [{ amount: 0, currency_or_credit: "USD" }],
    required_attempt_count: 2,
    rate_basis_version: "official-free-downloads-v1",
    deterministic_prerequisite_record_id: "validation-rpi5-v1",
    required_outcome_coverage: {
      outcome: "first_acceptance_gate",
      acceptance_gate_eligible: true,
      required_official_resource_kinds: ["cad", "component_evidence"],
      required_board_faces: ["front", "rear"],
      required_component_ids: ["component-rpi5-broadcom"],
      requires_official_component_evidence: true,
      requires_selectable_component_mappings: true,
      requires_educational_cards: true,
      requires_immutable_catalog_publication: true,
    },
    blocking_conditions: [],
    known_downstream_blocking_conditions: [],
  };
  const manifest = coordinator.createManifest(draft);
  const review: PreflightReview = {
    schema_version: "1.0",
    id: "review-rpi5-v1",
    manifest_id: manifest.id,
    manifest_version: manifest.version,
    manifest_sha256: manifest.manifest_sha256,
    decision: "approved",
    reviewed_by: "project-owner",
    reviewed_at: "2026-12-10T12:05:00.000Z",
  };
  const authorization: BudgetAuthorization = {
    schema_version: "1.0",
    id: "authorization-rpi5-v1",
    kind: "real_e2e",
    state: "active",
    preflight_manifest_id: manifest.id,
    preflight_manifest_version: manifest.version,
    preflight_manifest_sha256: manifest.manifest_sha256,
    reviewed_by_review_id: review.id,
    operation_kinds: ["documentation_discovery", "cad_conversion"],
    exact_resources: [LOCATOR, "artifact:rpi5-official-cad"],
    adapter_ids_and_versions: ["official-publisher-raspberry-pi@1.0.0"],
    converter_id_and_version: "test-cad-converter@1.0",
    allowed_formats: ["step", "glb"],
    isolation: ISOLATION,
    limits: LIMITS,
    max_attempts: 2,
    max_amounts: [{ amount: 0, currency_or_credit: "USD" }],
    valid_from: "2026-12-10T12:06:00.000Z",
    valid_until: "2026-12-10T17:00:00.000Z",
    authorized_by: "project-owner",
    created_at: "2026-12-10T12:06:00.000Z",
  };
  const context: OfflinePreflightContext = {
    artifactRoots: [FIXTURE_ROOT],
    identificationResult: {
      artifactId: manifest.identification_result.artifact_id,
      path: IDENTIFICATION_PATH,
      sha256: manifest.identification_result.sha256,
    },
    photographs: [{
      artifactId: manifest.photographs[0]!.artifact_id,
      path: PHOTO_PATH,
      sha256: manifest.photographs[0]!.sha256,
    }],
    supportedIdentificationSchemaVersions: ["1.0"],
    sourceAdapters: [{
      id: "official-publisher-raspberry-pi",
      version: "1.0.0",
      resourceKinds: ["product_page"],
    }],
    storage: STORAGE,
    converter: {
      id: "test-cad-converter",
      version: "1.0",
      executableId: "test-converter",
      executableVersion: "1.0",
      executablePath: "C:/btc/tools/test-converter.exe",
      fixedArguments: ["--input", "{input}", "--output", "{output}"],
      shell: false,
      allowedInputFormats: ["step"],
      outputFormat: "glb",
    },
    glbValidationLimits: GLB_LIMITS,
    isolation: ISOLATION,
    limits: LIMITS,
    deterministicPrerequisiteRecordId: "validation-rpi5-v1",
  };
  return { coordinator, context, manifest, review, authorization };
}

describe("real E2E offline preflight", () => {
  it("parses checksum-bound manifest, review, and authorization contracts", () => {
    const { manifest, review, authorization } = fixture();
    expect(parsePreflightManifest(JSON.stringify(manifest))).toEqual(manifest);
    expect(parsePreflightReview(JSON.stringify(review))).toEqual(review);
    expect(parseBudgetAuthorization(JSON.stringify(authorization))).toEqual(authorization);

    expect(() => parsePreflightManifest(JSON.stringify({ ...manifest, rate_basis_version: "changed-after-review" })))
      .toThrowError(RealE2EPreflightError);
  });

  it("accepts the exact manifest converter configuration projected into the offline runtime context", async () => {
    const { coordinator, context, manifest } = fixture();
    const converter = manifest.converter;
    expect(converter).toBeDefined();

    await expect(coordinator.validateOffline(manifest, {
      ...context,
      converter: configuredConverterFromManifest(converter!),
    }, NOW)).resolves.toMatchObject({
      manifest: { manifest_sha256: manifest.manifest_sha256 },
    });
  });

  it("rejects one fixed-argument mismatch in the projected offline converter configuration", async () => {
    const { coordinator, context, manifest } = fixture();
    const converter = manifest.converter;
    expect(converter).toBeDefined();
    const configured = configuredConverterFromManifest(converter!);

    await expect(coordinator.validateOffline(manifest, {
      ...context,
      converter: {
        ...configured,
        fixedArguments: [...configured.fixedArguments.slice(0, -1), "{different-output}"],
      },
    }, NOW)).rejects.toMatchObject({ code: "converter_mismatch" });
  });

  it("matches the approved profile to Raspberry Pi Ltd and rejects another publisher", async () => {
    const { coordinator, context, manifest } = fixture();
    const profile = approvedRaspberryPiRequestHeaderProfile();
    const reference = requestHeaderProfileReference(profile);
    const { manifest_sha256: _baseChecksum, ...baseDraft } = manifest;
    const matchingManifest = coordinator.createManifest({
      ...baseDraft,
      resources: baseDraft.resources.map((resource) => ({
        ...resource,
        request_header_profile: reference,
      })),
    });
    const matchingContext: OfflinePreflightContext = {
      ...context,
      requestHeaderProfiles: [profile],
    };

    await expect(coordinator.validateOffline(matchingManifest, matchingContext, NOW)).resolves.toMatchObject({
      manifest: { manifest_sha256: matchingManifest.manifest_sha256 },
    });

    const { manifest_sha256: _matchingChecksum, ...matchingDraft } = matchingManifest;
    const nonmatchingManifest = coordinator.createManifest({
      ...matchingDraft,
      resources: matchingDraft.resources.map((resource) => ({
        ...resource,
        publisher: "Other Publisher Ltd",
      })),
    });
    await expect(coordinator.validateOffline(nonmatchingManifest, matchingContext, NOW)).rejects.toMatchObject({
      code: "request_header_profile_mismatch",
    });
  });

  it("admits only the exact local IdentificationResult and a subsequent non-broadened authorization", async () => {
    const { coordinator, context, manifest, review, authorization } = fixture();
    const admitted = await coordinator.admit({ manifest, review, authorization, context, requestedAt: NOW });
    expect(admitted.identificationResult.id).toBe("fff03199-2bf0-4636-af38-b49c3b0e51c0");
    expect(admitted.identificationResult.identidad?.modelo_comercial).toBe("Raspberry Pi 5");
    expect(admitted.verifiedArtifactPaths).toHaveLength(2);

    await expect(coordinator.admit({
      manifest,
      review,
      authorization: { ...authorization, max_attempts: 3 },
      context,
      requestedAt: NOW,
    })).rejects.toMatchObject({ code: "admission_rejected" });
  });
});

const READY_RESULT: CatalogAnalysisRunResult = {
  analysisVersionId: "analysis-real-e2e-1",
  jobId: "job-real-e2e-1",
  state: "ready",
  currentStep: null,
  catalogEntryId: "catalog-entry-real-e2e-1",
  failure: null,
};

function createRunner(
  preflight: RealE2EPreflightCoordinator,
  evidence: readonly RealE2EOperationEvidence[],
): {
  readonly runner: RealE2ERunner;
  readonly start: ReturnType<typeof vi.fn>;
  readonly listForRun: ReturnType<typeof vi.fn>;
} {
  const start = vi.fn(async () => READY_RESULT);
  const listForRun = vi.fn(async () => evidence);
  return {
    runner: new RealE2ERunner({
      preflight,
      orchestrator: { start },
      operationEvidence: { listForRun },
      publicBaseUrl: "https://catalog.example.invalid/",
      nextCorrelationId: () => "real-e2e-correlation-1",
    }),
    start,
    listForRun,
  };
}

describe("real E2E deterministic admission and reporting", () => {
  it("rejects incomplete, unreviewed, checksum-mismatched, missing, mismatched, expired, and broadened inputs before adapters", async () => {
    const cases: Array<{
      readonly name: string;
      readonly mutate: (base: ReturnType<typeof fixture>) => Parameters<RealE2ERunner["run"]>[0];
    }> = [
      {
        name: "incomplete preflight",
        mutate: (base) => ({
          ...base,
          manifest: { ...base.manifest, resources: [] } as unknown as PreflightManifest,
          requestedAt: NOW,
        }),
      },
      {
        name: "checksum-mismatched preflight",
        mutate: (base) => ({
          ...base,
          manifest: { ...base.manifest, manifest_sha256: "f".repeat(64) },
          requestedAt: NOW,
        }),
      },
      {
        name: "unreviewed preflight",
        mutate: (base) => ({
          ...base,
          review: undefined as unknown as PreflightReview,
          requestedAt: NOW,
        }),
      },
      {
        name: "missing authorization",
        mutate: (base) => ({
          ...base,
          authorization: undefined as unknown as BudgetAuthorization,
          requestedAt: NOW,
        }),
      },
      {
        name: "mismatched authorization",
        mutate: (base) => ({
          ...base,
          authorization: { ...base.authorization, preflight_manifest_sha256: "e".repeat(64) },
          requestedAt: NOW,
        }),
      },
      {
        name: "expired authorization",
        mutate: (base) => ({
          ...base,
          authorization: { ...base.authorization, valid_until: "2026-12-10T12:59:00.000Z" },
          requestedAt: NOW,
        }),
      },
      {
        name: "broadened authorization",
        mutate: (base) => ({
          ...base,
          authorization: { ...base.authorization, max_attempts: 3 },
          requestedAt: NOW,
        }),
      },
    ];

    for (const testCase of cases) {
      const base = fixture();
      const harness = createRunner(base.coordinator, []);
      await expect(harness.runner.run(testCase.mutate(base)), testCase.name).rejects.toBeDefined();
      expect(harness.start, testCase.name).not.toHaveBeenCalled();
      expect(harness.listForRun, testCase.name).not.toHaveBeenCalled();
    }
  });

  it("reserves the exact admitted zero-cost operation before the fake DNS or connection boundary", async () => {
    const temporary = createTemporaryCatalogDatabase({ prefix: "btc-real-e2e-reservation" });
    try {
      runCatalogMigrations(temporary.connection);
      const base = fixture();
      new BudgetRepository(temporary.connection).saveAuthorization(base.authorization);
      const ids = new DeterministicIdGenerator("real-e2e");
      const guard = new BudgetGuard({
        connection: temporary.connection,
        recorder: new OperationalRecorder({ repository: new OperationRepository(temporary.connection) }),
        now: () => NOW,
        nextId: ids.next,
      });
      let reservationId: string | null = null;
      const dnsOrConnectionBoundary = vi.fn();
      const orchestrator = {
        start: vi.fn(async (_identificationResult: unknown, input: { readonly authorizationId: string }) => {
          await guard.invoke({
            authorizationId: input.authorizationId,
            operationId: "real-e2e-discovery-1",
            operationKind: "documentation_discovery",
            exactResource: LOCATOR,
            adapterIdAndVersion: "official-publisher-raspberry-pi@1.0.0",
            converterIdAndVersion: null,
            format: null,
            conservativeAmount: 0,
            currencyOrCredit: "USD",
            isolation: ISOLATION,
            limits: LIMITS,
            correlationId: "real-e2e-correlation-1",
            analysisVersionId: READY_RESULT.analysisVersionId,
          }, (capability) => {
            expect(temporary.connection.prepare(
              "SELECT authorization_id, operation_kind, exact_resource, reserved_amount, currency_or_credit, state FROM attempt_reservations WHERE operation_id = ?",
            ).get([capability.operationId])).toEqual({
              authorization_id: base.authorization.id,
              operation_kind: "documentation_discovery",
              exact_resource: LOCATOR,
              reserved_amount: 0,
              currency_or_credit: "USD",
              state: "reserved",
            });
            expect(temporary.connection.prepare(
              "SELECT kind, reserved_amount FROM credit_records WHERE reservation_id = ?",
            ).get([capability.reservationId])).toEqual({ kind: "reservation", reserved_amount: 0 });
            reservationId = capability.reservationId;
            dnsOrConnectionBoundary(capability);
            return { value: "official source inspected", providerUsage: [] };
          });
          return READY_RESULT;
        }),
      };
      const runner = new RealE2ERunner({
        preflight: base.coordinator,
        orchestrator,
        operationEvidence: {
          listForRun: async () => [{
            operationKind: "documentation_discovery",
            exactResource: LOCATOR,
            classification: "real",
            succeeded: true,
            reservationId,
            detail: null,
          }],
        },
        publicBaseUrl: "https://catalog.example.invalid/",
        nextCorrelationId: () => "real-e2e-correlation-1",
      });

      const report = await runner.run({
        manifest: base.manifest,
        review: base.review,
        authorization: base.authorization,
        context: base.context,
        requestedAt: NOW,
      });

      expect(dnsOrConnectionBoundary).toHaveBeenCalledOnce();
      expect(reservationId).not.toBeNull();
      expect(report.classification).toBe("unvalidated");
      expect(report.steps.map((step) => step.classification)).toEqual(["real", "skipped", "failed"]);
    } finally {
      temporary.close();
    }
  });

  it("keeps itemized real-operation statuses truthful and never promotes simulation to real", async () => {
    const evidence = (classification: RealE2EOperationEvidence["classification"], succeeded: boolean) => ([{
      operationKind: "documentation_discovery" as const,
      exactResource: LOCATOR,
      classification,
      succeeded,
      reservationId: "reservation-real-e2e-1",
      detail: succeeded ? null : "fake operation failure",
    }, {
      operationKind: "cad_conversion" as const,
      exactResource: "artifact:rpi5-official-cad",
      classification,
      succeeded,
      reservationId: "reservation-real-e2e-2",
      detail: succeeded ? null : "fake operation failure",
    }]);
    const run = async (items: readonly RealE2EOperationEvidence[]) => {
      const base = fixture();
      return createRunner(base.coordinator, items).runner.run({
        manifest: base.manifest,
        review: base.review,
        authorization: base.authorization,
        context: base.context,
        requestedAt: NOW,
      });
    };

    const real = await run(evidence("real", true));
    const skipped = await run([]);
    const failed = await run(evidence("failed", false));
    const simulated = await run(evidence("simulated", true));

    expect(real.steps.map((step) => step.classification)).toEqual(["real", "real", "real"]);
    expect(skipped.steps.map((step) => step.classification)).toEqual(["skipped", "skipped", "failed"]);
    expect(failed.steps.map((step) => step.classification)).toEqual(["failed", "failed", "failed"]);
    expect(simulated.steps.map((step) => step.classification)).toEqual(["simulated", "simulated", "failed"]);
    expect([skipped.classification, failed.classification, simulated.classification]).toEqual([
      "unvalidated",
      "unvalidated",
      "unvalidated",
    ]);
    expect(simulated.steps.every((step) => step.classification !== "real")).toBe(true);
  });

  it("rejects credential-bearing projections and does not copy backend credentials into admitted output", async () => {
    const SECRET = "credential-do-not-persist-19-4";
    const base = fixture();
    const { manifest_sha256: _manifestChecksum, ...draft } = base.manifest;
    const credentialLocator = `https://www.raspberrypi.com/products/raspberry-pi-5/?api_key=${SECRET}`;

    expect(() => base.coordinator.createManifest({
      ...draft,
      resources: draft.resources.map((resource) => ({ ...resource, exact_locator: credentialLocator })),
      operations: draft.operations.map((operation) => ({ ...operation, exact_resource: credentialLocator })),
    })).toThrowError(RealE2EPreflightError);
    expect(() => parsePreflightManifest(JSON.stringify({ ...base.manifest, credentials: SECRET }))).toThrow();
    expect(() => parsePreflightReview(JSON.stringify({ ...base.review, credentials: SECRET }))).toThrow();
    expect(() => parseBudgetAuthorization(JSON.stringify({ ...base.authorization, credentials: SECRET }))).toThrow();

    const harness = createRunner(base.coordinator, [{
      operationKind: "documentation_discovery",
      exactResource: LOCATOR,
      classification: "real",
      succeeded: true,
      reservationId: "reservation-real-e2e-1",
      detail: null,
    }]);
    const report = await harness.runner.run({
      manifest: base.manifest,
      review: base.review,
      authorization: base.authorization,
      context: {
        ...base.context,
        sourceAdapters: base.context.sourceAdapters.map((adapter) => ({ ...adapter, credentials: SECRET })),
      },
      requestedAt: NOW,
    });

    expect(JSON.stringify(report)).not.toContain(SECRET);
    expect(JSON.stringify(report.admission.manifest)).not.toMatch(/credentials|api[_-]?key|authorization\s*:/i);
    expect(JSON.stringify(report.admission.review)).not.toMatch(/credentials|api[_-]?key|authorization\s*:/i);
    expect(JSON.stringify(report.admission.authorization)).not.toMatch(/credentials|api[_-]?key|password|secret/i);
  });
});