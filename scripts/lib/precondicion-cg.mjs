import { createHash } from "node:crypto";
import { appendFile, copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const PRECONDITION_RECORD_VERSION = "1.0";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function parseJsonBytes(bytes) {
  return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
}

export function buildBaselineRecord({ state, stateBytes, reportBytes }) {
  if (state?.exito !== true) throw new Error("The checkpoint state is not successful.");
  if (typeof state.huella !== "string" || state.huella.trim() === "") throw new Error("The checkpoint has no code/configuration fingerprint.");
  if (!Number.isInteger(state.aprobadas) || state.aprobadas < 0) throw new Error("The checkpoint has no valid passed-test count.");
  if (!Number.isInteger(state.fallidas) || state.fallidas !== 0) throw new Error("The checkpoint contains failed tests.");

  const report = reportBytes.toString("utf8");
  if (!report.includes(`Huella del código: ${state.huella}`)) throw new Error("The checkpoint report fingerprint does not match its state.");
  if (!report.includes(`Pruebas: ${state.aprobadas} aprobadas, ${state.fallidas} fallidas`)) throw new Error("The checkpoint report test counts do not match its state.");

  return {
    schema_version: PRECONDITION_RECORD_VERSION,
    kind: "pre_feature_validation_baseline",
    result: "approved",
    validation_fingerprint: state.huella,
    scope: state.alcance,
    validation_date: state.fecha,
    passed_tests: state.aprobadas,
    failed_tests: state.fallidas,
    state_sha256: sha256(stateBytes),
    report_sha256: sha256(reportBytes),
    external_operations: 0,
    paid_service_calls: 0,
  };
}

function blocker(code, detail) {
  return { code, detail };
}

function insideWorkspace(workspaceRoot, candidatePath) {
  const relative = path.relative(workspaceRoot, candidatePath);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

export async function evaluateExecutionPrecondition({
  workspaceRoot,
  manifest,
  manifestBytes,
  identificationSchema,
  supportedSchemaVersion,
}) {
  const blockers = [];
  const scope = manifest?.scope ?? null;

  if (scope?.supersedes_modules_a_b_priority !== true) {
    blockers.push(blocker("scope_supersession_unconfirmed", "The execution request does not confirm that the Modules C–G delivery supersedes the earlier Modules A–B priority."));
  }
  if (scope?.single_vertical_modules_c_g_spec_approved !== true) {
    blockers.push(blocker("spec_execution_unapproved", "The single vertical Modules C–G Spec is not explicitly approved for execution."));
  }
  if (typeof scope?.authorization_source !== "string" || scope.authorization_source.trim() === "") {
    blockers.push(blocker("authorization_source_missing", "The approval record has no reviewable authorization source."));
  }

  const declaredInput = manifest?.identification_result ?? null;
  let inputRecord = {
    path: declaredInput?.path ?? null,
    expected_sha256: declaredInput?.sha256 ?? null,
    actual_sha256: null,
    schema_version: null,
    compatible: false,
    identity_matches: false,
  };

  if (!declaredInput || typeof declaredInput.path !== "string" || declaredInput.path.trim() === "") {
    blockers.push(blocker("identification_result_path_missing", "No exact Raspberry Pi 5 IdentificationResult path is declared."));
  }
  if (!declaredInput || typeof declaredInput.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(declaredInput.sha256)) {
    blockers.push(blocker("identification_result_checksum_missing", "No valid expected SHA-256 is declared for the exact Raspberry Pi 5 IdentificationResult."));
  }

  if (typeof declaredInput?.path === "string" && declaredInput.path.trim() !== "") {
    const absoluteInputPath = path.resolve(workspaceRoot, declaredInput.path);
    if (!insideWorkspace(workspaceRoot, absoluteInputPath)) {
      blockers.push(blocker("identification_result_path_outside_workspace", `The declared input path is outside the workspace: ${declaredInput.path}`));
    } else {
      try {
        const inputStat = await stat(absoluteInputPath);
        if (!inputStat.isFile()) throw new Error("not a regular file");
        const bytes = await readFile(absoluteInputPath);
        const actualSha256 = sha256(bytes);
        inputRecord.actual_sha256 = actualSha256;

        if (typeof declaredInput.sha256 === "string" && actualSha256.toLowerCase() !== declaredInput.sha256.toLowerCase()) {
          blockers.push(blocker("identification_result_checksum_mismatch", `Expected ${declaredInput.sha256.toLowerCase()}, found ${actualSha256}.`));
        }

        let parsedJson;
        try {
          parsedJson = parseJsonBytes(bytes);
        } catch (error) {
          blockers.push(blocker("identification_result_invalid_json", error instanceof Error ? error.message : String(error)));
        }

        if (parsedJson !== undefined) {
          inputRecord.schema_version = typeof parsedJson?.schema_version === "string" ? parsedJson.schema_version : null;
          if (inputRecord.schema_version === null) {
            blockers.push(blocker("identification_result_unversioned", "The IdentificationResult has no schema_version."));
          } else if (inputRecord.schema_version !== supportedSchemaVersion) {
            blockers.push(blocker("identification_result_schema_unsupported", `Schema version ${inputRecord.schema_version} is unsupported; expected ${supportedSchemaVersion}.`));
          }

          const validation = identificationSchema.safeParse(parsedJson);
          inputRecord.compatible = validation.success && inputRecord.schema_version === supportedSchemaVersion;
          if (!validation.success) {
            const issue = validation.error.issues[0];
            blockers.push(blocker("identification_result_schema_incompatible", issue ? `${issue.path.join(".") || "root"}: ${issue.message}` : "The input does not match IdentificationResultSchema."));
          }

          const expectedIdentity = manifest?.expected_identity ?? null;
          const manufacturerMatches = parsedJson?.identidad?.fabricante === expectedIdentity?.fabricante;
          const modelMatches = parsedJson?.identidad?.modelo_comercial === expectedIdentity?.modelo_comercial;
          inputRecord.identity_matches = manufacturerMatches && modelMatches;
          if (!inputRecord.identity_matches) {
            blockers.push(blocker("identification_result_identity_mismatch", `The input identity does not exactly match ${expectedIdentity?.fabricante ?? "<missing manufacturer>"} / ${expectedIdentity?.modelo_comercial ?? "<missing model>"}.`));
          }
        }
      } catch (error) {
        blockers.push(blocker("identification_result_not_found", `${declaredInput.path}: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
  }

  const manifestSha256 = sha256(manifestBytes);
  const fingerprintInput = {
    manifest_sha256: manifestSha256,
    identification_result_sha256: inputRecord.actual_sha256,
    supported_schema_version: supportedSchemaVersion,
    check_set: [
      "scope_supersession",
      "spec_execution_approval",
      "input_presence",
      "input_sha256",
      "input_schema_version",
      "input_schema_compatibility",
      "input_exact_identity",
      "zero_external_operations",
    ],
  };

  return {
    schema_version: PRECONDITION_RECORD_VERSION,
    kind: "modules_c_g_execution_precondition",
    validation_fingerprint: sha256(Buffer.from(canonicalJson(fingerprintInput))),
    manifest_sha256: manifestSha256,
    scope: {
      supersedes_modules_a_b_priority: scope?.supersedes_modules_a_b_priority === true,
      single_vertical_modules_c_g_spec_approved: scope?.single_vertical_modules_c_g_spec_approved === true,
      authorization_source: scope?.authorization_source ?? null,
    },
    identification_result: inputRecord,
    checks: {
      executed: 8,
      passed: 8 - blockers.length,
      failed: blockers.length,
    },
    external_operations: 0,
    paid_service_calls: 0,
    result: blockers.length === 0 ? "approved" : "blocked",
    blockers,
  };
}

export async function atomicWrite(targetPath, content) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, content, "utf8");
  try {
    await rename(temporaryPath, targetPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export async function preserveValidationBaseline({ workspaceRoot, validationDirectory, baselineId }) {
  const statePath = path.join(validationDirectory, "estado.json");
  const reportPath = path.join(validationDirectory, "ultimo-informe.md");
  const [stateBytes, reportBytes] = await Promise.all([readFile(statePath), readFile(reportPath)]);
  const state = parseJsonBytes(stateBytes);
  const baseline = buildBaselineRecord({ state, stateBytes, reportBytes });
  const baselineDirectory = path.join(validationDirectory, "baselines");
  const baseName = `${baselineId}-${baseline.validation_fingerprint}`;
  const recordPath = path.join(baselineDirectory, `${baseName}.json`);
  const preservedReportPath = path.join(baselineDirectory, `${baseName}.md`);
  await mkdir(baselineDirectory, { recursive: true });

  const record = {
    ...baseline,
    report_path: path.relative(workspaceRoot, preservedReportPath).replaceAll("\\", "/"),
  };
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  try {
    await writeFile(recordPath, serialized, { encoding: "utf8", flag: "wx" });
    await copyFile(reportPath, preservedReportPath);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const existing = await readFile(recordPath, "utf8");
    if (existing !== serialized) throw new Error(`A different baseline already exists at ${recordPath}.`);
    const existingReport = await readFile(preservedReportPath);
    if (sha256(existingReport) !== baseline.report_sha256) throw new Error(`The preserved baseline report checksum is invalid at ${preservedReportPath}.`);
  }
  return record;
}

export async function persistPreconditionRecord({ logDirectory, record }) {
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  await atomicWrite(path.join(logDirectory, "ultimo-intento.json"), serialized);
  await appendFile(path.join(logDirectory, "historial.jsonl"), `${canonicalJson(record)}\n`, "utf8");

  if (record.result === "approved") {
    await atomicWrite(path.join(logDirectory, "ultimo-exito.json"), serialized);
  } else {
    await atomicWrite(path.join(logDirectory, "ultimo-bloqueo.json"), serialized);
  }
  return record;
}
