import { crearObservacionSchema, type LimitesContrato, type ObservacionModelo } from "@btc/shared";

export interface ErrorCampo {
  campo: string;
  causa: string;
}

export type ResultadoValidacion =
  | { ok: true; observacion: ObservacionModelo }
  | { ok: false; motivo: string; /** Causa precisa (mensaje del analizador de JSON). */ detalle?: string; errores?: ErrorCampo[] };

function pareceJsonCodificado(s: string): boolean {
  const t = s.trim();
  if (!((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))) return false;
  try {
    const v: unknown = JSON.parse(t);
    return typeof v === "object" && v !== null;
  } catch {
    return false;
  }
}

function contieneJsonEnCadena(v: unknown): boolean {
  if (typeof v === "string") return pareceJsonCodificado(v);
  if (Array.isArray(v)) return v.some(contieneJsonEnCadena);
  if (v && typeof v === "object") return Object.values(v).some(contieneJsonEnCadena);
  return false;
}

/**
 * Valida la respuesta de un modelo principal (Requisitos 3.6, 3.9, 3.10).
 * - Acepta un objeto JSON directo, o el texto de un objeto JSON directo.
 * - Rechaza un JSON codificado como cadena (doble codificación) y cualquier campo que
 *   contenga otro JSON dentro de una cadena.
 * - Rechaza campos no previstos (por ejemplo, de confianza) y límites excedidos.
 */
export function validarRespuesta(contenido: unknown, limites: LimitesContrato): ResultadoValidacion {
  let valor: unknown = contenido;
  if (typeof contenido === "string") {
    try {
      valor = JSON.parse(contenido);
    } catch (e) {
      return { ok: false, motivo: "json_invalido", detalle: e instanceof Error ? e.message : String(e) };
    }
    if (typeof valor === "string") return { ok: false, motivo: "json_codificado_como_cadena" };
  }
  if (typeof valor !== "object" || valor === null || Array.isArray(valor)) return { ok: false, motivo: "no_es_objeto" };
  if (contieneJsonEnCadena(valor)) return { ok: false, motivo: "json_codificado_como_cadena" };
  const r = crearObservacionSchema(limites).safeParse(valor);
  if (!r.success) {
    const primero = r.error.issues[0];
    const errores = r.error.issues.slice(0, 20).map((i) => ({
      campo: i.path.length ? i.path.join(".") : "(raíz)",
      causa: `${i.code}: ${i.message}`,
    }));
    return { ok: false, motivo: `esquema_invalido:${primero?.path.join(".") ?? ""}:${primero?.code ?? ""}`, errores };
  }
  return { ok: true, observacion: r.data };
}
