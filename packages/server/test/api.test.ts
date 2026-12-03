import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { IdentificationResultSchema } from "@btc/shared";
import { crearApp } from "../src/app";
import type { Config } from "../src/config";
import { BudgetGuard } from "../src/presupuesto/budgetGuard";
import { Orquestador } from "../src/orquestador";
import { crearProveedoresSimulados, NOMBRES_ESCENARIOS } from "../src/proveedores/escenarios";
import { MockDecision, MockProvider } from "../src/proveedores/mock";
import { configPrueba, pngDePrueba, placa } from "./helpers";

let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function montar(opts: { config?: (c: Config) => void; ahora?: () => number; lento?: boolean } = {}) {
  const config = configPrueba(opts.config);
  const sim = crearProveedoresSimulados(config.modelos);
  let proveedores: readonly MockProvider[] = sim.proveedores;
  if (opts.lento) {
    // proveedores que tardan, para probar concurrencia sobre la misma sesión
    proveedores = [
      new MockProvider(config.modelos.primario_a, () => ({ tipo: "ok", observacion: placa() })),
      new MockProvider(config.modelos.primario_b, () => ({ tipo: "ok", observacion: placa() })),
    ];
    for (const p of proveedores) {
      const original = p.identificar.bind(p);
      p.identificar = async (s) => {
        await new Promise((r) => setTimeout(r, 50));
        return original(s);
      };
    }
  }
  const orquestador = new Orquestador({ config, proveedores, decision: sim.decision as MockDecision, presupuesto: new BudgetGuard(null) });
  app = await crearApp({ config, orquestador, modo: "simulado", escenarios: NOMBRES_ESCENARIOS, ...(opts.ahora ? { ahora: opts.ahora } : {}) });
  return { app, proveedores };
}

const enviar = (a: FastifyInstance, url: string, cuerpo: Uint8Array, headers: Record<string, string> = {}) =>
  a.inject({ method: "POST", url, payload: Buffer.from(cuerpo), headers: { "content-type": "image/png", ...headers } });

