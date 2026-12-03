import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import { crearRegistro } from "../arranque";
import { cargarConfig } from "../config";
import { API_VERSION, clasificarError } from "../proveedores/gemini";

/**
 * Diagnóstico SIN inferencia: consulta los metadatos de los modelos configurados (models.get).
 * No genera contenido, no envía imágenes y no consume tokens. Registra el resultado en logs/.
 * Uso: npm run diagnostico:modelos -w @btc/server  (con BTC_CONFIG y GEMINI_API_KEY en el entorno)
 */
const raiz = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
process.chdir(raiz);
const cfg = cargarConfig(process.env.BTC_CONFIG ? resolve(process.env.BTC_CONFIG) : undefined);
const registro = crearRegistro(cfg, raiz, "127.0.0.1");
const sesion = `diagnostico-modelos-${new Date().toISOString()}`;
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  registro.error("diagnostico_modelos", { mensaje: "falta GEMINI_API_KEY" }, sesion);
  console.error("Falta GEMINI_API_KEY");
  process.exit(1);
}
const ai = new GoogleGenAI({ apiKey, apiVersion: API_VERSION, httpOptions: { retryOptions: { attempts: 1 } } });
const salida: string[] = [];
for (const modelo of [cfg.modelos.primario_a, cfg.modelos.primario_b, cfg.modelos.decision]) {
  const inicio = Date.now();
  try {
    const m = (await ai.models.get({ model: modelo })) as unknown as Record<string, unknown>;
    const datos = {
      modelo,
      ok: true,
      api_version: API_VERSION,
      duracion_ms: Date.now() - inicio,
      name: m.name ?? null,
      version: m.version ?? null,
      displayName: m.displayName ?? null,
      supportedActions: m.supportedActions ?? null,
      inputTokenLimit: m.inputTokenLimit ?? null,
      outputTokenLimit: m.outputTokenLimit ?? null,
      thinking: m.thinking ?? null,
    };
    registro.info("diagnostico_modelo", datos, sesion);
    salida.push(JSON.stringify(datos));
  } catch (e) {
    const err = clasificarError(e);
    const datos = { modelo, ok: false, api_version: API_VERSION, duracion_ms: Date.now() - inicio, http_status: err.http_status, mensaje: err.detalle };
    registro.error("diagnostico_modelo", datos, sesion);
    salida.push(JSON.stringify({ ...datos, mensaje: "(ver logs/btc-actual.jsonl)" }));
  }
}
registro.escribirDiagnostico(sesion);
console.log(salida.join("\n"));
