import type { Candidato } from "@btc/shared";
import type { RespuestaDecisionNativa, UsoTokens } from "./tipos";

/**
 * Adaptador de Gemini Decision (design.md §8.3, §8.4).
 * - Una sola pregunta `choice` con EXACTAMENTE dos opciones: los dos candidatos en conflicto sobre la
 *   misma placa. No existe la opción «ninguna de las anteriores»: si el arbitraje no puede resolver,
 *   la identificación queda `ambigua`.
 * - Claves deterministas `c1` y `c2`, asignadas por el id del candidato, no por el orden de llegada.
 * - `probabilities` y `confidence` no se usan como criterio de aceptación. Única excepción, de
 *   naturaleza distinta: un empate exacto entre las dos opciones no es una selección (la API
 *   desempata por clave alfabética, lo que favorecería arbitrariamente a `c1`), y se trata como no
 *   utilizable.
 * - La selección es provisional: requiere verificación documental posterior.
 */

export const PREGUNTA_ID = "identidad";

export interface PreguntaDecision {
  instrucciones: string;
  criterios: Record<string, string>;
  /** clave de opción → id de candidato */
  mapa: Record<string, string>;
}

export type ResultadoDecision =
  | { utilizable: true; seleccion: string; uso: UsoTokens }
  | { utilizable: false; motivo: string; uso: UsoTokens | null };

function describir(c: Candidato): string {
  const a = c.atributos;
  const partes: string[] = [];
  if (a.fabricante) partes.push(`Manufacturer: ${a.fabricante}`);
  if (a.familia) partes.push(`Family: ${a.familia}`);
  if (a.modelo_comercial) partes.push(`Model: ${a.modelo_comercial}`);
  if (a.variante_fisica) partes.push(`Variant: ${a.variante_fisica}`);
  return partes.join(". ") + ".";
}

export function construirPreguntaDecision(candidatos: readonly Candidato[]): PreguntaDecision {
  if (candidatos.length !== 2) throw new Error(`El arbitraje requiere exactamente dos candidatos (recibió ${candidatos.length}).`);
  // Orden determinista: por id de candidato (ya asignado de forma estable por el comparador).
  const ordenados = [...candidatos].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const criterios: Record<string, string> = {};
  const mapa: Record<string, string> = {};
  ordenados.forEach((c, i) => {
    const clave = `c${i + 1}`;
    criterios[clave] = describir(c);
    mapa[clave] = c.id;
  });
  return {
    instrucciones: "Which of the two alternatives describes the electronic board shown in the image?",
    criterios,
    mapa,
  };
}

export function usoDesdeNativa(r: RespuestaDecisionNativa | null | undefined): UsoTokens | null {
  if (!r?.usage) return null;
  const u = r.usage;
  return {
    tokens_entrada: typeof u.total_input_tokens === "number" ? u.total_input_tokens : null,
    tokens_salida: typeof u.total_output_tokens === "number" ? u.total_output_tokens : 0,
    por_modalidad: Array.isArray(u.input_tokens_by_modality)
      ? u.input_tokens_by_modality
          .filter((m) => typeof m.tokens === "number")
          .map((m) => ({ modalidad: String(m.modality ?? "desconocida"), tokens: m.tokens as number }))
      : null,
    costo_informado_usd: null,
  };
}

export function normalizarDecision(r: RespuestaDecisionNativa, pregunta: PreguntaDecision): ResultadoDecision {
  const uso = usoDesdeNativa(r);
  const respuesta = r.answers?.[PREGUNTA_ID];
  if (!respuesta || respuesta.type !== "choice" || typeof respuesta.choice !== "string") {
    return { utilizable: false, motivo: "sin_choice", uso };
  }
  const usoFinal: UsoTokens = uso ?? { tokens_entrada: null, tokens_salida: 0, por_modalidad: null, costo_informado_usd: null };
  const id = pregunta.mapa[respuesta.choice];
  if (!id) return { utilizable: false, motivo: "clave_desconocida", uso };
  // Empate exacto: no es una selección. No se compara contra ningún umbral de confianza.
  const p = respuesta.probabilities;
  const claves = Object.keys(pregunta.mapa);
  if (p && claves.length === 2 && typeof p[claves[0]!] === "number" && typeof p[claves[1]!] === "number" && p[claves[0]!] === p[claves[1]!]) {
    return { utilizable: false, motivo: "empate_exacto", uso };
  }
  return { utilizable: true, seleccion: id, uso: usoFinal };
}
