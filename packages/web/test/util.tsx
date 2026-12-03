import type { ReactElement } from "react";
import { render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { SCHEMA_VERSION, type IdentificationResult, type Idioma } from "@btc/shared";
import { crearI18n } from "../src/i18n";

export function renderCon(ui: ReactElement, idioma: Idioma = "es") {
  const i18n = crearI18n(idioma);
  return { i18n, ...render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>) };
}

export function resultado(estado: IdentificationResult["estado"], extra: Partial<IdentificationResult> = {}): IdentificationResult {
  return {
    schema_version: SCHEMA_VERSION,
    id: "s1",
    ronda: 1,
    rondas_maximas: 3,
    rondas_agotadas: false,
    idioma: "es",
    estado,
    motivos_parciales: [],
    identidad: null,
    candidatos: [],
    candidatos_descartados: [],
    observaciones: [],
    evidencias: [],
    accesorios: [],
    posible_cambio_de_placa: false,
    datos_pendientes: [],
    hallazgos: [],
    contradicciones: [],
    arbitraje: null,
    advertencias_imagen: [],
    advertencias_validacion: [],
    evidencia_solicitada: null,
    consultas: [],
    ...extra,
  };
}

/** PNG mínimo (solo cabecera) con las dimensiones indicadas. */
export function png(ancho = 800, alto = 600, variante = 0): Uint8Array {
  const b = new Uint8Array(33 + 13);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, ancho);
  dv.setUint32(20, alto);
  b.set([8, 6, 0, 0, 0], 24);
  b.set([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82, variante & 0xff], 33);
  return b;
}

export const decodificadorFijo = (ancho = 800, alto = 600) => async () => ({ ancho, alto });
