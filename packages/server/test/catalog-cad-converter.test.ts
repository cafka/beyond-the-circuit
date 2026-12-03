import { createHash } from "node:crypto";
import { readdir, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperationLimits, SourceRecord } from "@btc/shared";
import {
  ArtifactLifecycleCoordinator,
  DenyAllBudgetGuard,
  OperationalRecorder,
} from "../src/catalog/application";
import { InMemoryArtifactStore } from "../src/catalog/infrastructure/artifacts";
import {
  DeterministicFakeCadConverter,
  IsolatedProcessCadConverter,
  type DirectProcessInvocation,
  type DirectProcessResult,
  type DirectProcessRunner,
} from "../src/catalog/infrastructure/conversion";
import {
  ArtifactMetadataRepository,
  OperationRepository,
  ProvenanceRepository,
  SourceRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type TemporaryCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";
import type {
  ArtifactStore,
  CadConversionRequest,
} from "../src/catalog/ports";
import {
  createTemporaryTestDirectory,
  type TemporaryTestDirectory,
} from "./support/deterministic";

const NOW = "2026-12-06T12:00:00.000Z";
const LOCATOR = "https://official.example.invalid/board.step";
const LIMITS: OperationLimits = {
  network_attempts: 0,
  conversion_attempts: 1,
  concurrent_operations: 1,
  redirects: 0,
  response_bytes: 1,
  decompressed_bytes: 1,
  operation_timeout_ms: 500,
  converter_cpu_ms: 250,
  converter_output_bytes: 4_096,
};
const SCOPE = {
  manufacturer: "Fixture Electronics",
  family: null,
  commercial_model: "Generic Board",
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
} as const;

const activeDatabases: TemporaryCatalogDatabase[] = [];
const activeDirectories: TemporaryTestDirectory[] = [];

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* (): AsyncGenerator<Uint8Array> { yield bytes; })();
}

class FakeRunner implements DirectProcessRunner {
  readonly calls: DirectProcessInvocation[] = [];

  constructor(
    private readonly execute: (invocation: DirectProcessInvocation) => Promise<DirectProcessResult>,
  ) {}

  async run(invocation: DirectProcessInvocation): Promise<DirectProcessResult> {
    this.calls.push(invocation);
    return this.execute(invocation);
  }
}

interface Harness {
  readonly database: TemporaryCatalogDatabase;
  readonly directory: TemporaryTestDirectory;
  readonly store: ArtifactStore;
  readonly lifecycle: ArtifactLifecycleCoordinator;
  readonly recorder: OperationalRecorder;
  readonly request: CadConversionRequest;
}

async function setup(name: string): Promise<Harness> {
  const database = createTemporaryCatalogDatabase({ prefix: `btc-cad-converter-${name}` });
  activeDatabases.push(database);
  runCatalogMigrations(database.connection);
  database.connection.prepare(
    `INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at)
     VALUES ('analysis-1', '1.0', 'rules-1', 'draft', ?)`,
  ).run([NOW]);

  const directory = await createTemporaryTestDirectory(`btc-cad-converter-${name}`);
  activeDirectories.push(directory);
  const store = new InMemoryArtifactStore({ maxArtifactBytes: 16_384, now: () => new Date(NOW) });
  const lifecycle = new ArtifactLifecycleCoordinator({
    store,
    connection: database.connection,
    maxSweepBatch: 4,
    now: () => new Date(NOW),
  });
  const inputBytes = new TextEncoder().encode("deterministic stored CAD fixture");
  const inputSha256 = sha256(inputBytes);
  await lifecycle.storeAndActivate({
    schemaVersion: "1.0",
    artifactId: "cad-input-1",
    mediaType: "model/step",
    createdAt: NOW,
    bytes: stream(inputBytes),
    expectation: { maxBytes: inputBytes.byteLength, expectedSha256: inputSha256 },
  });

  const sources = new SourceRepository(database.connection);
  const source: SourceRecord = {
    schema_version: "1.0",
    id: "source-1",
    analysis_version_id: "analysis-1",
    publisher: "Fixture Electronics",
    official: true,
    locator: LOCATOR,
    resource_kind: "cad",
    publication_date: null,
    applicability: SCOPE,
    created_at: NOW,
    accessed_at: null,
    retrieval_result: null,
  };
  sources.save(source);
  sources.recordAttempt({
    schema_version: "1.0",
    id: "attempt-1",
    source_id: source.id,
    operation_id: "retrieval-1",
    started_at: NOW,
    duration_ms: 1,
    result: "ok",
    failure: null,
    artifact_id: "cad-input-1",
  });

  let operationSequence = 0;
  const recorder = new OperationalRecorder({ repository: new OperationRepository(database.connection) });
  return {
    database,
    directory,
    store,
    lifecycle,
    recorder,
    request: {
      schemaVersion: "1.0",
      analysisVersionId: "analysis-1",
      operationId: "conversion-1",
      correlationId: "correlation-1",
      input: { artifactId: "cad-input-1", sha256: inputSha256, format: "step" },
      parameters: { version: "params-1", values: { label: "safe" } },
      limits: LIMITS,
      authorization: null,
      provenance: { sourceIds: [source.id], resourceAttemptIds: ["attempt-1"] },
      outputArtifactId: "glb-candidate-1",
      provenanceId: "conversion-provenance-1",
      artifactLinkId: "geometry-link-1",
    },
  };
}

