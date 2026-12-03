import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RegistroConsultaSchema } from "@btc/shared";
import { CuentaIdentificacion, BudgetGuard } from "../src/presupuesto/budgetGuard";
import { estimarIdentificacion, type Config } from "../src/config";
import { Orquestador } from "../src/orquestador";
import { RegistroNulo, type Registro } from "../src/registro/registro";
import { calcularAjusteTruncamiento } from "../src/proveedores/ajusteTruncamiento";
import { MockDecision, MockProvider, type Fixture } from "../src/proveedores/mock";
import { crearSesion, type ImagenSesion } from "../src/sesion";
import { A, B, D, configPrueba, placa } from "./helpers";

/** Respuestas truncadas REALES (sesión f6345241, Flash-Lite, finishReason MAX_TOKENS). */
const truncadas = (
  JSON.parse(readFileSync(new URL("./fixtures/respuestas-reales.json", import.meta.url), "utf8")) as {
    respuestas: { sesion: string; modelo: string; finish_reason: string | null; contenido: string }[];
  }
).respuestas.filter((e) => e.sesion === "f6345241" && e.modelo === "gemini-3.5-flash-lite" && e.finish_reason === "MAX_TOKENS");

const TRUNCADA: Fixture = { tipo: "crudo", contenido: truncadas[0]!.contenido, metadatos: { finishReason: "MAX_TOKENS" } };
const ok = (): Fixture => ({ tipo: "ok", observacion: placa() });

/** Proveedor sin `describir`: la huella no puede reflejar el ajuste propuesto. */
class MockSinDescribir extends MockProvider {
  override describir = undefined as unknown as MockProvider["describir"];
}

class RegistroEspia extends RegistroNulo {
  readonly eventos: { evento: string; datos?: Record<string, unknown> }[] = [];
  override log(_nivel?: Parameters<Registro["log"]>[0], evento?: string, datos?: Record<string, unknown>) {
    this.eventos.push({ evento: evento ?? "", ...(datos ? { datos } : {}) });
  }
}

function montar(opts: { a: (intento: number) => Fixture; config?: (c: Config) => void; salidaMaxMock?: number; sinDescribir?: boolean }) {
  const config = configPrueba(opts.config);
  const registro = new RegistroEspia();
  const pa = opts.sinDescribir ? new MockSinDescribir(A, (_s, i) => opts.a(i)) : new MockProvider(A, (_s, i) => opts.a(i), opts.salidaMaxMock);
  const pb = new MockProvider(B, () => ok(), opts.salidaMaxMock);
  const dec = new MockDecision(D, () => ({ tipo: "elegir", clave: "c1" }));
  const orq = new Orquestador({ config, proveedores: [pa, pb], decision: dec, presupuesto: new BudgetGuard(null), registro });
  const sesion = crearSesion({
    id: "s1",
    idioma: "es",
    ahora_ms: 0,
    max_usd: config.presupuesto_por_identificacion.max_usd,
    max_inferencias: config.presupuesto_por_identificacion.max_inferencias,
  });
  const ronda = async () => {
    sesion.ronda++;
    const bytes = new Uint8Array([1]);
    const img: ImagenSesion = { id: "img1", bytes, mime: "image/png", hash: createHash("sha256").update(bytes).digest("hex"), ronda: sesion.ronda };
    sesion.imagenes.push(img);
    sesion.bytes += 1;
    return orq.ejecutarRonda(sesion, img);
  };
  return { sesion, ronda, pa, pb, config, registro };
}

describe("calcularAjusteTruncamiento (tarea 4.1)", () => {
  const modelo = { niveles_admitidos: ["LOW", "MEDIUM", "HIGH"] as ("MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH")[], salida_max_techo: 4096 };

  it("modo nivel con un nivel inferior admitido: baja un nivel y conserva la salida", () => {
    expect(calcularAjusteTruncamiento({ tipo: "nivel", nivel: "HIGH" }, 2048, modelo)).toEqual({ razonamiento: { tipo: "nivel", nivel: "MEDIUM" }, salida_max: 2048 });
  });

  it("modo nivel en el mínimo admitido: sube la salida (el doble, sin pasar del techo)", () => {
    expect(calcularAjusteTruncamiento({ tipo: "nivel", nivel: "LOW" }, 2048, modelo)).toEqual({ salida_max: 4096 });
    expect(calcularAjusteTruncamiento({ tipo: "presupuesto", tokens: 1024 }, 3000, modelo)).toEqual({ salida_max: 4096 });
  });

  it("salida en el techo y sin nivel inferior: null", () => {
    expect(calcularAjusteTruncamiento({ tipo: "presupuesto", tokens: 1024 }, 4096, modelo)).toBeNull();
    expect(calcularAjusteTruncamiento({ tipo: "nivel", nivel: "LOW" }, 4096, modelo)).toBeNull();
    expect(calcularAjusteTruncamiento({ tipo: "omitir" }, 5000, modelo)).toBeNull();
  });
});

