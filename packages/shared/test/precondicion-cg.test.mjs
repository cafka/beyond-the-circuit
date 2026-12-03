import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { IdentificationResultSchema, SCHEMA_VERSION } from "../src/contrato.ts";
import {
  buildBaselineRecord,
  evaluateExecutionPrecondition,
  parseJsonBytes,
  persistPreconditionRecord,
  preserveValidationBaseline,
  sha256,
} from "../../../scripts/lib/precondicion-cg.mjs";

const schema = z.strictObject({
  schema_version: z.literal("1.0"),
  identidad: z.strictObject({ fabricante: z.string(), modelo_comercial: z.string() }),
});

const approvedManifest = (inputPath, checksum) => ({
  schema_version: "1.0",
  scope: {
    supersedes_modules_a_b_priority: true,
    single_vertical_modules_c_g_spec_approved: true,
    authorization_source: "test authorization",
  },
  expected_identity: { fabricante: "Raspberry Pi", modelo_comercial: "Raspberry Pi 5" },
  identification_result: { path: inputPath, sha256: checksum },
});

async function evaluate(workspaceRoot, manifest) {
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  return evaluateExecutionPrecondition({
    workspaceRoot,
    manifest,
    manifestBytes,
    identificationSchema: schema,
    supportedSchemaVersion: "1.0",
  });
}

async function writeSuccessfulValidation(validationDirectory) {
  const state = { huella: "ABC123", exito: true, alcance: "completo", fecha: "2026-12-03 01:18:21", aprobadas: 284, fallidas: 0 };
  await mkdir(validationDirectory, { recursive: true });
  await writeFile(path.join(validationDirectory, "estado.json"), `${JSON.stringify(state)}\n`);
  await writeFile(path.join(validationDirectory, "ultimo-informe.md"), "Huella del código: ABC123\nPruebas: 284 aprobadas, 0 fallidas\n");
}

