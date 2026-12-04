import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crearApp } from "./app";
import { arrancar, crearRegistro, type Modo } from "./arranque";
import { cargarConfig } from "./config";
import { catalogStartupConfigFromEnvironment, createCatalogRuntime } from "./catalog/startup";

const aqui = dirname(fileURLToPath(import.meta.url));
const raiz = resolve(aqui, "../../..");
process.chdir(raiz);

const modo: Modo = process.env.PROVEEDOR === "real" ? "real" : "simulado";
const cfg = cargarConfig(process.env.BTC_CONFIG ? resolve(process.env.BTC_CONFIG) : undefined);
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
const registro = crearRegistro(cfg, raiz, host);

let arranque;
try {
  arranque = arrancar(cfg, modo, process.env, registro);
} catch (e) {
  const mensaje = e instanceof Error ? e.message : String(e);
  registro.error("arranque_fallido", { modo, mensaje });
  console.error(mensaje);
  process.exit(1);
}

let app: Awaited<ReturnType<typeof crearApp>>;
try {
  const catalog = await createCatalogRuntime({
    config: catalogStartupConfigFromEnvironment(raiz, resolve(raiz, "packages/web"), process.env),
    adapters: { mode: "disabled" },
    registro,
    // El pipeline de catálogo solo se habilita con identificación real: nunca se encadena un resultado simulado.
    ...(modo === "real" ? {
      pipeline: {
        publisherCatalogDir: resolve(raiz, process.env.BTC_PUBLISHER_CATALOG_DIR ?? "config/publisher-catalog"),
        projectRoot: raiz,
        converterScriptPath: resolve(raiz, "packages/server/scripts/convert-step.py"),
        converterRequirementsPath: resolve(raiz, "packages/server/scripts/requirements-cad-conversion.txt"),
        configuredPython: process.env.BTC_CAD_PYTHON,
        ecadVendorRoot: resolve(raiz, "packages/server/vendor/inside-the-circuit"),
        ecadLibrary: { footprintDir: process.env.ITC_KICAD_FOOTPRINT_DIR, modelDir: process.env.ITC_KICAD_MODEL_DIR },
        ecadRequirementsPath: resolve(raiz, "packages/server/scripts/requirements-ecad.txt"),
        ecadPython: process.env.BTC_ECAD_PYTHON,
      },
    } : {}),
  });
  arranque.orquestador.definirFabricantesConocidos(catalog.publisherNames);
  app = await crearApp({
    config: cfg,
    orquestador: arranque.orquestador,
    modo,
    escenarios: arranque.escenarios,
    catalog,
    webDist: resolve(raiz, "packages/web/dist"),
    libraryRoot: raiz,
    logger: true,
  });
} catch (e) {
  const mensaje = e instanceof Error ? e.message : String(e);
  registro.error("arranque_catalogo_fallido", { modo, mensaje });
  arranque.cerrar();
  console.error(mensaje);
  process.exit(1);
}

let cerrando = false;
for (const senal of ["SIGINT", "SIGTERM"] as const) {
  process.on(senal, () => {
    if (cerrando) return;
    cerrando = true;
    registro.info("servidor_cierre", { senal });
    void app.close().finally(() => {
      arranque.cerrar();
      process.exit(0);
    });
  });
}

await app.listen({ port, host });
registro.info("servidor_inicio", {
  modo,
  host,
  port,
  modelos: cfg.modelos,
  registro: { nivel: registro.o.nivel, diagnostico: registro.diagnostico, dir: cfg.registro.dir },
  presupuesto_global: modo === "real" ? { max_budget_usd: cfg.real.max_budget_usd, max_calls: cfg.real.max_calls } : null,
});
console.log(`Beyond the Circuit en http://localhost:${port} (modo ${modo}; registro ${registro.o.nivel}${registro.diagnostico ? ", diagnóstico" : ""})`);
