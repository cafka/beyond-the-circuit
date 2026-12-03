import { describe, expect, it, vi } from "vitest";
import { CONFIG_POR_DEFECTO } from "../src/config";
import { arrancar, exigirAutorizacionReal } from "../src/arranque";
import { clasificarError, crearClienteGemini, GeminiDecisionAdapter, GeminiProvider, type ClienteGemini } from "../src/proveedores/gemini";
import { construirPreguntaDecision, normalizarDecision, PREGUNTA_ID } from "../src/proveedores/decisionAdapter";
import { ErrorProveedor, type RazonamientoModo, type SolicitudIdentificacion } from "../src/proveedores/tipos";
import { validarRespuesta } from "../src/proveedores/validador";
import { LedgerReal } from "../src/presupuesto/ledgerReal";
import { placa } from "./helpers";

const cfg = structuredClone(CONFIG_POR_DEFECTO);
const imagen = { id: "img1", bytes: new Uint8Array([1, 2, 3]), mime: "image/png" };

function doble(over: Partial<{ generate: ClienteGemini["models"]["generateContent"]; create: ClienteGemini["decisions"]["create"] }> = {}) {
  const generate = vi.fn(over.generate ?? (async () => ({ text: JSON.stringify(placa()), usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 200, thoughtsTokenCount: 100 } })));
  const create = vi.fn(over.create ?? (async () => ({ answers: { [PREGUNTA_ID]: { type: "choice", choice: "c1", confidence: 0.8, probabilities: {} } }, usage: { total_input_tokens: 700, total_output_tokens: 0 } })));
  const cliente: ClienteGemini = { models: { generateContent: generate }, decisions: { create } };
  return { cliente, generate, create };
}

