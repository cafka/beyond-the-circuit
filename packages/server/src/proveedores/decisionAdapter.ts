import type { Candidato } from "@btc/shared";
import type { RespuestaDecisionNativa, UsoTokens } from "./tipos";

/**
 * Adaptador de Gemini Decision (design.md §8.3, §8.4).
 * - Una sola pregunta `choice`.
 * - Claves deterministas: `a0_ninguna` (comodín) y `c1`, `c2`, … La API ordena las claves
 *   alfabéticamente y un empate exacto lo gana la primera: `a0_ninguna` queda primera, de
 *   modo que un empate cae en «ninguna», el resultado conservador.
 * - `probabilities` y `confidence` se descartan al normalizar: no intervienen en la aceptación.
 */

export const PREGUNTA_ID = "identidad";
export const CLAVE_NINGUNA = "a0_ninguna";

export interface PreguntaDecision {
  instrucciones: string;
  criterios: Record<string, string>;
  /** clave de opción → id de candidato */
  mapa: Record<string, string>;
}

export type ResultadoDecision =
  | { utilizable: true; seleccion: string | "ninguna"; uso: UsoTokens }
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
  // Orden determinista: por id de candidato (ya asignado de forma estable por el comparador).
  const ordenados = [...candidatos].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const criterios: Record<string, string> = {
    [CLAVE_NINGUNA]: "None of the alternatives describes the board in the image.",
  };
  const mapa: Record<string, string> = {};
  ordenados.forEach((c, i) => {
    const clave = `c${i + 1}`;
    criterios[clave] = describir(c);
    mapa[clave] = c.id;
  });
  return {
    instrucciones: "Which alternative describes the electronic board shown in the image or images?",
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
  if (respuesta.choice === CLAVE_NINGUNA) return { utilizable: true, seleccion: "ninguna", uso: usoFinal };
  const id = pregunta.mapa[respuesta.choice];
  if (!id) return { utilizable: false, motivo: "clave_desconocida", uso };
  return { utilizable: true, seleccion: id, uso: usoFinal };
}
