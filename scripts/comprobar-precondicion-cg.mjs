import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IdentificationResultSchema, SCHEMA_VERSION } from "../packages/shared/src/contrato.ts";
import {
  atomicWrite,
  evaluateExecutionPrecondition,
  parseJsonBytes,
  persistPreconditionRecord,
  preserveValidationBaseline,
} from "./lib/precondicion-cg.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(scriptDirectory, "..");
const manifestRelativePath = process.argv[2] ?? ".kiro/specs/board-documentation-3d-catalog/execution-precondition.json";
const manifestPath = path.resolve(workspaceRoot, manifestRelativePath);
const preconditionLogDirectory = path.join(workspaceRoot, "logs", "precondicion-cg");
const validationDirectory = path.join(workspaceRoot, "logs", "validacion");

async function main() {
  const baseline = await preserveValidationBaseline({
    workspaceRoot,
    validationDirectory,
    baselineId: "board-documentation-3d-catalog",
  });
  const manifestBytes = await readFile(manifestPath);
  const manifest = parseJsonBytes(manifestBytes);
  const evaluation = await evaluateExecutionPrecondition({
    workspaceRoot,
    manifest,
    manifestBytes,
    identificationSchema: IdentificationResultSchema,
    supportedSchemaVersion: SCHEMA_VERSION,
  });
  const record = {
    ...evaluation,
    recorded_at: new Date().toISOString(),
    manifest_path: path.relative(workspaceRoot, manifestPath).replaceAll("\\", "/"),
    baseline,
  };
  await persistPreconditionRecord({ logDirectory: preconditionLogDirectory, record });

  if (record.result === "approved") {
    console.log(`PRECONDICION C-G APROBADA: ${record.validation_fingerprint}`);
    return;
  }

  console.error(`PRECONDICION C-G BLOQUEADA: ${record.blockers.map(({ code }) => code).join(", ")}`);
  process.exitCode = 2;
}

main().catch(async (error) => {
  const failure = {
    schema_version: "1.0",
    kind: "modules_c_g_execution_precondition",
    recorded_at: new Date().toISOString(),
    result: "blocked",
    external_operations: 0,
    paid_service_calls: 0,
    blockers: [{ code: "precondition_check_failed", detail: error instanceof Error ? error.message : String(error) }],
  };
  await atomicWrite(path.join(preconditionLogDirectory, "ultimo-intento.json"), `${JSON.stringify(failure, null, 2)}\n`).catch(() => undefined);
  await atomicWrite(path.join(preconditionLogDirectory, "ultimo-bloqueo.json"), `${JSON.stringify(failure, null, 2)}\n`).catch(() => undefined);
  console.error(`PRECONDICION C-G BLOQUEADA: ${failure.blockers[0].detail}`);
  process.exitCode = 2;
});
