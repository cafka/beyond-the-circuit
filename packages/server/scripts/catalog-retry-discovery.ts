/**
 * Retries documentary discovery, retrieval and geometry for a board whose identification is already stored.
 * The stored IdentificationResult is re-ingested as is: no Gemini or other paid AI call is made. Catalog reuse is
 * skipped for this run so an earlier partial entry does not stand in for the board; a successful run publishes a new
 * version of the same entry. Earlier failures stay in history and do not block the retry.
 *
 * Usage (repository root):
 *   .\.tools\node\npm.cmd run catalog:retry-discovery --workspace @btc/server -- --entry <catalog-entry-id>
 *   .\.tools\node\npm.cmd run catalog:retry-discovery --workspace @btc/server -- --analysis <analysis-version-id>
 */
import { resolve } from "node:path";
import { catalogStartupConfigFromEnvironment, createCatalogRuntime } from "../src/catalog/startup";
import { AnalysisRepository, CatalogRepository } from "../src/catalog/infrastructure/sqlite";

const ROOT = resolve(import.meta.dirname, "../../..");
process.chdir(ROOT);

const args = process.argv.slice(2);
const option = (name: string): string | null => (args.includes(name) ? args[args.indexOf(name) + 1] ?? null : null);
const entryId = option("--entry");
const analysisId = option("--analysis");

async function main(): Promise<void> {
  if (entryId === null && analysisId === null) throw new Error("Pass --entry <catalog-entry-id> or --analysis <analysis-version-id>");
  const runtime = await createCatalogRuntime({
    config: catalogStartupConfigFromEnvironment(ROOT, resolve(ROOT, "packages/web"), process.env),
    adapters: { mode: "disabled" },
    pipeline: {
      publisherCatalogDir: resolve(ROOT, process.env.BTC_PUBLISHER_CATALOG_DIR ?? "config/publisher-catalog"),
      projectRoot: ROOT,
      converterScriptPath: resolve(ROOT, "packages/server/scripts/convert-step.py"),
      converterRequirementsPath: resolve(ROOT, "packages/server/scripts/requirements-cad-conversion.txt"),
      configuredPython: process.env.BTC_CAD_PYTHON,
      ecadVendorRoot: resolve(ROOT, "packages/server/vendor/inside-the-circuit"),
      ecadLibrary: { footprintDir: process.env.ITC_KICAD_FOOTPRINT_DIR, modelDir: process.env.ITC_KICAD_MODEL_DIR },
      ecadRequirementsPath: resolve(ROOT, "packages/server/scripts/requirements-ecad.txt"),
      ecadPython: process.env.BTC_ECAD_PYTHON,
    },
  });
  try {
    const pipeline = runtime.pipeline;
    if (pipeline === null) throw new Error("Catalog pipeline is unavailable");
    const analyses = new AnalysisRepository(runtime.connection);
    let cursor: string | null = analysisId ?? new CatalogRepository(runtime.connection).getEntry(entryId!)?.active_analysis_version_id ?? null;
    if (cursor === null) throw new Error(`No analysis found for ${entryId ?? analysisId}`);
    // Successor versions (presentation refinements) point back to the analysis that holds the identification.
    let payload: unknown = null;
    let source: string | null = null;
    for (let depth = 0; cursor !== null && depth < 12 && payload === null; depth += 1) {
      const aggregate = analyses.getById(cursor) as { analysis: { predecessor_id: string | null }; identificationInput?: { payload?: unknown } | null } | null;
      if (aggregate === null) break;
      if (aggregate.identificationInput?.payload !== undefined && aggregate.identificationInput.payload !== null) { payload = aggregate.identificationInput.payload; source = cursor; }
      cursor = aggregate.analysis.predecessor_id;
    }
    if (payload === null) throw new Error("The stored identification result was not found in the analysis chain");
    // --allow-reuse reproduces the photo flow (catalog match first); the default forces a fresh documentary run.
    const started = pipeline.start(payload, `retry-discovery-${Date.now()}`, { forceFresh: !args.includes("--allow-reuse") });
    console.error(`retrying with stored identification of ${source} as analysis ${started.analysisId} (job ${started.jobId}); no AI call is made`);
    const result = await started.done;
    const summary = pipeline.summary(started.analysisId);
    console.log(JSON.stringify({
      identification_from: source,
      analysis: started.analysisId,
      job: started.jobId,
      result,
      publisher_catalog_warnings: runtime.pipelineStatus?.publisherCatalogWarnings ?? [],
      converter: runtime.pipelineStatus?.converter ?? null,
      sources: summary?.sources ?? [],
      failures: summary?.failures ?? [],
      metrics: summary?.metrics ?? {},
    }, null, 2));
  } finally {
    await runtime.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
