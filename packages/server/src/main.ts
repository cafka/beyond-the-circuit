import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crearApp } from "./app";
import { arrancar, crearRegistro, type Modo } from "./arranque";
import { cargarConfig } from "./config";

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

const app = await crearApp({
  config: cfg,
  orquestador: arranque.orquestador,
  modo,
  escenarios: arranque.escenarios,
  webDist: resolve(raiz, "packages/web/dist"),
  logger: true,
});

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
