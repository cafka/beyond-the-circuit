import type { RazonamientoModelo } from "../config";
import type { AjusteSolicitud, RazonamientoModo } from "./tipos";

/** Orden de menor a mayor esfuerzo de razonamiento (mismos nombres que la enumeración del SDK). */
const ORDEN_NIVELES = ["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"] as const;

/**
 * Ajuste del reintento tras una respuesta truncada por `MAX_TOKENS` (design.md §4, paso 2).
 * Función pura, sin condiciones por nombre de modelo: depende solo de la configuración recibida.
 *
 * a. Con modo `nivel`: el nivel admitido inmediatamente inferior, con la misma `salida_max`.
 * b. Si no, `salida_max` = min(techo, doble de la actual), con el mismo razonamiento.
 * c. Si la salida ya está en el techo (o lo supera): null (no hay reintento).
 */
export function calcularAjusteTruncamiento(
  modoActual: RazonamientoModo,
  salidaActual: number,
  razonamientoModelo: Pick<RazonamientoModelo, "niveles_admitidos" | "salida_max_techo">,
): AjusteSolicitud | null {
  if (modoActual.tipo === "nivel") {
    const posicion = ORDEN_NIVELES.indexOf(modoActual.nivel as (typeof ORDEN_NIVELES)[number]);
    if (posicion > 0) {
      const inferior = razonamientoModelo.niveles_admitidos
        .map((n) => ({ n, i: ORDEN_NIVELES.indexOf(n) }))
        .filter((x) => x.i >= 0 && x.i < posicion)
        .sort((a, b) => b.i - a.i)[0];
      if (inferior) return { razonamiento: { tipo: "nivel", nivel: inferior.n }, salida_max: salidaActual };
    }
  }
  if (salidaActual < razonamientoModelo.salida_max_techo) {
    return { salida_max: Math.min(razonamientoModelo.salida_max_techo, salidaActual * 2) };
  }
  return null;
}
