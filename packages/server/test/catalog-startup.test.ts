import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { crearApp } from "../src/app";
import { createCatalogRuntime, type CatalogRuntime } from "../src/catalog/startup";
import { Orquestador } from "../src/orquestador";
import { BudgetGuard } from "../src/presupuesto/budgetGuard";
import { crearProveedoresSimulados } from "../src/proveedores/escenarios";
import { configPrueba } from "./helpers";

let app: FastifyInstance | null = null;
let runtime: CatalogRuntime | null = null;
let temporaryRoot: string | null = null;

afterEach(async () => {
  await app?.close();
  app = null;
  await runtime?.close();
  runtime = null;
  if (temporaryRoot !== null) await rm(temporaryRoot, { recursive: true, force: true });
  temporaryRoot = null;
});

describe("catalog startup composition", () => {
  it("migrates before route injection, preserves identification routes, and closes SQLite", async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), "btc-catalog-startup-"));
    runtime = await createCatalogRuntime({
      config: {
        sqlitePath: join(temporaryRoot, "database", "catalog.sqlite"),
        artifactRoot: join(temporaryRoot, "artifacts"),
        privateWorkingRoot: join(temporaryRoot, "workspaces"),
        webRoot: fileURLToPath(new URL("../../web/", import.meta.url)),
        maxArtifactBytes: 1024 * 1024,
        busyTimeoutMs: 1_000,
        maxSweepBatch: 10,
        retrievalLimits: {
          concurrentOperations: 1,
          redirects: 2,
          responseBytes: 1024 * 1024,
          decompressedBytes: 2 * 1024 * 1024,
          operationTimeoutMs: 10_000,
        },
      },
      adapters: { mode: "disabled" },
    });

    const migrationCount = runtime.connection
      .prepare("SELECT COUNT(*) AS count FROM schema_migrations")
      .get() as { count: number };
    expect(migrationCount.count).toBe(4);
    expect(runtime.adapterMode).toBe("disabled");
    expect(runtime.adapterLabel).toBe("disabled");

    const config = configPrueba();
    const simulated = crearProveedoresSimulados(config.modelos);
    const orquestador = new Orquestador({
      config,
      proveedores: simulated.proveedores,
      decision: simulated.decision,
      presupuesto: new BudgetGuard(null),
    });
    app = await crearApp({ config, orquestador, modo: "simulado", catalog: runtime });

    expect(app.catalog).toBe(runtime);
    expect((await app.inject({ method: "GET", url: "/api/config" })).statusCode).toBe(200);
    const catalogResponse = await app.inject({ method: "GET", url: "/api/catalog/analyses/missing" });
    expect(catalogResponse.statusCode).toBe(404);
    expect(catalogResponse.json().error.code).toBe("analysis_not_found");

    await app.close();
    app = null;
    expect(() => runtime!.connection.prepare("SELECT 1")).toThrow("SQLite connection is closed");
  });
});
