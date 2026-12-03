import type { ObservacionModelo } from "@btc/shared";
import { MockDecision, MockProvider, obs, type Fixture } from "./mock";
import type { Idioma } from "@btc/shared";

/**
 * Escenarios SIMULADOS para probar la aplicación localmente sin llamadas reales.
 * Usan placas ficticias ("Ejemplo Labs", "Placa Demo"): no son datos de placas reales
 * ni reglas de identificación. Solo se exponen en modo simulado.
 */

type PorModelo = { a: Fixture; b: Fixture };
type Escenario = (ronda: number, idioma: Idioma) => PorModelo;

const t = (idioma: Idioma, es: string, en: string) => (idioma === "es" ? es : en);

const base = (idioma: Idioma, p: Partial<ObservacionModelo> = {}): ObservacionModelo =>
  obs({
    fabricante: "Ejemplo Labs",
    familia: "Demo",
    modelo_comercial: "Placa Demo X1",
    evidencia_visual: [
      { rasgo: t(idioma, "Serigrafía «DEMO X1»", "Silkscreen \"DEMO X1\""), ubicacion: t(idioma, "borde superior", "top edge") },
      { rasgo: t(idioma, "Conector USB-C", "USB-C connector"), ubicacion: t(idioma, "lateral izquierdo", "left side") },
    ],
    ...p,
  });

const ok = (observacion: ObservacionModelo): Fixture => ({ tipo: "ok", observacion });

export const ESCENARIOS: Record<string, Escenario> = {
  coincidencia: (_r, i) => ({ a: ok(base(i)), b: ok(base(i, { sku: "DX1-001" })) }),
  discrepancia: (r, i) =>
    r === 1
      ? { a: ok(base(i)), b: ok(base(i, { modelo_comercial: "Placa Demo X2" })) }
      : { a: ok(base(i)), b: ok(base(i)) },
  // La segunda foto corresponde a otra placa: ambos modelos coinciden entre sí pero no con la foto anterior.
  otra_placa: (r, i) =>
    r === 1
      ? { a: ok(base(i)), b: ok(base(i)) }
      : { a: ok(base(i, { modelo_comercial: "Placa Demo Z9" })), b: ok(base(i, { modelo_comercial: "Placa Demo Z9" })) },
  posible_alias: (_r, i) => ({ a: ok(base(i)), b: ok(base(i, { modelo_comercial: "Placa Demo X1 Pro" })) }),
  con_disipador: (_r, i) => {
    const o = base(i, {
      accesorios_visibles: [t(i, "disipador", "heatsink")],
      componentes_dudosos: [t(i, "chip bajo el disipador", "chip under the heatsink")],
      advertencias_imagen: [{ tipo: "obstruccion", descripcion: t(i, "El disipador cubre el procesador", "The heatsink covers the processor") }],
    });
    return { a: ok(o), b: ok(o) };
  },
  imagen_borrosa: (_r, i) => {
    const o = base(i, {
      advertencias_imagen: [{ tipo: "desenfoque", descripcion: t(i, "La serigrafía se ve borrosa", "The silkscreen is blurry") }],
    });
    return { a: ok(o), b: ok(o) };
  },
  sin_placa: () => ({ a: ok(obs({ presencia_de_placa: false })), b: ok(obs({ presencia_de_placa: false })) }),
  presencia_dudosa: (_r, i) => ({ a: ok(base(i)), b: ok(obs({ presencia_de_placa: false })) }),
  placa_desconocida: () => ({ a: ok(obs()), b: ok(obs()) }),
  un_proveedor_falla: (_r, i) => ({ a: { tipo: "error", clase: "no_reintentable" }, b: ok(base(i)) }),
  fallan_ambos: () => ({ a: { tipo: "error", clase: "no_reintentable" }, b: { tipo: "error", clase: "no_reintentable" } }),
};

export const NOMBRES_ESCENARIOS = Object.keys(ESCENARIOS);
export const ESCENARIO_POR_DEFECTO = "coincidencia";

function resolver(lado: "a" | "b") {
  return (s: { escenario?: string; ronda: number; idioma: Idioma }) => {
    const e = ESCENARIOS[s.escenario ?? ESCENARIO_POR_DEFECTO] ?? ESCENARIOS[ESCENARIO_POR_DEFECTO]!;
    return e(s.ronda, s.idioma)[lado];
  };
}

export function crearProveedoresSimulados(modelos: { primario_a: string; primario_b: string; decision: string }) {
  return {
    proveedores: [new MockProvider(modelos.primario_a, resolver("a")), new MockProvider(modelos.primario_b, resolver("b"))] as const,
    // En la demostración, el arbitraje elige la primera alternativa (c1).
    decision: new MockDecision(modelos.decision, () => ({ tipo: "elegir", clave: "c1" })),
  };
}
