import type { ObservacionModelo } from "@btc/shared";
import { terminos } from "./normalizar";

/**
 * Señal informativa `identidad_no_respaldada` (design.md §5.2). Función pura, sin efecto sobre el
 * comparador, el estado ni el arbitraje (criterio 2.6): no prueba que la identidad sea correcta ni incorrecta.
 *
 * - `textual`: algún `rasgo` de `evidencia_visual` contiene los tokens significativos de `modelo_comercial`
 *   (misma normalización que `compararValores`).
 * - `inferido`: una evidencia empieza por «Inferred:»/«Inferido:» y hay un `datos_dudosos` sobre `modelo_comercial`.
 * - `sin_respaldo`: hay propuesta, pero ninguna de las dos anteriores.
 * - `sin_propuesta`: `modelo_comercial` es nulo o vacío.
 */
export type RespaldoIdentidad = "textual" | "inferido" | "sin_respaldo" | "sin_propuesta";

export interface OpcionesRespaldoIdentidad {
  /** Longitud mínima de un token para ser significativo. */
  min_longitud_token: number;
  /** Fracción (0 a 1] de los tokens significativos que debe aparecer en un mismo rasgo. */
  fraccion_minima: number;
}

export const OPCIONES_RESPALDO_POR_DEFECTO: OpcionesRespaldoIdentidad = { min_longitud_token: 2, fraccion_minima: 1.0 };

const PREFIJO_INFERIDO = /^\s*(inferred|inferido)\s*:/i;

export function respaldoIdentidad(
  observacion: Pick<ObservacionModelo, "modelo_comercial" | "evidencia_visual" | "datos_dudosos">,
  opciones: Partial<OpcionesRespaldoIdentidad> = {},
): RespaldoIdentidad {
  const { min_longitud_token, fraccion_minima } = { ...OPCIONES_RESPALDO_POR_DEFECTO, ...opciones };
  const modelo = observacion.modelo_comercial;
  if (typeof modelo !== "string" || terminos(modelo).length === 0) return "sin_propuesta";

  const todos = terminos(modelo);
  const significativos = todos.filter((t) => t.length >= min_longitud_token);
  // Si ningún token alcanza la longitud mínima, se exigen todos (evita aceptar cualquier rasgo).
  const requeridos = [...new Set(significativos.length > 0 ? significativos : todos)];
  const evidencias = observacion.evidencia_visual ?? [];

  const textual = evidencias.some((e) => {
    const presentes = new Set(terminos(e.rasgo));
    const encontrados = requeridos.filter((t) => presentes.has(t)).length;
    return encontrados / requeridos.length >= fraccion_minima;
  });
  if (textual) return "textual";

  const inferido =
    evidencias.some((e) => PREFIJO_INFERIDO.test(e.rasgo)) && (observacion.datos_dudosos ?? []).some((d) => d.atributo === "modelo_comercial");
  return inferido ? "inferido" : "sin_respaldo";
}