function processConverter(
  harness: Harness,
  runner: DirectProcessRunner,
  overrides: Partial<ConstructorParameters<typeof IsolatedProcessCadConverter>[0]> = {},
): IsolatedProcessCadConverter {
  let sequence = 0;
  return new IsolatedProcessCadConverter({
    id: "fixture-process-converter",
    version: "1.0",
    executableId: "fixture-executable",
    executableVersion: "2.0",
    executablePath: harness.directory.path("trusted-converter.exe"),
    privateWorkingRoot: harness.directory.path("private-work"),
    inputFormats: [{ format: "step", extension: "step" }],
    parameterSets: [{
      version: "params-1",
      rules: {
        label: {
          type: "string",
          allowedValues: ["safe", "$(touch owned); & whoami"],
        },
      },
    }],
    fixedEnvironment: { LANG: "C", TZ: "UTC" },
    maxInputBytes: 4_096,
    buildArguments: ({ inputPath, outputPath, parameters }) => [
      "--input", inputPath,
      "--output", outputPath,
      "--label", String(parameters.label),
    ],
    runner,
    store: harness.store,
    artifactLifecycle: harness.lifecycle,
    connection: harness.database.connection,
    recorder: harness.recorder,
    clock: { now: () => new Date(NOW) },
    nextId: () => `conversion-operation-${++sequence}`,
    ...overrides,
  });
}

function successfulResult(): Omit<DirectProcessResult, "diagnostics"> {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cpuLimitExceeded: false,
    outputLimitExceeded: false,
    durationMs: 7,
  };
}

afterEach(async () => {
  for (const database of activeDatabases.splice(0)) database.close();
  await Promise.all(activeDirectories.splice(0).map((directory) => directory.cleanup()));
});

describe("IsolatedProcessCadConverter", () => {
  it("passes allow-listed values as direct arguments with no shell or inherited environment", async () => {
    const harness = await setup("arguments");
    const runner = new FakeRunner(async (invocation) => {
      await writeFile(invocation.outputPath, new TextEncoder().encode("unvalidated GLB candidate"));
      return { ...successfulResult(), diagnostics: { stdout: "ok", stderr: "", truncated: false } };
    });
    const converter = processConverter(harness, runner);
    const hostile = "$(touch owned); & whoami";

    const result = await converter.convert({
      ...harness.request,
      parameters: { version: "params-1", values: { label: hostile } },
    }, new AbortController().signal);

    expect(result).toMatchObject({ ok: true, manifest: { validationStatus: "not_validated" } });
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({
      shell: false,
      environment: { LANG: "C", TZ: "UTC" },
    });
    expect(runner.calls[0]?.arguments).toContain(hostile);
    expect(runner.calls[0]?.arguments.filter((argument) => argument === hostile)).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(harness.directory.path());
    expect(await readdir(harness.directory.path("private-work"))).toEqual([]);
  });

  it.each([
    {
      label: "timeout",
      process: { ...successfulResult(), exitCode: null, timedOut: true },
      code: "operation_timeout",
    },
    {
      label: "output size",
      process: { ...successfulResult(), exitCode: null, outputLimitExceeded: true },
      code: "output_size_exceeded",
    },
  ] as const)("fails closed on $label and removes the private workspace", async ({ process, code }) => {
    const harness = await setup(code);
    const runner = new FakeRunner(async (invocation) => ({
      ...process,
      diagnostics: {
        stdout: "x".repeat(10_000),
        stderr: `private=${invocation.workingDirectory}`,
        truncated: true,
      },
    }));
    const converter = processConverter(harness, runner, { diagnosticBytes: 64 });

    const result = await converter.convert(harness.request, new AbortController().signal);

    expect(result).toMatchObject({ ok: false, code, diagnostics: { truncated: true } });
    expect(result.diagnostics.stdout.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(result)).not.toContain(harness.directory.path());
    expect(new ArtifactMetadataRepository(harness.database.connection).getById("glb-candidate-1")).toBeNull();
    expect(await readdir(harness.directory.path("private-work"))).toEqual([]);
  });

  it("does not invoke a paid or network-backed converter without authorization", async () => {
    const harness = await setup("authorization");
    const runner = new FakeRunner(vi.fn(async () => ({
      ...successfulResult(),
      diagnostics: { stdout: "", stderr: "", truncated: false },
    })));
    const converter = processConverter(harness, runner, {
      budgetGuard: new DenyAllBudgetGuard(),
      externalOperation: {
        exactResource: "converter://fixture-process-converter/1.0",
        conservativeAmount: 0,
        currencyOrCredit: "credit",
      },
    });

    const result = await converter.convert(harness.request, new AbortController().signal);

    expect(result).toMatchObject({ ok: false, code: "authorization_required" });
    expect(runner.calls).toEqual([]);
  });
});

