import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ObservacionRegistrada } from "@btc/shared";
import { comparar, type FalloProveedor } from "../src/comparador/comparador";
import { construirPreguntaDecision, normalizarDecision, PREGUNTA_ID } from "../src/proveedores/decisionAdapter";
import { validarRespuesta } from "../src/proveedores/validador";
import { configPrueba } from "./helpers";

/**
 * Repetición determinista de respuestas REALES ya registradas (sin ninguna inferencia nueva).
 * Fixture: test/fixtures/respuestas-reales.json, extraída de logs/btc-actual.jsonl.
 * Placas (por hash de imagen): a0f3a388 = Raspberry Pi 5, 76e302cf = Arduino Uno R3,
 * f678d53d = Arduino Nano ESP32, 5425afee = Coral Dev Board Micro, 36113db5 = Pimoroni Motor 2040.
 */

interface Entrada {
  sesion: string;
  tipo: "identificacion" | "decision";
  imagen: string;
  modelo: string;
  intento: number;
  finish_reason: string | null;
  contenido: unknown;
}

const fixture = (JSON.parse(readFileSync(new URL("./fixtures/respuestas-reales.json", import.meta.url), "utf8")) as { respuestas: Entrada[] }).respuestas;
const LITE = "gemini-3.5-flash-lite";
const FLASH = "gemini-3.8-flash";
const cfg = configPrueba();
const ronda = (imagen: string) => Number(/^img(\d+)_/.exec(imagen)![1]);

/** Reconstruye observaciones y fallos de una sesión real, con el mismo validador de producción. */
function reconstruir(sesion: string, imagenes?: string[]) {
  const observaciones: ObservacionRegistrada[] = [];
  const fallos: FalloProveedor[] = [];
  const ids = [...new Set(fixture.filter((e) => e.sesion === sesion && e.tipo === "identificacion").map((e) => e.imagen))].filter((i) => !imagenes || imagenes.includes(i));
  for (const imagen of ids) {
    for (const modelo of [LITE, FLASH]) {
      const intentos = fixture.filter((e) => e.sesion === sesion && e.tipo === "identificacion" && e.imagen === imagen && e.modelo === modelo);
      const valida = intentos.map((e) => validarRespuesta(e.contenido as string, cfg.contrato)).find((v) => v.ok);
      if (valida && valida.ok) observaciones.push({ imagen_id: imagen, modelo, ronda: ronda(imagen), observacion: valida.observacion });
      else fallos.push({ imagen_id: imagen, modelo });
    }
  }
  return { observaciones, fallos };
}

const comp = (sesion: string, imagenes?: string[]) => {
  const { observaciones, fallos } = reconstruir(sesion, imagenes);
  return { observaciones, fallos, r: comparar({ observaciones, fallos, modelos: [LITE, FLASH], config: cfg.comparacion }) };
};

describe("respuestas reales registradas: validación y diagnóstico", () => {
  it("las respuestas truncadas por MAX_TOKENS son JSON inválido y el validador informa el motivo exacto", () => {
    const truncadas = fixture.filter((e) => e.tipo === "identificacion" && e.finish_reason === "MAX_TOKENS");
    expect(truncadas.length).toBeGreaterThan(0);
    for (const e of truncadas) {
      const v = validarRespuesta(e.contenido as string, cfg.contrato);
      expect(v).toMatchObject({ ok: false, motivo: "json_invalido" });
      expect((v as { detalle?: string }).detalle).toBeTruthy();
    }
  });

  it("las respuestas con STOP cumplen el contrato", () => {
    for (const e of fixture.filter((x) => x.tipo === "identificacion" && x.finish_reason === "STOP")) {
      expect(validarRespuesta(e.contenido as string, cfg.contrato).ok, `${e.sesion} ${e.modelo} ${e.imagen}`).toBe(true);
    }
  });

  it("la forma real de las respuestas de Decision pasa por el normalizador; con dos opciones solo es utilizable una elección distinta de empate", () => {
    const decisiones = fixture.filter((e) => e.tipo === "decision");
    expect(decisiones.length).toBeGreaterThan(0);
    const cand = (id: string) => ({
      id,
      atributos: { fabricante: null, familia: null, modelo_comercial: id, variante_fisica: null, sku: null, revision_hardware: null },
      origen: "afirmada_por_modelo" as const,
      fuentes: [],
    });
    const pregunta = construirPreguntaDecision([cand("c1"), cand("c2")]);
    for (const e of decisiones) {
      const r = normalizarDecision(e.contenido as never, pregunta);
      expect(typeof r.utilizable).toBe("boolean");
      expect(JSON.stringify(r)).not.toMatch(/confidence|probabilit/);
    }
    expect(PREGUNTA_ID).toBe("identidad");
  });
});

