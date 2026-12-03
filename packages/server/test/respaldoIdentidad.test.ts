import { describe, expect, it } from "vitest";
import { respaldoIdentidad } from "../src/comparador/respaldoIdentidad";
import { placa } from "./helpers";

const rasgos = (...r: string[]) => r.map((rasgo) => ({ rasgo, ubicacion: null }));

describe("respaldoIdentidad (tarea 6.3, informativa)", () => {
  it("textual: un rasgo contiene todos los tokens significativos, sin importar mayúsculas ni orden", () => {
    const o = placa({ modelo_comercial: "Uno R3", evidencia_visual: rasgos("Serigrafía ARDUINO", "texto impreso: r3 UNO") });
    expect(respaldoIdentidad(o)).toBe("textual");
  });

  it("normalización: ARDUINO y Arduino coinciden; los diacríticos y separadores no cuentan", () => {
    const o = placa({ modelo_comercial: "Arduino Nano-ESP32", evidencia_visual: rasgos("ARDUINO nano esp32 en la serigrafía") });
    expect(respaldoIdentidad(o)).toBe("textual");
  });

  it("los tokens deben aparecer en un mismo rasgo (fracción 1.0 por defecto)", () => {
    const o = placa({ modelo_comercial: "Alfa Beta", evidencia_visual: rasgos("alfa", "beta") });
    expect(respaldoIdentidad(o)).toBe("sin_respaldo");
    expect(respaldoIdentidad(o, { fraccion_minima: 0.5 })).toBe("textual");
  });

  it("los tokens más cortos que min_longitud_token no se exigen", () => {
    const o = placa({ modelo_comercial: "Placa X", evidencia_visual: rasgos("placa") });
    expect(respaldoIdentidad(o, { min_longitud_token: 2 })).toBe("textual");
    expect(respaldoIdentidad(o, { min_longitud_token: 1 })).toBe("sin_respaldo");
  });

  it("inferido: evidencia «Inferred:»/«Inferido:» más datos_dudosos sobre modelo_comercial", () => {
    const dudoso = [{ atributo: "modelo_comercial" as const, descripcion: "no legible" }];
    expect(respaldoIdentidad(placa({ modelo_comercial: "Zeta 9", evidencia_visual: rasgos("inferred: forma del conector"), datos_dudosos: dudoso }))).toBe("inferido");
    expect(respaldoIdentidad(placa({ modelo_comercial: "Zeta 9", evidencia_visual: rasgos("INFERIDO: forma del conector"), datos_dudosos: dudoso }))).toBe("inferido");
  });

  it("sin_respaldo: la inferencia sola, o los datos dudosos solos, no bastan", () => {
    const dudoso = [{ atributo: "modelo_comercial" as const, descripcion: "x" }];
    expect(respaldoIdentidad(placa({ modelo_comercial: "Zeta 9", evidencia_visual: rasgos("Inferred: forma"), datos_dudosos: [] }))).toBe("sin_respaldo");
    expect(respaldoIdentidad(placa({ modelo_comercial: "Zeta 9", evidencia_visual: rasgos("un conector"), datos_dudosos: dudoso }))).toBe("sin_respaldo");
    expect(respaldoIdentidad(placa({ modelo_comercial: "Zeta 9", evidencia_visual: [] }))).toBe("sin_respaldo");
  });

  it("sin_propuesta: modelo_comercial nulo o vacío", () => {
    expect(respaldoIdentidad(placa({ modelo_comercial: null, evidencia_visual: rasgos("Zeta 9") }))).toBe("sin_propuesta");
    expect(respaldoIdentidad(placa({ modelo_comercial: "  - ", evidencia_visual: rasgos("Zeta 9") }))).toBe("sin_propuesta");
  });
});
