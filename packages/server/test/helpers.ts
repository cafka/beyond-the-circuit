import type { ObservacionModelo, ObservacionRegistrada } from "@btc/shared";
import { CONFIG_POR_DEFECTO, validarConfig, type Config } from "../src/config";
import { obs } from "../src/proveedores/mock";

export { obs };

export const A = "modelo-a";
export const B = "modelo-b";
export const D = "modelo-decision";

export function configPrueba(cambios: (c: Config) => void = () => {}): Config {
  const c: Config = structuredClone(CONFIG_POR_DEFECTO);
  c.modelos = { primario_a: A, primario_b: B, decision: D };
  c.tarifas = {
    [A]: [{ desde: "2026-01-01", entrada_usd_por_millon: 0.3, salida_usd_por_millon: 2.5 }],
    [B]: [{ desde: "2026-01-01", entrada_usd_por_millon: 0.75, salida_usd_por_millon: 3.75 }],
    [D]: [{ desde: "2026-01-01", entrada_usd_por_millon: 0.1, salida_usd_por_millon: 0 }],
  };
  c.reintentos = { max_por_modelo: 1, max_por_identificacion: 4, espera_base_ms: 0 };
  c.tiempos = { consulta_ms: 200 };
  c.imagen = { ...c.imagen, minLadoMenor: 48, minLadoMayor: 64 };
  cambios(c);
  return validarConfig(c);
}

export function reg(imagen_id: string, modelo: string, o: ObservacionModelo, ronda = 1): ObservacionRegistrada {
  return { imagen_id, modelo, ronda, observacion: o };
}

export const placa = (p: Partial<ObservacionModelo> = {}) =>
  obs({ fabricante: "Ejemplo Labs", familia: "Demo", modelo_comercial: "Placa Demo X1", ...p });

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** PNG mínimo con cabecera IHDR válida (ancho×alto) y un byte variable para distinguir imágenes. */
export function pngDePrueba(ancho = 800, alto = 600, variante = 0): Uint8Array {
  const firma = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdrDatos = new Uint8Array(13);
  const dv = new DataView(ihdrDatos.buffer);
  dv.setUint32(0, ancho);
  dv.setUint32(4, alto);
  ihdrDatos.set([8, 6, 0, 0, 0], 8);
  const tipo = new TextEncoder().encode("IHDR");
  const chunk = new Uint8Array(4 + 4 + 13 + 4);
  const cdv = new DataView(chunk.buffer);
  cdv.setUint32(0, 13);
  chunk.set(tipo, 4);
  chunk.set(ihdrDatos, 8);
  const paraCrc = new Uint8Array(17);
  paraCrc.set(tipo, 0);
  paraCrc.set(ihdrDatos, 4);
  cdv.setUint32(21, crc32(paraCrc));
  const fin = new Uint8Array([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82, variante & 0xff]);
  const out = new Uint8Array(firma.length + chunk.length + fin.length);
  out.set(firma, 0);
  out.set(chunk, firma.length);
  out.set(fin, firma.length + chunk.length);
  return out;
}
