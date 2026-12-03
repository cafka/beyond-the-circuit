import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { Config } from "../src/config";
import { BudgetGuard } from "../src/presupuesto/budgetGuard";
import { Orquestador } from "../src/orquestador";
import { MockDecision, MockProvider, type Fixture, type ResolverDecision } from "../src/proveedores/mock";
import type { SolicitudIdentificacion } from "../src/proveedores/tipos";
import { crearSesion, type ImagenSesion, type Sesion } from "../src/sesion";
import { A, B, D, configPrueba, obs, placa } from "./helpers";

type PorRonda = (ronda: number, intento: number, s: SolicitudIdentificacion) => Fixture;

function montar(opts: {
  a: PorRonda;
  b: PorRonda;
  decision?: ResolverDecision;
  config?: (c: Config) => void;
  max_usd?: number;
}) {
  const config = configPrueba(opts.config);
  const pa = new MockProvider(A, (s, i) => opts.a(s.ronda, i, s));
  const pb = new MockProvider(B, (s, i) => opts.b(s.ronda, i, s));
  const dec = new MockDecision(D, opts.decision ?? (() => ({ tipo: "elegir", clave: "c1" })));
  const orq = new Orquestador({ config, proveedores: [pa, pb], decision: dec, presupuesto: new BudgetGuard(null) });
  const sesion = crearSesion({
    id: "s1",
    idioma: "es",
    ahora_ms: 0,
    max_usd: opts.max_usd ?? config.presupuesto_por_identificacion.max_usd,
    max_inferencias: config.presupuesto_por_identificacion.max_inferencias,
  });
  let n = 0;
  const ronda = async (s: Sesion = sesion) => {
    n++;
    s.ronda++;
    const bytes = new Uint8Array([n]);
    const img: ImagenSesion = { id: `img${n}`, bytes, mime: "image/png", hash: createHash("sha256").update(bytes).digest("hex"), ronda: s.ronda };
    s.imagenes.push(img);
    s.bytes += 1;
    return orq.ejecutarRonda(s, img);
  };
  return { orq, sesion, ronda, pa, pb, dec, config };
}

const ok = (o = placa()): Fixture => ({ tipo: "ok", observacion: o });