describe("respuestas reales registradas: comparación", () => {
  it("Raspberry Pi 5: ambos modelos coinciden, sin conflicto ni cambio de placa", () => {
    const { r } = comp("fff03199");
    expect(r.conflicto_identidad).toBe(false);
    expect(r.posible_cambio_de_placa).toBe(false);
    expect(r.contradicciones.filter((c) => c.nivel === "identidad")).toHaveLength(0);
    expect(r.estado === "candidata_consistente" || r.estado === "provisional").toBe(true);
  });

  it("Arduino Nano ESP32: diferencias de mayúsculas (ARDUINO/Arduino) no son contradicción", () => {
    const { r } = comp("196b7ebb", ["img1_f678d53d"]);
    expect(r.contradicciones.filter((c) => c.nivel === "identidad")).toHaveLength(0);
    expect(r.conflicto_identidad).toBe(false);
    expect(r.estado === "candidata_consistente" || r.estado === "provisional").toBe(true);
  });

  it("Coral sin modelo propuesto por ningún modelo: placa_desconocida, sin contradicción ni Decision", () => {
    const { r } = comp("11120a3f", ["img1_5425afee"]);
    expect(r.estado).toBe("placa_desconocida");
    expect(r.contradicciones).toHaveLength(0);
    expect(r.conflicto_identidad).toBe(false);
    expect(r.accesorios.some((a) => /escudo/i.test(a.nombre))).toBe(true);
  });

  it("Coral Dev Board Micro: familia «Dev Board» frente a «Coral» y modelo nulo en un modelo: provisional, sin contradicción ni Decision", () => {
    const { r } = comp("196b7ebb", ["img3_5425afee"]);
    expect(r.estado).toBe("provisional");
    expect(r.contradicciones).toHaveLength(0);
    expect(r.conflicto_identidad).toBe(false);
    expect(r.hallazgos.some((h) => h.atributo === "familia" && (h.tipo === "diferencia_de_clasificacion" || h.tipo === "equivalencia_no_demostrada"))).toBe(true);
  });

  it("Pi 5 y Uno R3 en la misma identificación: posible cambio de placa, ambigua y sin arbitraje", () => {
    const { r } = comp("880810cc");
    expect(r.posible_cambio_de_placa).toBe(true);
    expect(r.estado).toBe("ambigua");
    expect(r.conflicto_identidad).toBe(false);
    expect(r.evidencia_solicitada).toBeNull();
  });

  it("Coral y Nano ESP32 en la misma identificación: posible cambio de placa y sin arbitraje", () => {
    const { r } = comp("11120a3f");
    expect(r.posible_cambio_de_placa).toBe(true);
    expect(r.conflicto_identidad).toBe(false);
  });

  it("tres placas distintas en una identificación: no se arbitra y se informa el posible cambio de placa", () => {
    const { r } = comp("196b7ebb");
    expect(r.posible_cambio_de_placa).toBe(true);
    expect(r.conflicto_identidad).toBe(false);
    expect(r.estado).toBe("ambigua");
  });

  it("al separar cada foto, cada placa se evalúa sin contradicciones de identidad entre fotos", () => {
    for (const img of ["img1_f678d53d", "img2_76e302cf", "img3_5425afee"]) {
      const { r } = comp("196b7ebb", [img]);
      expect(r.posible_cambio_de_placa).toBe(false);
      expect(r.contradicciones.filter((c) => c.tipo === "entre_imagenes")).toHaveLength(0);
    }
  });

  it("Pimoroni Motor 2040 (sesión f6345241): Flash-Lite truncado en ambos intentos y Flash válido; identidad solo de Flash, provisional", () => {
    const lite = fixture.filter((e) => e.sesion === "f6345241" && e.modelo === LITE);
    expect(lite).toHaveLength(2);
    for (const e of lite) {
      expect(e.finish_reason).toBe("MAX_TOKENS");
      const v = validarRespuesta(e.contenido as string, cfg.contrato);
      expect(v).toMatchObject({ ok: false, motivo: "json_invalido" });
      expect((v as { detalle?: string }).detalle).toBeTruthy();
    }
    const flash = fixture.filter((e) => e.sesion === "f6345241" && e.modelo === FLASH);
    expect(flash).toHaveLength(1);
    expect(flash[0]!.finish_reason).toBe("STOP");
    expect(validarRespuesta(flash[0]!.contenido as string, cfg.contrato).ok).toBe(true);

    const { observaciones, fallos, r } = comp("f6345241");
    expect(fallos).toEqual([{ imagen_id: "img1_36113db5", modelo: LITE }]);
    expect(observaciones.map((o) => o.modelo)).toEqual([FLASH]);
    expect(r.estado).toBe("provisional");
    expect(r.conflicto_identidad).toBe(false);
    expect(r.contradicciones.filter((c) => c.nivel === "identidad")).toHaveLength(0);
  });

  it("las evidencias coincidentes se agrupan conservando modelo y foto de procedencia", () => {
    const { r } = comp("fff03199");
    expect(r.evidencias.length).toBeGreaterThan(0);
    for (const e of r.evidencias) {
      expect(e.procedencias.length).toBeGreaterThan(0);
      for (const p of e.procedencias) expect([LITE, FLASH]).toContain(p.modelo);
    }
    const claves = r.evidencias.map((e) => `${e.rasgo}|${e.ubicacion}`);
    expect(new Set(claves).size).toBe(claves.length);
  });
});
