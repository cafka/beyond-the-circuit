import { describe, expect, it } from "vitest";
import type { Candidato } from "@btc/shared";
import { CLAVE_NINGUNA, construirPreguntaDecision, normalizarDecision, PREGUNTA_ID } from "../src/proveedores/decisionAdapter";
import { MockDecision } from "../src/proveedores/mock";
import { construirPromptIdentificacion } from "../src/proveedores/prompt";
import { validarRespuesta } from "../src/proveedores/validador";
import { configPrueba, placa } from "./helpers";

const limites = configPrueba().contrato;

const cand = (id: string, modelo: string): Candidato => ({
  id,
  atributos: { fabricante: "Ejemplo Labs", familia: "Demo", modelo_comercial: modelo, variante_fisica: null, sku: null, revision_hardware: null },
  origen: "afirmada_por_modelo",
  fuentes: [],
});

describe("validación de respuestas (tarea 6.2)", () => {
  it("acepta un objeto JSON directo y su texto", () => {
    expect(validarRespuesta(placa(), limites).ok).toBe(true);
    expect(validarRespuesta(JSON.stringify(placa()), limites).ok).toBe(true);
  });

  it("rechaza JSON inválido", () => {
    expect(validarRespuesta("{ no es json", limites)).toEqual({ ok: false, motivo: "json_invalido" });
  });

  it("rechaza un JSON codificado como cadena (doble codificación)", () => {
    expect(validarRespuesta(JSON.stringify(JSON.stringify(placa())), limites)).toEqual({ ok: false, motivo: "json_codificado_como_cadena" });
  });

  it("rechaza un JSON metido dentro de un campo (por ejemplo `response`)", () => {
    expect(validarRespuesta({ response: JSON.stringify(placa()) }, limites).ok).toBe(false);
    expect(validarRespuesta({ ...placa(), fabricante: JSON.stringify({ a: 1 }) }, limites)).toEqual({ ok: false, motivo: "json_codificado_como_cadena" });
  });

  it("rechaza campos de confianza y límites excedidos", () => {
    expect(validarRespuesta({ ...placa(), confianza: 0.9 }, limites).ok).toBe(false);
    expect(validarRespuesta({ ...placa(), accesorios_visibles: Array.from({ length: limites.maxLista + 1 }, () => "x") }, limites).ok).toBe(false);
  });
});

describe("prompt de identificación (tarea 6.3)", () => {
  it("incluye el idioma elegido y pide transcribir nombres y códigos sin traducir", () => {
    expect(construirPromptIdentificacion("es", limites)).toMatch(/in Spanish/);
    expect(construirPromptIdentificacion("en", limites)).toMatch(/in English/);
    expect(construirPromptIdentificacion("es", limites)).toMatch(/exactly as printed\. Do not translate them/);
  });

  it("no pide confianza, probabilidades ni narración", () => {
    const p = construirPromptIdentificacion("es", limites);
    expect(p).not.toMatch(/confian|confidence|probab|percent|porcentaje|reasoning|explain/i);
    expect(p).toMatch(/No prose, no Markdown/);
  });

  it("pide las advertencias de calidad de imagen en la misma consulta", () => {
    expect(construirPromptIdentificacion("es", limites)).toMatch(/advertencias_imagen: .*desenfoque/);
  });

  it("depende solo del idioma y los límites: no puede recibir identidades previas", () => {
    expect(construirPromptIdentificacion.length).toBe(2);
    expect(construirPromptIdentificacion("es", limites)).toBe(construirPromptIdentificacion("es", limites));
    expect(construirPromptIdentificacion("es", limites)).not.toMatch(/Placa Demo|previous|anterior/i);
  });
});

describe("adaptador de Gemini Decision (tarea 6.4)", () => {
  it("incluye siempre el comodín «ninguna» y queda primero en orden alfabético", () => {
    const p = construirPreguntaDecision([cand("c2", "Placa Demo X2"), cand("c1", "Placa Demo X1")]);
    const claves = Object.keys(p.criterios).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    expect(claves[0]).toBe(CLAVE_NINGUNA);
    expect(claves).toEqual([CLAVE_NINGUNA, "c1", "c2"]);
    expect(p.mapa).toEqual({ c1: "c1", c2: "c2" });
    expect(Object.values(p.criterios).join(" ")).not.toMatch(/confian|probab/i);
  });

  it("asigna las claves en orden determinista, independiente del orden de llegada", () => {
    const x = construirPreguntaDecision([cand("c1", "X1"), cand("c2", "X2")]);
    const y = construirPreguntaDecision([cand("c2", "X2"), cand("c1", "X1")]);
    expect(x).toEqual(y);
  });

  it("empate exacto: gana la clave comodín (regla documentada de la API reproducida por el simulador)", async () => {
    const p = construirPreguntaDecision([cand("c1", "X1"), cand("c2", "X2")]);
    const d = new MockDecision("d", () => ({ tipo: "empate", claves: [CLAVE_NINGUNA, "c1", "c2"] }));
    const nativa = await d.decidir({ imagenes: [], instrucciones: p.instrucciones, criterios: p.criterios, pregunta_id: PREGUNTA_ID, signal: new AbortController().signal });
    expect(normalizarDecision(nativa, p)).toMatchObject({ utilizable: true, seleccion: "ninguna" });
  });

  it("descarta probabilidades y confianza al normalizar", async () => {
    const p = construirPreguntaDecision([cand("c1", "X1"), cand("c2", "X2")]);
    const nativa = { answers: { [PREGUNTA_ID]: { type: "choice", choice: "c2", confidence: 0.51, probabilities: { c2: 0.51 } } }, usage: { total_input_tokens: 500, total_output_tokens: 0 } };
    const r = normalizarDecision(nativa, p);
    expect(r).toEqual({ utilizable: true, seleccion: "c2", uso: { tokens_entrada: 500, tokens_salida: 0, por_modalidad: null, costo_informado_usd: null } });
    expect(JSON.stringify(r)).not.toMatch(/confidence|probabilit/);
  });

  it("una clave desconocida o una respuesta sin `choice` no es utilizable", () => {
    const p = construirPreguntaDecision([cand("c1", "X1"), cand("c2", "X2")]);
    expect(normalizarDecision({ answers: { [PREGUNTA_ID]: { type: "choice", choice: "c9" } } }, p)).toMatchObject({ utilizable: false, motivo: "clave_desconocida" });
    expect(normalizarDecision({ answers: {} }, p)).toMatchObject({ utilizable: false, motivo: "sin_choice" });
    expect(normalizarDecision({ answers: { [PREGUNTA_ID]: { type: "noul" } } }, p)).toMatchObject({ utilizable: false });
  });
});