describe("orquestador (tarea 7)", () => {
  it("discrepancia de identidad: invoca Decision; si elige candidato, provisional con contradicciones arbitradas", async () => {
    const m = montar({ a: () => ok(placa()), b: () => ok(placa({ modelo_comercial: "Placa Demo X2" })) });
    await m.ronda();
    const r = m.sesion.resultado!;
    expect(m.dec.llamadas).toHaveLength(1);
    expect(r.estado).toBe("provisional");
    expect(r.arbitraje).toEqual({ seleccion: "c1" });
    expect(r.identidad?.modelo_comercial).toBe("Placa Demo X1");
    expect(r.contradicciones.find((c) => c.atributo === "modelo_comercial")?.estado).toBe("arbitrada");
    expect(r.candidatos_descartados).toHaveLength(1);
    expect(r.candidatos_descartados[0]!.motivo).toBe("no_seleccionado_en_arbitraje");
    // observaciones originales intactas
    expect(r.observaciones.map((o) => o.observacion.modelo_comercial).sort()).toEqual(["Placa Demo X1", "Placa Demo X2"]);
    // la consulta de arbitraje queda registrada con solo tokens de entrada
    const cd = r.consultas.find((c) => c.tipo === "decision")!;
    expect(cd.tokens_salida).toBe(0);
    expect(cd.costo_calculado_con_usage_usd).toBeCloseTo((cd.tokens_entrada! * 0.1) / 1_000_000, 15);
  });

  it("Decision con empate exacto: no es una selección; se mantiene ambigua y se pide evidencia", async () => {
    const m = montar({ a: () => ok(), b: () => ok(placa({ modelo_comercial: "Placa Demo X2" })), decision: () => ({ tipo: "empate", claves: ["c1", "c2"] }) });
    await m.ronda();
    const r = m.sesion.resultado!;
    expect(r.estado).toBe("ambigua");
    expect(r.arbitraje).toBeNull();
    expect(r.identidad).toBeNull();
    expect(r.motivos_parciales).toContain("arbitraje_no_disponible");
    expect(r.evidencia_solicitada).toMatchObject({ codigo: "zona_atributo", atributo: "modelo_comercial" });
    // la pregunta solo ofreció las dos alternativas
    expect(Object.keys(m.dec.llamadas[0]!.criterios).sort()).toEqual(["c1", "c2"]);
  });

  it("un modelo aporta candidato razonable y el otro no puede identificarlo: no se invoca Decision", async () => {
    const m = montar({ a: () => ok(), b: () => ok(obs({ fabricante: "Ejemplo Labs" })) });
    await m.ronda();
    expect(m.dec.llamadas).toHaveLength(0);
    expect(m.sesion.resultado!.estado).toBe("provisional");
    expect(m.sesion.resultado!.arbitraje).toBeNull();
  });

  it("diferencia de familia (clasificación) con el mismo modelo: no es contradicción ni dispara Decision", async () => {
    const m = montar({ a: () => ok(placa({ familia: "Dev Board" })), b: () => ok(placa({ familia: "Demo" })) });
    await m.ronda();
    const r = m.sesion.resultado!;
    expect(m.dec.llamadas).toHaveLength(0);
    expect(r.contradicciones).toHaveLength(0);
    expect(r.hallazgos).toContainEqual(expect.objectContaining({ tipo: "diferencia_de_clasificacion", atributo: "familia" }));
    expect(r.estado).not.toBe("ambigua");
  });

  it("tres candidatos distintos: no se invoca Decision (solo se arbitra entre exactamente dos)", async () => {
    const m = montar({
      a: (ronda) => ok(placa({ modelo_comercial: ["", "Placa Demo X1", "Placa Demo X2", "Placa Demo X3"][ronda]! })),
      b: (ronda) => ok(placa({ modelo_comercial: ["", "Placa Demo X1", "Placa Demo X2", "Placa Demo X3"][ronda]! })),
    });
    await m.ronda();
    await m.ronda();
    await m.ronda();
    expect(m.dec.llamadas).toHaveLength(0);
    expect(m.sesion.resultado!.estado).toBe("ambigua");
    expect(m.sesion.resultado!.posible_cambio_de_placa).toBe(true);
  });

  it("Decision sin respuesta utilizable: ambigua tras reintentos acotados", async () => {
    const m = montar({ a: () => ok(), b: () => ok(placa({ modelo_comercial: "Placa Demo X2" })), decision: () => ({ tipo: "crudo", respuesta: { answers: {} } }) });
    await m.ronda();
    expect(m.sesion.resultado!.estado).toBe("ambigua");
    expect(m.sesion.resultado!.motivos_parciales).toContain("arbitraje_no_disponible");
    expect(m.dec.llamadas.length).toBe(1 + m.config.reintentos.max_por_modelo);
  });

  it("sin candidatos razonables no se invoca Decision", async () => {
    const m = montar({ a: () => ok(obs()), b: () => ok(obs()) });
    await m.ronda();
    expect(m.dec.llamadas).toHaveLength(0);
    expect(m.sesion.resultado!.estado).toBe("placa_desconocida");
  });

  it("ausencia de placa: sin_placa y sin Decision", async () => {
    const m = montar({ a: () => ok(obs({ presencia_de_placa: false })), b: () => ok(obs({ presencia_de_placa: false })) });
    await m.ronda();
    expect(m.sesion.resultado!.estado).toBe("sin_placa");
    expect(m.dec.llamadas).toHaveLength(0);
  });

  it("falla un proveedor y el otro ve la placa con candidato: provisional, registrado como proveedor_fallido", async () => {
    const m = montar({ a: () => ({ tipo: "error", clase: "no_reintentable" }), b: () => ok() });
    await m.ronda();
    const r = m.sesion.resultado!;
    expect(r.estado).toBe("provisional");
    expect(r.motivos_parciales).toContain("proveedor_fallido");
    expect(r.identidad?.modelo_comercial).toBe("Placa Demo X1");
  });

  it("fallan ambos: fallo_total, la ronda se descarta y se puede reintentar", async () => {
    const m = montar({ a: () => ({ tipo: "error", clase: "no_reintentable" }), b: () => ({ tipo: "error", clase: "no_reintentable" }) });
    expect(await m.ronda()).toEqual({ tipo: "fallo_total" });
    expect(m.sesion.ronda).toBe(0);
    expect(m.sesion.imagenes).toHaveLength(0);
    expect(m.sesion.consultas.filter((c) => c.resultado === "error")).toHaveLength(2);
  });

  it("JSON inválido o en cadena: se descarta y se reintenta de forma acotada", async () => {
    const m = montar({
      a: (_r, intento) => (intento === 1 ? { tipo: "crudo", contenido: JSON.stringify(JSON.stringify(placa())) } : ok()),
      b: () => ({ tipo: "crudo", contenido: "{roto" }),
    });
    await m.ronda();
    const r = m.sesion.resultado!;
    expect(m.pa.llamadas).toHaveLength(2);
    expect(m.pb.llamadas).toHaveLength(1 + m.config.reintentos.max_por_modelo);
    expect(r.consultas.filter((c) => c.resultado === "esquema_invalido")).toHaveLength(3);
    expect(r.estado).toBe("provisional");
  });

  it("respeta el límite finito de reintentos por identificación", async () => {
    const m = montar({
      a: () => ({ tipo: "error", clase: "transitorio" }),
      b: () => ({ tipo: "error", clase: "transitorio" }),
      config: (c) => (c.reintentos = { max_por_modelo: 10, max_por_identificacion: 3, espera_base_ms: 0 }),
    });
    await m.ronda();
    expect(m.pa.llamadas.length + m.pb.llamadas.length).toBe(2 + 3);
  });

  it("tiempo agotado: se cancela, se reintenta y no se considera gratuito", async () => {
    const m = montar({ a: (_r, i) => (i === 1 ? { tipo: "colgado" } : ok()), b: () => ok(), config: (c) => (c.tiempos.consulta_ms = 20) });
    await m.ronda();
    const r = m.sesion.resultado!;
    const agotada = r.consultas.find((c) => c.resultado === "tiempo_agotado")!;
    expect(agotada.costo_estimado_usd).toBeGreaterThan(0);
    expect(m.sesion.cuenta.comprometido_usd).toBeGreaterThanOrEqual(agotada.costo_estimado_usd);
    expect(r.estado).toBe("candidata_consistente");
  });

  it("agotamiento del presupuesto: no ejecuta la consulta y conserva el resultado parcial", async () => {
    const m = montar({ a: () => ok(), b: () => ok() });
    await m.ronda();
    const antes = m.sesion.resultado!;
    expect(antes.estado).toBe("candidata_consistente");
    m.sesion.cuenta.comprometido_usd = m.sesion.cuenta.max_usd; // presupuesto consumido
    await m.ronda();
    const r = m.sesion.resultado!;
    expect(m.pa.llamadas).toHaveLength(1);
    expect(r.motivos_parciales).toContain("presupuesto_agotado");
    expect(r.consultas.filter((c) => c.resultado === "omitida_por_presupuesto")).toHaveLength(2);
    expect(r.estado).toBe("candidata_consistente");
    expect(r.ronda).toBe(1);
  });

  it("el presupuesto se agota a mitad de ronda: el reintento no se ejecuta", async () => {
    // B no informa usage: conserva su estimado completo y no libera saldo para el reintento de A.
    const m = montar({ a: () => ({ tipo: "error", clase: "transitorio" }), b: () => ({ tipo: "ok", observacion: placa(), uso: null }) });
    // margen justo para la primera pareja de consultas
    const est = (await import("../src/config")).estimarIdentificacion;
    const f = new Date();
    m.sesion.cuenta = new (await import("../src/presupuesto/budgetGuard")).CuentaIdentificacion(est(m.config, A, f) + est(m.config, B, f), 100);
    await m.ronda();
    const r = m.sesion.resultado!;
    expect(m.pa.llamadas).toHaveLength(1);
    expect(r.consultas.some((c) => c.resultado === "omitida_por_presupuesto")).toBe(true);
    expect(r.estado).toBe("provisional");
  });

  it("Decision también pasa por el control presupuestario", async () => {
    const m = montar({ a: () => ok(), b: () => ok(placa({ modelo_comercial: "Placa Demo X2" })) });
    const est = (await import("../src/config")).estimarIdentificacion;
    const f = new Date();
    m.sesion.cuenta = new (await import("../src/presupuesto/budgetGuard")).CuentaIdentificacion(est(m.config, A, f) + est(m.config, B, f), 2);
    await m.ronda();
    expect(m.dec.llamadas).toHaveLength(0);
    expect(m.sesion.resultado!.estado).toBe("ambigua");
    expect(m.sesion.resultado!.consultas).toContainEqual(expect.objectContaining({ tipo: "decision", resultado: "omitida_por_presupuesto" }));
  });

  it("coincidencia incorrecta entre modelos: nunca se presenta como confirmada", async () => {
    const m = montar({ a: () => ok(placa({ modelo_comercial: "Placa Equivocada" })), b: () => ok(placa({ modelo_comercial: "Placa Equivocada" })) });
    await m.ronda();
    const r = m.sesion.resultado!;
    expect(r.estado).toBe("candidata_consistente");
    expect(["confirmada", "verificada"]).not.toContain(r.estado);
    expect(r.candidatos.every((c) => c.origen === "afirmada_por_modelo")).toBe(true);
  });

  it("foto adicional: análisis independiente (mismo prompt, sin identidades previas) e integración posterior", async () => {
    const m = montar({ a: (ronda) => ok(placa({ modelo_comercial: ronda === 1 ? "Placa Demo X1" : "Placa Demo X2" })), b: (ronda) => ok(placa({ modelo_comercial: ronda === 1 ? "Placa Demo X1" : "Placa Demo X2" })) });
    await m.ronda();
    expect(m.sesion.resultado!.estado).toBe("candidata_consistente");
    await m.ronda();
    const r = m.sesion.resultado!;
    // cada consulta recibe solo su imagen
    expect(m.pa.llamadas.map((l) => l.imagen.id)).toEqual(["img1", "img2"]);
    expect(Object.keys(m.pa.llamadas[1]!).sort()).toEqual(["idioma", "imagen", "ronda", "signal"]);
    expect(m.orq.prompt(m.sesion)).not.toMatch(/Placa Demo/);
    // integración: contradicción entre imágenes = posible cambio de placa; no se arbitra entre fotos distintas
    expect(r.contradicciones.find((c) => c.atributo === "modelo_comercial")?.tipo).toBe("entre_imagenes");
    expect(r.posible_cambio_de_placa).toBe(true);
    expect(r.estado).toBe("ambigua");
    expect(r.arbitraje).toBeNull();
    expect(r.evidencia_solicitada).toBeNull();
    expect(m.dec.llamadas).toHaveLength(0);
    expect(r.observaciones).toHaveLength(4);
  });

  it("separar la última foto: sesión nueva con sus respuestas, sin consultas nuevas ni arbitraje", async () => {
    const m = montar({ a: (ronda) => ok(placa({ modelo_comercial: ronda === 1 ? "Placa Demo X1" : "Placa Demo X2" })), b: (ronda) => ok(placa({ modelo_comercial: ronda === 1 ? "Placa Demo X1" : "Placa Demo X2" })) });
    await m.ronda();
    await m.ronda();
    const llamadasAntes = m.pa.llamadas.length + m.pb.llamadas.length;
    const nueva = m.orq.separarUltimaImagen(m.sesion, "s2", 1000)!;
    expect(nueva).not.toBeNull();
    expect(m.pa.llamadas.length + m.pb.llamadas.length).toBe(llamadasAntes);
    expect(m.dec.llamadas).toHaveLength(0);
    expect(nueva.resultado!.observaciones.map((o) => o.observacion.modelo_comercial)).toEqual(["Placa Demo X2", "Placa Demo X2"]);
    expect(nueva.resultado!.estado).toBe("candidata_consistente");
    expect(nueva.resultado!.posible_cambio_de_placa).toBe(false);
    expect(nueva.resultado!.consultas).toHaveLength(2);
    const vieja = m.sesion.resultado!;
    expect(vieja.observaciones.map((o) => o.observacion.modelo_comercial)).toEqual(["Placa Demo X1", "Placa Demo X1"]);
    expect(vieja.estado).toBe("candidata_consistente");
    expect(vieja.posible_cambio_de_placa).toBe(false);
    expect(m.sesion.imagenes).toHaveLength(1);
    // con una sola foto no hay nada que separar
    expect(m.orq.separarUltimaImagen(m.sesion, "s3", 1000)).toBeNull();
  });

  it("al alcanzar el máximo de fotos no se solicitan más", async () => {
    const m = montar({ a: () => ok(obs({ fabricante: "Ejemplo Labs" })), b: () => ok(obs({ fabricante: "Ejemplo Labs" })), config: (c) => (c.rondas_maximas = 2) });
    await m.ronda();
    expect(m.sesion.resultado!.evidencia_solicitada).not.toBeNull();
    await m.ronda();
    expect(m.sesion.resultado!.rondas_agotadas).toBe(true);
    expect(m.sesion.resultado!.evidencia_solicitada).toBeNull();
  });

  it("los textos se solicitan en el idioma de la sesión", async () => {
    const m = montar({ a: () => ok(), b: () => ok() });
    m.sesion.idioma = "en";
    await m.ronda();
    expect(m.pa.llamadas[0]!.idioma).toBe("en");
  });
});
