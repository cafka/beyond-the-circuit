import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cargarConfig } from "../config";
import { crearClienteGemini, GeminiProvider, type ClienteGemini } from "../proveedores/gemini";
import { DefinicionExperimentoSchema, ejecutarExperimento, ExperimentoRechazado } from "./ejecutar";

/**
 * Uso: npm run experimento -w @btc/server -- <definicion.json>
 * Configuración como el servidor: BTC_CONFIG (p. ej. pruebas-reales\config-real.json). Clave en GEMINI_API_KEY.
 * Requiere el servidor real detenido (el diario admite un único escritor).
 */
const aqui = dirname(fileURLToPath(import.meta.url));
const raiz = resolve(aqui, "../../../..");
const cwdInicial = process.env.INIT_CWD ?? process.cwd();
process.chdir(raiz);

async function principal(): Promise<void> {
  const rutaDef = process.argv[2];
  if (!rutaDef) throw new ExperimentoRechazado("Uso: npm run experimento -w @btc/server -- <definicion.json>");
  const cfg = cargarConfig(process.env.BTC_CONFIG ? resolve(process.env.BTC_CONFIG) : undefined);
  const r = DefinicionExperimentoSchema.safeParse(JSON.parse(readFileSync(resolve(cwdInicial, rutaDef), "utf8")));
  if (!r.success) throw new ExperimentoRechazado(`Definición inválida: ${z.prettifyError(r.error)}`);

  const apiKey = process.env.GEMINI_API_KEY;
  let cliente: ClienteGemini | undefined;
  // SIGINT: se aborta la consulta en curso, se escribe el resumen de lo hecho y se libera el diario (ejecutarExperimento lo hace en `finally`).
  const interrupcion = new AbortController();
  process.once("SIGINT", () => {
    console.error("\nSIGINT recibido: se cancela la consulta en curso y se cierra el experimento…");
    interrupcion.abort();
  });
  const resumen = await ejecutarExperimento(r.data, {
    config: cfg,
    interrupcion: interrupcion.signal,
    raiz,
    apiKey,
    // Mismo criterio que el servidor: el modo diagnóstico se pide por entorno o configuración. El arnés es siempre local.
    diagnostico: process.env.BTC_DIAGNOSTICO === "1" || cfg.registro.diagnostico,
    crearProveedor: (modelo) => new GeminiProvider(modelo, (cliente ??= crearClienteGemini(apiKey!)), cfg),
  });
  console.log(JSON.stringify(resumen, null, 2));
  if (resumen.parada === "interrupcion") process.exitCode = 130;
}

principal().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