describe("API (tarea 8)", () => {
  it("flujo completo de una ronda con resultado válido según el contrato", async () => {
    const { app } = await montar();
    const r = await enviar(app, "/api/identifications", pngDePrueba());
    expect(r.statusCode).toBe(201);
    const cuerpo = IdentificationResultSchema.parse(r.json());
    expect(cuerpo.estado).toBe("candidata_consistente");
    expect(cuerpo.ronda).toBe(1);
    const g = await app.inject({ method: "GET", url: `/api/identifications/${cuerpo.id}` });
    expect(g.json().id).toBe(cuerpo.id);
  });

  it("foto adicional sobre la misma sesión", async () => {
    const { app } = await montar();
    const r1 = (await enviar(app, "/api/identifications", pngDePrueba(800, 600, 1), { "x-escenario": "discrepancia" })).json();
    expect(r1.estado).toBe("provisional");
    const r2 = await enviar(app, `/api/identifications/${r1.id}/images`, pngDePrueba(800, 600, 2));
    expect(r2.statusCode).toBe(200);
    expect(r2.json().ronda).toBe(2);
    expect(r2.json().observaciones).toHaveLength(4);
  });

  it("cada identificación nueva es una sesión independiente, sin observaciones previas", async () => {
    const { app } = await montar();
    const r1 = (await enviar(app, "/api/identifications", pngDePrueba(800, 600, 1), { "x-escenario": "otra_placa" })).json();
    const r2 = (await enviar(app, "/api/identifications", pngDePrueba(800, 600, 2), { "x-escenario": "otra_placa" })).json();
    expect(r2.id).not.toBe(r1.id);
    expect(r2.ronda).toBe(1);
    expect(r2.observaciones).toHaveLength(2);
    expect(r2.posible_cambio_de_placa).toBe(false);
    expect(r2.contradicciones).toHaveLength(0);
  });

  it("posible cambio de placa y separación: sesión nueva con la última foto, sin consultas nuevas", async () => {
    const { app, proveedores } = await montar();
    const r1 = (await enviar(app, "/api/identifications", pngDePrueba(800, 600, 1), { "x-escenario": "otra_placa" })).json();
    const r2 = (await enviar(app, `/api/identifications/${r1.id}/images`, pngDePrueba(800, 600, 2))).json();
    expect(r2.posible_cambio_de_placa).toBe(true);
    expect(r2.estado).toBe("ambigua");
    expect(r2.arbitraje).toBeNull();
    expect(r2.consultas.some((c: { tipo: string }) => c.tipo === "decision")).toBe(false);
    const llamadas = proveedores[0]!.llamadas.length;

    const s = await app.inject({ method: "POST", url: `/api/identifications/${r1.id}/separar` });
    expect(s.statusCode).toBe(201);
    const { nueva, anterior } = s.json();
    IdentificationResultSchema.parse(nueva);
    IdentificationResultSchema.parse(anterior);
    expect(nueva.id).not.toBe(r1.id);
    expect(nueva.identidad.modelo_comercial).toBe("Placa Demo Z9");
    expect(anterior.identidad.modelo_comercial).toBe("Placa Demo X1");
    expect(anterior.posible_cambio_de_placa).toBe(false);
    expect(proveedores[0]!.llamadas.length).toBe(llamadas);
    // ambas identificaciones quedan disponibles y la foto separada admite fotos de su propia placa
    expect((await app.inject({ method: "GET", url: `/api/identifications/${nueva.id}` })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/identifications/${r1.id}` })).json().ronda).toBe(1);
  });

  it("separar solo aplica ante un posible cambio de placa", async () => {
    const { app } = await montar();
    const r1 = (await enviar(app, "/api/identifications", pngDePrueba(800, 600, 1))).json();
    const s = await app.inject({ method: "POST", url: `/api/identifications/${r1.id}/separar` });
    expect(s.statusCode).toBe(409);
    expect(s.json().error.codigo).toBe("separacion_no_aplicable");
    expect((await app.inject({ method: "POST", url: "/api/identifications/no-existe/separar" })).statusCode).toBe(404);
  });

  it("revalida la imagen en el servidor: formato, resolución y decodificación", async () => {
    const { app } = await montar();
    expect((await enviar(app, "/api/identifications", new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]))).json()).toEqual({ error: { codigo: "formato_no_admitido" } });
    expect((await enviar(app, "/api/identifications", pngDePrueba(32, 32))).json()).toEqual({ error: { codigo: "resolucion_insuficiente" } });
    const roto = pngDePrueba().slice(0, 12);
    expect((await enviar(app, "/api/identifications", roto)).json()).toEqual({ error: { codigo: "no_decodificable" } });
    expect((await app.inject({ method: "POST", url: "/api/identifications", payload: "hola", headers: { "content-type": "text/plain" } })).statusCode).toBe(415);
  });

  it("resolución por debajo de la recomendada: se acepta, se advierte y se envían los bytes originales", async () => {
    const { app, proveedores } = await montar({
      config: (c) => (c.imagen = { ...c.imagen, minLadoMenor: 256, minLadoMayor: 480, recomendadoLadoMenor: 480, recomendadoLadoMayor: 640 }),
      lento: true,
    });
    const chica = pngDePrueba(261, 575);
    const r = await enviar(app, "/api/identifications", chica);
    expect(r.statusCode).toBe(201);
    expect(r.json().advertencias_validacion).toEqual([expect.objectContaining({ codigo: "resolucion_bajo_recomendada", ancho: 261, alto: 575 })]);
    expect(Buffer.from(proveedores[0]!.llamadas[0]!.imagen.bytes).equals(Buffer.from(chica))).toBe(true);
    const grande = await enviar(app, "/api/identifications", pngDePrueba(800, 600));
    expect(grande.json().advertencias_validacion).toEqual([]);
    expect((await enviar(app, "/api/identifications", pngDePrueba(255, 600))).json()).toEqual({ error: { codigo: "resolucion_insuficiente" } });
  });

  it("rechaza cuerpos por encima del límite antes de procesarlos", async () => {
    const { app } = await montar({ config: (c) => (c.imagen.maxBytes = 1000) });
    const grande = new Uint8Array(2000);
    grande.set(pngDePrueba());
    const r = await enviar(app, "/api/identifications", grande);
    expect(r.statusCode).toBe(413);
    expect(r.json()).toEqual({ error: { codigo: "imagen_demasiado_grande" } });
  });

  it("rechaza una imagen duplicada dentro de la sesión sin consultar modelos", async () => {
    const { app } = await montar();
    const img = pngDePrueba(800, 600, 7);
    const r1 = (await enviar(app, "/api/identifications", img)).json();
    const r2 = await enviar(app, `/api/identifications/${r1.id}/images`, img);
    expect(r2.statusCode).toBe(409);
    expect(r2.json().error.codigo).toBe("imagen_duplicada");
  });

  it("misma Idempotency-Key: una sola ejecución, aunque las solicitudes lleguen a la vez", async () => {
    const { app, proveedores } = await montar({ lento: true });
    const h = { "idempotency-key": "clave-1" };
    const [a, b] = await Promise.all([enviar(app, "/api/identifications", pngDePrueba(), h), enviar(app, "/api/identifications", pngDePrueba(), h)]);
    expect(a.json().id).toBe(b.json().id);
    expect(proveedores[0]!.llamadas).toHaveLength(1);
    expect(app.sesiones.tamano).toBe(1);
  });

  it("409 si ya hay una ronda en curso en la sesión", async () => {
    const { app } = await montar({ lento: true });
    const r1 = (await enviar(app, "/api/identifications", pngDePrueba(800, 600, 1))).json();
    const [x, y] = await Promise.all([
      enviar(app, `/api/identifications/${r1.id}/images`, pngDePrueba(800, 600, 2)),
      enviar(app, `/api/identifications/${r1.id}/images`, pngDePrueba(800, 600, 3)),
    ]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 409]);
    expect([x, y].find((r) => r.statusCode === 409)!.json().error.codigo).toBe("ronda_en_curso");
  });

  it("409 al agotar las rondas configuradas", async () => {
    const { app } = await montar({ config: (c) => (c.rondas_maximas = 1) });
    const r1 = (await enviar(app, "/api/identifications", pngDePrueba(800, 600, 1))).json();
    expect(r1.rondas_agotadas).toBe(true);
    const r2 = await enviar(app, `/api/identifications/${r1.id}/images`, pngDePrueba(800, 600, 2));
    expect(r2.json().error.codigo).toBe("rondas_agotadas");
  });

  it("429 al superar el máximo de sesiones simultáneas y de memoria", async () => {
    const { app } = await montar({ config: (c) => (c.sesiones.max_simultaneas = 1) });
    expect((await enviar(app, "/api/identifications", pngDePrueba(800, 600, 1))).statusCode).toBe(201);
    const r = await enviar(app, "/api/identifications", pngDePrueba(800, 600, 2));
    expect(r.statusCode).toBe(429);
    expect(r.json().error.codigo).toBe("demasiadas_sesiones");

    await app.close();
    const m2 = await montar({ config: (c) => (c.sesiones.max_bytes_totales = pngDePrueba().length + 5) });
    const s = (await enviar(m2.app, "/api/identifications", pngDePrueba(800, 600, 1))).json();
    const r2 = await enviar(m2.app, `/api/identifications/${s.id}/images`, pngDePrueba(800, 600, 2));
    expect(r2.statusCode).toBe(429);
    expect(r2.json().error.codigo).toBe("memoria_agotada");
  });

  it("las sesiones vencen y sus imágenes se eliminan de memoria", async () => {
    let t = 1_000_000;
    const { app } = await montar({ ahora: () => t, config: (c) => (c.sesiones.vencimiento_ms = 1000) });
    const s = (await enviar(app, "/api/identifications", pngDePrueba())).json();
    expect(app.sesiones.bytesTotales()).toBeGreaterThan(0);
    t += 5000;
    expect((await app.inject({ method: "GET", url: `/api/identifications/${s.id}` })).statusCode).toBe(404);
    expect(app.sesiones.tamano).toBe(0);
    expect(app.sesiones.bytesTotales()).toBe(0);
  });

  it("escenario sin placa, presencia dudosa y fallo total", async () => {
    const { app } = await montar();
    expect((await enviar(app, "/api/identifications", pngDePrueba(800, 600, 1), { "x-escenario": "sin_placa" })).json().estado).toBe("sin_placa");
    expect((await enviar(app, "/api/identifications", pngDePrueba(800, 600, 2), { "x-escenario": "presencia_dudosa" })).json().estado).toBe("presencia_indeterminada");
    const f = await enviar(app, "/api/identifications", pngDePrueba(800, 600, 3), { "x-escenario": "fallan_ambos" });
    expect(f.statusCode).toBe(502);
    expect(f.json().error.codigo).toBe("identificacion_fallida");
    // se puede reintentar la misma imagen en la misma sesión
    const reintento = await enviar(app, `/api/identifications/${f.json().id}/images`, pngDePrueba(800, 600, 3));
    expect(reintento.statusCode).toBe(502);
  });

  it("ninguna respuesta contiene claves ni credenciales", async () => {
    process.env.GEMINI_API_KEY = "CLAVE-SECRETA-DE-PRUEBA";
    try {
      const { app } = await montar();
      const r = await enviar(app, "/api/identifications", pngDePrueba());
      const cfgR = await app.inject({ method: "GET", url: "/api/config" });
      expect(r.body).not.toContain("CLAVE-SECRETA-DE-PRUEBA");
      expect(cfgR.body).not.toContain("CLAVE-SECRETA-DE-PRUEBA");
      expect(cfgR.json()).toMatchObject({ modo: "simulado" });
    } finally {
      delete process.env.GEMINI_API_KEY;
    }
  });

  it("el idioma de la solicitud se aplica a la consulta", async () => {
    const { app } = await montar();
    const r = (await enviar(app, "/api/identifications", pngDePrueba(), { "x-idioma": "en" })).json();
    expect(r.idioma).toBe("en");
    expect(r.evidencias[0].rasgo).toMatch(/Silkscreen/);
    expect(r.identidad.modelo_comercial).toBe("Placa Demo X1");
  });
});