describe("política ante MAX_TOKENS en el orquestador (tareas 4.1 a 4.3)", () => {
  it("configuración por defecto: exactamente un reintento con salida_max 4096 y huella distinta", async () => {
    const m = montar({ a: (i) => (i === 1 ? TRUNCADA : ok()) });
    await m.ronda();
    expect(m.pa.llamadas).toHaveLength(2);
    expect(m.pa.llamadas[0]!.ajuste).toBeUndefined();
    expect(m.pa.llamadas[1]!.ajuste).toEqual({ salida_max: 4096 });
    const consultas = m.sesion.consultas.filter((c) => c.modelo === A);
    expect(consultas.map((c) => c.salida_max)).toEqual([2048, 4096]);
    expect(consultas[0]!.huella_parametros).not.toBe(consultas[1]!.huella_parametros);
    expect(consultas[0]).toMatchObject({ resultado: "esquema_invalido", motivo: "respuesta_truncada", finish_reason: "MAX_TOKENS" });
    expect(consultas[1]!.resultado).toBe("ok");
    expect(consultas.every((c) => RegistroConsultaSchema.safeParse(c).success)).toBe(true);
  });

  it("segunda truncación en el techo: no hay más reintentos y el modelo se registra como fallido", async () => {
    const m = montar({ a: (i) => (i <= 2 ? { ...TRUNCADA, contenido: truncadas[i - 1]!.contenido } : ok()) });
    await m.ronda();
    expect(m.pa.llamadas).toHaveLength(2);
    expect(m.sesion.consultas.filter((c) => c.modelo === A && c.motivo === "respuesta_truncada")).toHaveLength(2);
    expect(m.sesion.resultado!.motivos_parciales).toContain("proveedor_fallido");
  });

  it("salida_max ya en el techo y sin nivel inferior: cero reintentos", async () => {
    const m = montar({ a: () => TRUNCADA, config: (c) => (c.tokens.salida_max = 4096), salidaMaxMock: 4096 });
    await m.ronda();
    expect(m.pa.llamadas).toHaveLength(1);
    expect(m.sesion.resultado!.motivos_parciales).toContain("proveedor_fallido");
  });

  it("modo nivel con nivel inferior admitido: el reintento baja el nivel y conserva salida_max", async () => {
    const m = montar({
      a: (i) => (i === 1 ? TRUNCADA : ok()),
      config: (c) => {
        c.razonamiento[A] = { niveles_admitidos: ["LOW", "MEDIUM", "HIGH"], modo: { tipo: "nivel", nivel: "HIGH" }, salida_max_techo: 4096 };
      },
    });
    await m.ronda();
    expect(m.pa.llamadas[1]!.ajuste).toEqual({ razonamiento: { tipo: "nivel", nivel: "MEDIUM" }, salida_max: 2048 });
  });

  it("error transitorio: conserva la política de reintento anterior (misma solicitud, sin ajuste)", async () => {
    const m = montar({ a: (i) => (i === 1 ? { tipo: "error", clase: "transitorio" } : ok()) });
    await m.ronda();
    expect(m.pa.llamadas).toHaveLength(2);
    expect(m.pa.llamadas[1]!.ajuste).toBeUndefined();
  });

  it("proveedor sin describir truncando: huella idéntica, cero reintentos, evento descartado y se usa el otro modelo", async () => {
    const m = montar({ a: () => TRUNCADA, sinDescribir: true });
    await m.ronda();
    expect(m.pa.llamadas).toHaveLength(1);
    const d = m.registro.eventos.filter((e) => e.evento === "reintento_descartado");
    expect(d).toHaveLength(1);
    expect(d[0]!.datos).toMatchObject({ modelo: A, motivo: "respuesta_truncada", causa: "huella_identica" });
    expect(m.registro.eventos.some((e) => e.evento === "reintento")).toBe(false);
    expect(m.sesion.resultado!.motivos_parciales).toContain("proveedor_fallido");
    expect(m.sesion.consultas.some((c) => c.modelo === B && c.resultado === "ok")).toBe(true);
  });

  it("error transitorio seguido de éxito: reintenta aunque la huella sea idéntica", async () => {
    const m = montar({ a: (i) => (i === 1 ? { tipo: "error", clase: "transitorio" } : ok()), sinDescribir: true });
    await m.ronda();
    expect(m.pa.llamadas).toHaveLength(2);
    expect(m.registro.eventos.some((e) => e.evento === "reintento_descartado")).toBe(false);
    expect(m.sesion.consultas.filter((c) => c.modelo === A).at(-1)!.resultado).toBe("ok");
  });

  it("JSON inválido sin MAX_TOKENS: conserva la política anterior (un reintento sin ajuste)", async () => {
    const m = montar({ a: (i) => (i === 1 ? { tipo: "crudo", contenido: "{no es json" } : ok()) });
    await m.ronda();
    expect(m.pa.llamadas).toHaveLength(2);
    expect(m.pa.llamadas[1]!.ajuste).toBeUndefined();
    expect(m.registro.eventos.some((e) => e.evento === "reintento_descartado")).toBe(false);
  });

  it("la reserva del reintento usa los parámetros ajustados (salida_max 4096) y supera la del primer intento", async () => {
    const m = montar({ a: (i) => (i === 1 ? TRUNCADA : ok()) });
    await m.ronda();
    const [primera, reintento] = m.sesion.consultas.filter((c) => c.modelo === A);
    const f = new Date();
    expect(reintento!.costo_estimado_usd).toBeCloseTo(estimarIdentificacion(m.config, A, f, 4096), 12);
    expect(reintento!.costo_estimado_usd).toBeGreaterThan(primera!.costo_estimado_usd);
  });

  it("presupuesto insuficiente para el reintento ajustado: no se ejecuta", async () => {
    const m = montar({ a: () => ({ ...TRUNCADA, uso: null }) });
    const f = new Date();
    // Margen justo para la primera pareja; el reintento con salida_max 4096 cuesta más y no cabe.
    m.sesion.cuenta = new CuentaIdentificacion(estimarIdentificacion(m.config, A, f) + estimarIdentificacion(m.config, B, f), 100);
    await m.ronda();
    expect(m.pa.llamadas).toHaveLength(1);
    expect(m.sesion.consultas.some((c) => c.modelo === A && c.resultado === "omitida_por_presupuesto")).toBe(true);
    expect(m.sesion.resultado!.motivos_parciales).toContain("presupuesto_agotado");
  });
});