describe("DeterministicFakeCadConverter", () => {
  it("stores a reproducible GLB candidate with complete conversion provenance", async () => {
    const harness = await setup("fake");
    let sequence = 0;
    const converter = new DeterministicFakeCadConverter({
      id: "fake-converter",
      version: "1.0",
      inputFormats: ["step"],
      parameterSets: [{
        version: "params-1",
        rules: { label: { type: "string", allowedValues: ["safe"] } },
      }],
      store: harness.store,
      artifactLifecycle: harness.lifecycle,
      connection: harness.database.connection,
      recorder: harness.recorder,
      clock: { now: () => new Date(NOW) },
      nextId: () => `fake-operation-${++sequence}`,
    });

    const result = await converter.convert(harness.request, new AbortController().signal);

    expect(result).toMatchObject({
      ok: true,
      artifact: { id: "glb-candidate-1", state: "active", media_type: "model/gltf-binary" },
      manifest: {
        converterId: "fake-converter",
        converterVersion: "1.0",
        engineId: "fake-converter",
        engineVersion: "1.0",
        inputArtifactId: "cad-input-1",
        validationStatus: "not_validated",
      },
    });
    if (!result.ok) throw new Error("Expected fake conversion to produce a candidate");
    const stored = await harness.store.open(result.artifact.store_key);
    const chunks: Uint8Array[] = [];
    for await (const chunk of stored.bytes) chunks.push(chunk);
    const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    expect(bytes.subarray(0, 4).toString("ascii")).toBe("glTF");
    expect(result.manifest.outputSha256).toBe(sha256(bytes));

    expect(new ProvenanceRepository(harness.database.connection).getById("conversion-provenance-1"))
      .toMatchObject({
        kind: "conversion",
        source_ids: ["source-1"],
        source_locators: [LOCATOR],
        resource_attempt_ids: ["attempt-1"],
        artifact_ids: ["cad-input-1", "glb-candidate-1"],
        artifact_checksums: [harness.request.input.sha256, result.artifact.sha256],
        transformations: [{
          kind: "cad_to_glb_candidate",
          tool_id: "fake-converter",
          tool_version: "1.0",
          input_checksums: [harness.request.input.sha256],
          output_checksum: result.artifact.sha256,
        }],
        adapters: [{ id: "fake-converter", version: "1.0" }],
      });
    expect(new ArtifactMetadataRepository(harness.database.connection).listLinks(result.artifact.id))
      .toEqual([expect.objectContaining({ role: "geometry_output", provenance_id: "conversion-provenance-1" })]);
    expect(harness.database.connection.prepare(
      "SELECT result, json_extract(metadata_json, '$.validation_status') AS validation_status FROM operational_records WHERE kind = 'cad_conversion'",
    ).get()).toEqual({ result: "succeeded", validation_status: "not_validated" });
  });
});