describe("Modules C-G execution precondition", () => {
  it("approves only a present, checksummed, compatible exact Raspberry Pi 5 result", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "btc-precondition-"));
    await mkdir(path.join(root, "inputs"));
    const bytes = Buffer.from(JSON.stringify({
      schema_version: "1.0",
      identidad: { fabricante: "Raspberry Pi", modelo_comercial: "Raspberry Pi 5" },
    }));
    await writeFile(path.join(root, "inputs", "result.json"), bytes);

    const result = await evaluate(root, approvedManifest("inputs/result.json", sha256(bytes)));

    expect(result.result).toBe("approved");
    expect(result.blockers).toEqual([]);
    expect(result.identification_result).toMatchObject({
      actual_sha256: sha256(bytes),
      schema_version: "1.0",
      compatible: true,
      identity_matches: true,
    });
    expect(result.external_operations).toBe(0);
    expect(result.paid_service_calls).toBe(0);
  });

  it("fails closed with exact blockers when approval and input confirmations are absent", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "btc-precondition-"));
    const result = await evaluate(root, { scope: {}, identification_result: null });

    expect(result.result).toBe("blocked");
    expect(result.blockers.map(({ code }) => code)).toEqual([
      "scope_supersession_unconfirmed",
      "spec_execution_unapproved",
      "authorization_source_missing",
      "identification_result_path_missing",
      "identification_result_checksum_missing",
    ]);
    expect(result.external_operations).toBe(0);
  });

  it("reports identification_result_path_missing independently and performs no external work", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "btc-precondition-"));
    const manifest = approvedManifest("", "0".repeat(64));

    const result = await evaluate(root, manifest);

    expect(result.result).toBe("blocked");
    expect(result.blockers.map(({ code }) => code)).toEqual(["identification_result_path_missing"]);
    expect(result.identification_result.path).toBe("");
    expect(result.external_operations).toBe(0);
    expect(result.paid_service_calls).toBe(0);
  });

  it("reports identification_result_checksum_missing independently while preserving the inspected input", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "btc-precondition-"));
    const bytes = Buffer.from(JSON.stringify({
      schema_version: "1.0",
      identidad: { fabricante: "Raspberry Pi", modelo_comercial: "Raspberry Pi 5" },
    }));
    await writeFile(path.join(root, "result.json"), bytes);
    const manifest = approvedManifest("result.json", null);

    const result = await evaluate(root, manifest);

    expect(result.result).toBe("blocked");
    expect(result.blockers.map(({ code }) => code)).toEqual(["identification_result_checksum_missing"]);
    expect(result.identification_result).toMatchObject({
      path: "result.json",
      expected_sha256: null,
      actual_sha256: sha256(bytes),
      schema_version: "1.0",
      compatible: true,
      identity_matches: true,
    });
  });

  it("rejects checksum, schema version, contract, identity, and workspace-path mismatches", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "btc-precondition-"));
    const bytes = Buffer.from(JSON.stringify({
      schema_version: "2.0",
      identidad: { fabricante: "Other", modelo_comercial: "Other Board" },
    }));
    await writeFile(path.join(root, "result.json"), bytes);

    const mismatch = await evaluate(root, approvedManifest("result.json", "0".repeat(64)));
    expect(mismatch.blockers.map(({ code }) => code)).toEqual(expect.arrayContaining([
      "identification_result_checksum_mismatch",
      "identification_result_schema_unsupported",
      "identification_result_schema_incompatible",
      "identification_result_identity_mismatch",
    ]));

    const outside = await evaluate(root, approvedManifest("../result.json", "0".repeat(64)));
    expect(outside.blockers.map(({ code }) => code)).toContain("identification_result_path_outside_workspace");
  });

  it("builds an immutable baseline record only from a matching successful checkpoint", () => {
    const state = { huella: "ABC123", exito: true, alcance: "completo", fecha: "2026-12-03 01:18:21", aprobadas: 284, fallidas: 0 };
    const stateBytes = Buffer.from(JSON.stringify(state));
    const reportBytes = Buffer.from("Huella del código: ABC123\nPruebas: 284 aprobadas, 0 fallidas\n");

    expect(buildBaselineRecord({ state, stateBytes, reportBytes })).toMatchObject({
      result: "approved",
      validation_fingerprint: "ABC123",
      passed_tests: 284,
      failed_tests: 0,
    });
    expect(() => buildBaselineRecord({ state: { ...state, exito: false }, stateBytes, reportBytes })).toThrow(/not successful/);
    expect(() => buildBaselineRecord({ state, stateBytes, reportBytes: Buffer.from("wrong") })).toThrow(/does not match/);
  });

  it("preserves the successful baseline when a later validation state fails", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "btc-precondition-"));
    const validationDirectory = path.join(root, "logs", "validation");
    await writeSuccessfulValidation(validationDirectory);

    const baseline = await preserveValidationBaseline({ workspaceRoot: root, validationDirectory, baselineId: "spec" });
    const recordPath = path.join(validationDirectory, "baselines", "spec-ABC123.json");
    const originalRecord = await readFile(recordPath, "utf8");

    await writeFile(path.join(validationDirectory, "estado.json"), JSON.stringify({
      huella: "FAILED456",
      exito: false,
      alcance: "completo",
      fecha: "2026-12-03 02:00:00",
      aprobadas: 10,
      fallidas: 1,
    }));

    await expect(preserveValidationBaseline({ workspaceRoot: root, validationDirectory, baselineId: "spec" })).rejects.toThrow(/not successful/);
    expect(await readFile(recordPath, "utf8")).toBe(originalRecord);
    expect(parseJsonBytes(Buffer.from(originalRecord))).toMatchObject(baseline);
  });

  it("keeps the last successful precondition record when a later attempt is blocked", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "btc-precondition-"));
    const logDirectory = path.join(root, "logs");
    const approved = { schema_version: "1.0", result: "approved", validation_fingerprint: "approved-1", blockers: [] };
    const blocked = {
      schema_version: "1.0",
      result: "blocked",
      validation_fingerprint: "blocked-2",
      blockers: [{ code: "identification_result_checksum_missing", detail: "missing" }],
    };

    await persistPreconditionRecord({ logDirectory, record: approved });
    const successfulRecord = await readFile(path.join(logDirectory, "ultimo-exito.json"), "utf8");
    await persistPreconditionRecord({ logDirectory, record: blocked });

    expect(await readFile(path.join(logDirectory, "ultimo-exito.json"), "utf8")).toBe(successfulRecord);
    expect(parseJsonBytes(await readFile(path.join(logDirectory, "ultimo-intento.json")))).toMatchObject(blocked);
    expect(parseJsonBytes(await readFile(path.join(logDirectory, "ultimo-bloqueo.json")))).toMatchObject(blocked);
    const history = (await readFile(path.join(logDirectory, "historial.jsonl"), "utf8")).trim().split("\n");
    expect(history).toHaveLength(2);
  });

  it("validates the staged Raspberry Pi 5 input against the real downstream schema and pinned checksum", async () => {
    const testDirectory = path.dirname(fileURLToPath(import.meta.url));
    const workspaceRoot = path.resolve(testDirectory, "../../..");
    const manifestPath = path.join(workspaceRoot, ".kiro", "specs", "board-documentation-3d-catalog", "execution-precondition.json");
    const manifestBytes = await readFile(manifestPath);
    const manifest = parseJsonBytes(manifestBytes);

    const result = await evaluateExecutionPrecondition({
      workspaceRoot,
      manifest,
      manifestBytes,
      identificationSchema: IdentificationResultSchema,
      supportedSchemaVersion: SCHEMA_VERSION,
    });

    expect(result.result).toBe("approved");
    expect(result.blockers).toEqual([]);
    expect(result.identification_result).toMatchObject({
      path: ".kiro/specs/board-documentation-3d-catalog/inputs/raspberry-pi-5-identification-result.v1.json",
      expected_sha256: result.identification_result.actual_sha256,
      schema_version: SCHEMA_VERSION,
      compatible: true,
      identity_matches: true,
    });
  });
});
