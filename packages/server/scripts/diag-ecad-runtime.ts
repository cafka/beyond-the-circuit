/** Read-only: prints the ECAD runtime the server detects (Python, pinned packages, KiCad CLI, KiCad libraries). */
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { detectEcadRuntime } from "../src/catalog/infrastructure/ecad";

const ROOT = resolve(import.meta.dirname, "../../..");
let report: unknown;
try {
  const runtime = await detectEcadRuntime({
    requirementsPath: resolve(ROOT, "packages/server/scripts/requirements-ecad.txt"),
    vendorRoot: resolve(ROOT, "packages/server/vendor/inside-the-circuit"),
    cwd: ROOT,
    configuredPython: process.env.BTC_ECAD_PYTHON ?? process.env.BTC_CAD_PYTHON,
  });
  report = { python: runtime.executablePath, packages: runtime.packages, kicad: runtime.kicad ?? null, library: runtime.library };
} catch (error) {
  report = { error: error instanceof Error ? error.message : String(error) };
}
writeFileSync(resolve(ROOT, "tmp-scratch/diag-runtime.json"), JSON.stringify(report, null, 1));
