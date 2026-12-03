import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CONFIG_POR_DEFECTO,
  costoUsd,
  estimarDecision,
  estimarIdentificacion,
  tarifaVigente,
  validarConfig,
} from "../src/config";

describe("configuración (tarea 3)", () => {
  it("la configuración por defecto es válida y deja las llamadas reales deshabilitadas", () => {
    const c = validarConfig(CONFIG_POR_DEFECTO);
    expect(c.real.enabled).toBe(false);
    expect(c.modelos).toEqual({ primario_a: "gemini-3.5-flash-lite", primario_b: "gemini-3.8-flash", decision: "gemini-decision-1" });
  });

  it("rechaza una configuración inválida al iniciar", () => {
    expect(() => validarConfig({ ...CONFIG_POR_DEFECTO, rondas_maximas: 0 })).toThrow(/Configuración inválida/);
    expect(() => validarConfig({ ...CONFIG_POR_DEFECTO, imagen: { ...CONFIG_POR_DEFECTO.imagen, minLadoMenor: 700 } })).toThrow(/Configuración inválida/);
    expect(() => validarConfig({ ...CONFIG_POR_DEFECTO, campo_extra: 1 })).toThrow(/Configuración inválida/);
    const sinTarifa = structuredClone(CONFIG_POR_DEFECTO);
    delete sinTarifa.tarifas["gemini-decision-1"];
    expect(() => validarConfig(sinTarifa)).toThrow(/falta la tarifa/);
  });

  it("una política real habilitada exige autorización, presupuesto y número de llamadas", () => {
    const c = structuredClone(CONFIG_POR_DEFECTO);
    c.real.enabled = true;
    expect(() => validarConfig(c)).toThrow(/approval_id/);
    c.real.approval_id = "aut-1";
    c.real.max_budget_usd = 1;
    c.real.max_calls = 10;
    expect(validarConfig(c).real.enabled).toBe(true);
  });

  it("la plantilla versionada de configuración real es válida y deja las llamadas reales deshabilitadas", () => {
    const ruta = fileURLToPath(new URL("../../../pruebas-reales/config-real.ejemplo.json", import.meta.url));
    const c = validarConfig(JSON.parse(readFileSync(ruta, "utf8")));
    expect(c.real).toMatchObject({ enabled: false, approval_id: null, max_budget_usd: 0, max_calls: 0 });
  });

  it("no contiene claves ni credenciales", () => {
    const json = JSON.stringify(CONFIG_POR_DEFECTO);
    expect(json).not.toMatch(/api[_-]?key|secret|token"\s*:\s*"/i);
  });

  it("aplica la tarifa vigente de gemini-3.8-flash antes y después del 1/1/2027", () => {
    expect(tarifaVigente(CONFIG_POR_DEFECTO, "gemini-3.8-flash", new Date("2026-12-31T23:59:59Z")).entrada_usd_por_millon).toBe(0.75);
    expect(tarifaVigente(CONFIG_POR_DEFECTO, "gemini-3.8-flash", new Date("2027-01-01T00:00:00Z")).entrada_usd_por_millon).toBe(1.5);
    expect(tarifaVigente(CONFIG_POR_DEFECTO, "gemini-3.8-flash", new Date("2027-01-01T00:00:00Z")).salida_usd_por_millon).toBe(7.5);
  });
});

describe("unidades de tarifa por millón de tokens", () => {
  it("un millón de tokens de entrada cuesta exactamente la tarifa publicada", () => {
    const t = tarifaVigente(CONFIG_POR_DEFECTO, "gemini-3.5-flash-lite", new Date("2026-12-02T00:00:00Z"));
    expect(costoUsd(t, 1_000_000, 0)).toBeCloseTo(0.3, 12);
    expect(costoUsd(t, 0, 1_000_000)).toBeCloseTo(2.5, 12);
  });

  it("1000 tokens de entrada y 1000 de salida en gemini-3.8-flash (2026) cuestan 0,0045 USD", () => {
    const t = tarifaVigente(CONFIG_POR_DEFECTO, "gemini-3.8-flash", new Date("2026-12-02T00:00:00Z"));
    // (1000 × 0,75 + 1000 × 3,75) / 1.000.000
    expect(costoUsd(t, 1000, 1000)).toBeCloseTo(0.0045, 12);
  });

  it("Decision factura solo la entrada a 0,10 USD por millón", () => {
    const t = tarifaVigente(CONFIG_POR_DEFECTO, "gemini-decision-1", new Date("2026-12-02T00:00:00Z"));
    expect(costoUsd(t, 424, 0)).toBeCloseTo(0.0000424, 12);
  });

  it("la estimación conservadora suma texto, imagen, salida y razonamiento", () => {
    const f = new Date("2026-12-02T00:00:00Z");
    const tok = CONFIG_POR_DEFECTO.tokens;
    const esperado = ((tok.entrada_max_texto + tok.entrada_max_por_imagen) * 0.75 + (tok.salida_max + tok.razonamiento_max) * 3.75) / 1_000_000;
    expect(estimarIdentificacion(CONFIG_POR_DEFECTO, "gemini-3.8-flash", f)).toBeCloseTo(esperado, 12);
    const esperadoDecision = ((tok.decision_texto_max + 2 * tok.decision_max_por_imagen) * 0.1) / 1_000_000;
    expect(estimarDecision(CONFIG_POR_DEFECTO, 2, f)).toBeCloseTo(esperadoDecision, 12);
  });

  it("la estimación es un límite superior del costo con el uso típico simulado", () => {
    const f = new Date("2026-12-02T00:00:00Z");
    const t = tarifaVigente(CONFIG_POR_DEFECTO, "gemini-3.8-flash", f);
    expect(estimarIdentificacion(CONFIG_POR_DEFECTO, "gemini-3.8-flash", f)).toBeGreaterThan(costoUsd(t, 1800, 300));
  });
});