describe("GeminiProvider con el SDK sustituido por un doble (tarea 12.1, sin red)", () => {
  it("envía una sola imagen en línea, el JSON Schema, el idioma y los límites de salida y razonamiento", async () => {
    const { cliente, generate } = doble();
    const p = new GeminiProvider("gemini-3.8-flash", cliente, cfg);
    const r = await p.identificar({ imagen, idioma: "en", signal: new AbortController().signal, ronda: 1 });
    const arg = generate.mock.calls[0]![0]!;
    expect(arg.model).toBe("gemini-3.8-flash");
    expect(arg.contents[0]!.parts).toHaveLength(2);
    expect(arg.contents[0]!.parts[1]).toEqual({ inlineData: { mimeType: "image/png", data: "AQID" } });
    expect((arg.contents[0]!.parts[0] as { text: string }).text).toMatch(/in English/);
    expect(arg.config.responseMimeType).toBe("application/json");
    expect(arg.config.responseJsonSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(arg.config.maxOutputTokens).toBe(cfg.tokens.salida_max);
    expect(arg.config.thinkingConfig).toEqual({ thinkingLevel: "MEDIUM" });
    expect(validarRespuesta(r.contenido, cfg.contrato).ok).toBe(true);
  });

  it("envía el esquema sin límites de tamaño, y la validación de la respuesta sigue aplicando los límites", async () => {
    const { cliente, generate } = doble({
      generate: async () => ({ text: JSON.stringify({ ...placa(), fabricante: "x".repeat(cfg.contrato.maxCadena + 1) }) }),
    });
    const r = await new GeminiProvider("m", cliente, cfg).identificar({ imagen, idioma: "es", signal: new AbortController().signal, ronda: 1 });
    const enviado = JSON.stringify(generate.mock.calls[0]![0]!.config.responseJsonSchema);
    expect(enviado).not.toMatch(/maxLength|maxItems|minItems|\$schema/);
    expect(validarRespuesta(r.contenido, cfg.contrato)).toMatchObject({ ok: false, errores: [expect.objectContaining({ campo: "fabricante" })] });
  });

  it("cuenta los tokens de razonamiento como salida facturable", async () => {
    const { cliente } = doble();
    const r = await new GeminiProvider("m", cliente, cfg).identificar({ imagen, idioma: "es", signal: new AbortController().signal, ronda: 1 });
    expect(r.uso).toEqual({ tokens_entrada: 1500, tokens_salida: 300, tokens_razonamiento: 100, por_modalidad: null, costo_informado_usd: null });
  });

  describe("modo de razonamiento (tarea 3.2/3.3)", () => {
    const sol = (extra: Partial<SolicitudIdentificacion> = {}): SolicitudIdentificacion => ({ imagen, idioma: "es", signal: new AbortController().signal, ronda: 1, ...extra });
    const conModo = (modo: RazonamientoModo) => {
      const c = structuredClone(cfg);
      c.razonamiento["gemini-3.8-flash"] = { niveles_admitidos: ["LOW", "MEDIUM", "HIGH"], modo: modo as never, salida_max_techo: 4096 };
      return c;
    };

    it("nivel: envía thinkingLevel y nunca thinkingBudget; describir lo informa", async () => {
      const c = conModo({ tipo: "nivel", nivel: "LOW" });
      const { cliente, generate } = doble();
      const p = new GeminiProvider("gemini-3.8-flash", cliente, c);
      await p.identificar(sol());
      expect(generate.mock.calls[0]![0]!.config.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
      expect(p.describir(sol()).razonamiento_config).toEqual({ tipo: "nivel", nivel: "LOW" });
      expect(p.describir(sol()).parametros).toMatchObject({ thinkingConfig: { thinkingLevel: "LOW" } });
    });

    it("omitir: no envía thinkingConfig", async () => {
      const c = conModo({ tipo: "omitir" });
      const { cliente, generate } = doble();
      const p = new GeminiProvider("gemini-3.8-flash", cliente, c);
      await p.identificar(sol());
      expect("thinkingConfig" in generate.mock.calls[0]![0]!.config).toBe(false);
      expect(p.describir(sol()).razonamiento_config).toEqual({ tipo: "omitir" });
    });

    it("presupuesto configurado: envía thinkingBudget sin thinkingLevel", async () => {
      const c = conModo({ tipo: "presupuesto", tokens: cfg.tokens.razonamiento_max });
      const { cliente, generate } = doble();
      const p = new GeminiProvider("gemini-3.8-flash", cliente, c);
      await p.identificar(sol());
      const tc = generate.mock.calls[0]![0]!.config.thinkingConfig as Record<string, unknown>;
      expect(tc).toHaveProperty("thinkingBudget");
      expect(tc).not.toHaveProperty("thinkingLevel");
      expect(p.describir(sol()).razonamiento_config).toEqual({ tipo: "presupuesto", tokens: tc.thinkingBudget });
    });

    it("el ajuste por llamada reemplaza razonamiento y salida_max, y describir lo refleja", async () => {
      const { cliente, generate } = doble();
      const p = new GeminiProvider("gemini-3.8-flash", cliente, cfg);
      const s = sol({ ajuste: { razonamiento: { tipo: "nivel", nivel: "MEDIUM" }, salida_max: 3000 } });
      await p.identificar(s);
      const config = generate.mock.calls[0]![0]!.config;
      expect(config.thinkingConfig).toEqual({ thinkingLevel: "MEDIUM" });
      expect(config.maxOutputTokens).toBe(3000);
      const d = p.describir(s);
      expect(d.razonamiento_config).toEqual({ tipo: "nivel", nivel: "MEDIUM" });
      expect(d.salida_max).toBe(3000);
      // Sin ajuste, la siguiente llamada vuelve a la configuración.
      expect(p.describir(sol()).salida_max).toBe(cfg.tokens.salida_max);
    });
  });

  it("clasifica los errores del SDK", () => {
    expect(clasificarError({ status: 400, message: "x" }).clase).toBe("rechazo_previo");
    expect(clasificarError({ status: 429, message: "x" }).clase).toBe("rechazo_previo");
    expect(clasificarError({ status: 503, message: "x" }).clase).toBe("transitorio");
    expect(clasificarError(new Error("fetch failed")).clase).toBe("transitorio");
    expect(clasificarError(new Error("raro")).clase).toBe("no_reintentable");
  });

  it("propaga la cancelación sin reclasificarla", async () => {
    const ctrl = new AbortController();
    const { cliente } = doble({ generate: async () => { ctrl.abort(); throw new DOMException("x", "AbortError"); } });
    await expect(new GeminiProvider("m", cliente, cfg).identificar({ imagen, idioma: "es", signal: ctrl.signal, ronda: 1 })).rejects.toBeInstanceOf(DOMException);
  });

  it("un error HTTP del SDK se convierte en ErrorProveedor", async () => {
    const { cliente } = doble({ generate: async () => { throw Object.assign(new Error("quota"), { status: 429 }); } });
    await expect(new GeminiProvider("m", cliente, cfg).identificar({ imagen, idioma: "es", signal: new AbortController().signal, ronda: 1 })).rejects.toBeInstanceOf(ErrorProveedor);
  });
});

describe("GeminiDecisionAdapter con el SDK sustituido por un doble (tarea 12.1, sin red)", () => {
  it("arma una sola pregunta choice con imágenes en línea, resolución y sin reintentos del SDK", async () => {
    const { cliente, create } = doble();
    const pregunta = construirPreguntaDecision([
      { id: "c1", atributos: { fabricante: null, familia: null, modelo_comercial: "X1", variante_fisica: null, sku: null, revision_hardware: null }, origen: "afirmada_por_modelo", fuentes: [] },
      { id: "c2", atributos: { fabricante: null, familia: null, modelo_comercial: "X2", variante_fisica: null, sku: null, revision_hardware: null }, origen: "afirmada_por_modelo", fuentes: [] },
    ]);
    const d = new GeminiDecisionAdapter("gemini-decision-1", cliente, cfg);
    const nativa = await d.decidir({ imagenes: [imagen], instrucciones: pregunta.instrucciones, criterios: pregunta.criterios, pregunta_id: PREGUNTA_ID, signal: new AbortController().signal });
    const [cuerpo, opciones] = create.mock.calls[0]!;
    const body = cuerpo!;
    expect(body.model).toBe("gemini-decision-1");
    expect(body.input[1]).toEqual({ type: "image", data: "AQID", mime_type: "image/png", resolution: "low" });
    expect(Object.keys(body.questions)).toEqual([PREGUNTA_ID]);
    expect(body.questions[PREGUNTA_ID]!.type).toBe("choice");
    expect(Object.keys(body.questions[PREGUNTA_ID]!.criteria).sort()).toEqual(["c1", "c2"]);
    expect(opciones).toMatchObject({ retries: { strategy: "none" } });
    expect(normalizarDecision(nativa, pregunta)).toMatchObject({ utilizable: true, seleccion: "c1" });
  });

  it("respeta la señal de cancelación", async () => {
    const { cliente } = doble({ create: () => new Promise(() => {}) });
    const ctrl = new AbortController();
    const d = new GeminiDecisionAdapter("gemini-decision-1", cliente, cfg);
    const p = d.decidir({ imagenes: [], instrucciones: "x", criterios: { c1: "", c2: "" }, pregunta_id: PREGUNTA_ID, signal: ctrl.signal });
    ctrl.abort();
    await expect(p).rejects.toBeInstanceOf(DOMException);
  });
});

describe("cliente real del SDK", () => {
  it("se construye con apiVersion v1beta y expone models y decisions, sin hacer llamadas", () => {
    const c = crearClienteGemini("clave-falsa-sin-uso") as unknown as { models: unknown; decisions: { create: unknown } };
    expect(c.models).toBeDefined();
    expect(typeof c.decisions.create).toBe("function");
  });
});

describe("bloqueo de llamadas reales (tareas 12.2 y ajuste 1)", () => {
  it("con la política deshabilitada, exigirAutorizacionReal y el arranque en modo real se niegan", () => {
    expect(() => exigirAutorizacionReal(cfg, null, "k")).toThrow(/deshabilitadas/);
    expect(() => arrancar(cfg, "real", { GEMINI_API_KEY: "k" })).toThrow(/deshabilitadas/);
  });

  it("con la política habilitada pero sin diario recuperable, se niega", () => {
    const c = structuredClone(cfg);
    c.real = { enabled: true, approval_id: "a", max_budget_usd: 1, max_calls: 1, ledger_path: "no/existe/ledger.jsonl" };
    expect(() => exigirAutorizacionReal(c, new LedgerReal(c.real.ledger_path, c.real), "k")).toThrow(/no se puede recuperar de forma fiable \(diario_inexistente\)/);
  });

  it("el modo simulado no requiere clave ni diario", () => {
    expect(arrancar(cfg, "simulado", {}).modo).toBe("simulado");
  });
});
