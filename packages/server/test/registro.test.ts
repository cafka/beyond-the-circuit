import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { crearRegistro } from "../src/arranque";
import { BudgetGuard } from "../src/presupuesto/budgetGuard";
import { Orquestador } from "../src/orquestador";
import { clasificarError, GeminiProvider, statusDe, type ClienteGemini } from "../src/proveedores/gemini";
import { RegistroConsultaSchema } from "@btc/shared";
import { MockDecision, MockProvider, SALIDA_MAX_SIMULADA, type Fixture } from "../src/proveedores/mock";
import { ARCHIVO_ACTUAL, ARCHIVO_DIAGNOSTICO, Registro, type Evento, type Nivel } from "../src/registro/registro";
import { sanear } from "../src/registro/sanear";
import { crearSesion, type ImagenSesion } from "../src/sesion";
import { A, B, D, configPrueba, placa } from "./helpers";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "btc-logs-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const leer = (d = dir): Evento[] =>
  readFileSync(join(d, ARCHIVO_ACTUAL), "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as Evento);

function registro(o: Partial<{ nivel: Nivel; diagnostico: boolean; max_bytes_archivo: number; max_archivos: number; max_bytes_total: number; secretos: string[] }> = {}) {
  return new Registro({ dir, nivel: "DEBUG", max_bytes_archivo: 1_000_000, max_archivos: 5, max_bytes_total: 10_000_000, diagnostico: false, ...o });
}

describe("registro JSONL: formato, niveles y persistencia", () => {
  it("cada línea es JSON con fecha, nivel, evento e identificador de sesión", () => {
    const r = registro();
    r.info("prueba", { a: 1 }, "s1");
    const [e] = leer();
    expect(e).toMatchObject({ nivel: "INFO", evento: "prueba", sesion_id: "s1", datos: { a: 1 } });
    expect(new Date(e!.ts).toISOString()).toBe(e!.ts);
  });

  it("respeta el nivel configurado", () => {
    const r = registro({ nivel: "WARN" });
    r.debug("d");
    r.info("i");
    r.warn("w");
    r.error("e");
    expect(leer().map((e) => e.nivel)).toEqual(["WARN", "ERROR"]);
  });

  it("los eventos persisten entre instancias (reinicio del servidor)", () => {
    registro().info("antes", {}, "s1");
    registro().info("despues", {}, "s1");
    expect(leer().map((e) => e.evento)).toEqual(["antes", "despues"]);
  });

  it("rota por tamaño y respeta el máximo de archivos", () => {
    const r = registro({ max_bytes_archivo: 400, max_archivos: 3 });
    for (let i = 0; i < 40; i++) r.info("relleno", { i, texto: "x".repeat(100) }, "s1");
    const archivos = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    expect(archivos).toContain(ARCHIVO_ACTUAL);
    expect(archivos.length).toBeLessThanOrEqual(3);
  });

  it("respeta el límite de bytes totales de los archivos rotados", () => {
    const r = registro({ max_bytes_archivo: 300, max_archivos: 100, max_bytes_total: 900 });
    for (let i = 0; i < 60; i++) r.info("relleno", { i, texto: "y".repeat(100) });
    const rotados = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f !== ARCHIVO_ACTUAL);
    const total = rotados.reduce((s, f) => s + readFileSync(join(dir, f)).length, 0);
    expect(total).toBeLessThanOrEqual(900);
  });

  it("un directorio no escribible no hace fallar a quien registra", () => {
    const r = new Registro({ dir: join(dir, "archivo-no-directorio", "\0invalido"), nivel: "DEBUG", max_bytes_archivo: 100, max_archivos: 1, max_bytes_total: 100, diagnostico: false });
    expect(() => r.info("x")).not.toThrow();
  });
});

describe("saneamiento: sin credenciales ni imágenes", () => {
  // Clave FALSA con formato de clave de Google, armada en tiempo de ejecución para que el texto
  // literal no aparezca en el código fuente (el control de publicación lo rechazaría).
  const CLAVE_FALSA = ["AIza", "SyA-1234567890abcdefghijklmnopqrstuv"].join("");

  it("redacta claves, cabeceras de autenticación y patrones de clave de Google", () => {
    const r = registro({ secretos: ["SECRETO-DEL-ENTORNO-123"] });
    r.info("x", {
      apiKey: CLAVE_FALSA,
      headers: { authorization: "Bearer abc.def", "x-goog-api-key": "algo" },
      mensaje: `falló con key=${CLAVE_FALSA} y SECRETO-DEL-ENTORNO-123`,
      tokens_entrada: 120,
    });
    const linea = readFileSync(join(dir, ARCHIVO_ACTUAL), "utf8");
    expect(linea).not.toMatch(/AIza|abc\.def|SECRETO-DEL-ENTORNO-123|"algo"/);
    expect(linea).toContain('"tokens_entrada":120');
  });

  it("conserva conteos de tokens y redacta credenciales token anidadas sin distinguir mayúsculas", () => {
    const saneado = sanear({
      tokens_entrada: 120,
      tokens_salida: 45,
      tokens_razonamiento: 12,
      input_tokens: 120,
      output_token_count: 45,
      metricas: {
        ToKeN: "secreto-anidado",
        access_token: "secreto-de-acceso",
        API_KEY: "secreto-de-api",
      },
    }, { maxCadena: 1_000 });

    expect(saneado).toMatchObject({
      tokens_entrada: 120,
      tokens_salida: 45,
      tokens_razonamiento: 12,
      input_tokens: 120,
      output_token_count: 45,
      metricas: {
        ToKeN: "[redactado]",
        access_token: "[redactado]",
        API_KEY: "[redactado]",
      },
    });
  });

  it("omite bytes de imagen y cadenas Base64 largas", () => {
    const b64 = Buffer.alloc(3000, 7).toString("base64");
    const s = sanear({ imagen: new Uint8Array(5000), data: b64, url: `data:image/png;base64,${b64}` }, { maxCadena: 100_000 }) as Record<string, string>;
    expect(s.imagen).toBe("[binario omitido: 5000 bytes]");
    expect(s.data).toMatch(/^\[base64 omitido/);
    expect(s.url).toMatch(/\[data URL omitida/);
  });
});

describe("modo diagnóstico", () => {
  it("prompts y respuestas completas solo se registran con diagnóstico activo", () => {
    registro({ diagnostico: false }).diag("inferencia_prompt", { prompt: "P" }, "s1");
    expect(existsSync(join(dir, ARCHIVO_ACTUAL))).toBe(false);
    registro({ diagnostico: true }).diag("inferencia_prompt", { prompt: "P" }, "s1");
    expect(leer()[0]).toMatchObject({ evento: "inferencia_prompt", nivel: "DEBUG" });
  });

  it("el diagnóstico solo se habilita si el servidor escucha en una dirección local", () => {
    const cfg = configPrueba((c) => (c.registro = { ...c.registro, dir: "logs-x" }));
    expect(crearRegistro(cfg, dir, "127.0.0.1", { BTC_DIAGNOSTICO: "1" }).diagnostico).toBe(true);
    expect(crearRegistro(cfg, dir, "0.0.0.0", { BTC_DIAGNOSTICO: "1" }).diagnostico).toBe(false);
    expect(crearRegistro(cfg, dir, "127.0.0.1", {}).diagnostico).toBe(false);
    expect(crearRegistro(cfg, dir, "127.0.0.1", { BTC_LOG_NIVEL: "warn" }).o.nivel).toBe("WARN");
  });
});

describe("errores exactos del SDK", () => {
  it("conserva código HTTP y mensaje exacto", () => {
    const e = clasificarError(Object.assign(new Error('{"error":{"code":400,"message":"Invalid value at \'generation_config\'","status":"INVALID_ARGUMENT"}}'), { status: 400 }));
    expect(e.http_status).toBe(400);
    expect(e.detalle).toContain("INVALID_ARGUMENT");
    expect(e.clase).toBe("rechazo_previo");
  });

  it("obtiene el código del texto cuando no viene como propiedad", () => {
    expect(statusDe(new Error("got status: 403 Forbidden. {...}"))).toBe(403);
    expect(statusDe(new Error('{"error":{"code":429}}'))).toBe(429);
    expect(statusDe(new Error("sin código"))).toBeNull();
  });
});

describe("registro de una identificación completa (orquestador)", () => {
  function montar(a: () => Fixture, b: () => Fixture, diagnostico = false) {
    const config = configPrueba();
    const reg = registro({ diagnostico });
    const orq = new Orquestador({
      config,
      proveedores: [new MockProvider(A, a), new MockProvider(B, b)],
      decision: new MockDecision(D, () => ({ tipo: "elegir", clave: "c1" })),
      presupuesto: new BudgetGuard(null),
      registro: reg,
    });
    const sesion = crearSesion({ id: "sesion-1", idioma: "es", ahora_ms: 0, max_usd: 1, max_inferencias: 20 });
    sesion.ronda = 1;
    const bytes = new Uint8Array([1, 2, 3]);
    const img: ImagenSesion = { id: "img1", bytes, mime: "image/png", hash: createHash("sha256").update(bytes).digest("hex"), ronda: 1 };
    sesion.imagenes.push(img);
    return { orq, sesion, img, reg };
  }

  it("registra todas las etapas, correlacionadas por sesion_id, cuando ambos proveedores fallan", async () => {
    const { orq, sesion, img, reg } = montar(() => ({ tipo: "error", clase: "rechazo_previo" }), () => ({ tipo: "error", clase: "rechazo_previo" }));
    expect(await orq.ejecutarRonda(sesion, img)).toEqual({ tipo: "fallo_total" });
    const eventos = leer();
    expect(eventos.every((e) => e.sesion_id === "sesion-1")).toBe(true);
    const nombres = eventos.map((e) => e.evento);
    for (const n of ["ronda_inicio", "presupuesto_reservado", "inferencia_inicio", "inferencia_error", "inferencia_fin", "ronda_fallida", "estado_final"]) {
      expect(nombres).toContain(n);
    }
    expect(eventos.filter((e) => e.evento === "inferencia_error")).toHaveLength(2);
    reg.escribirDiagnostico("sesion-1");
    const md = readFileSync(join(dir, ARCHIVO_DIAGNOSTICO), "utf8");
    expect(md).toContain("sesion-1");
    expect(md).toContain("Errores exactos");
    expect(md).toContain("ningún modelo devolvió una respuesta válida");
  });

  it("registra errores del contrato con campo y causa, y la observación válida del otro modelo", async () => {
    const { orq, sesion, img } = montar(
      () => ({ tipo: "crudo", contenido: { ...placa(), presencia_de_placa: "sí" } }),
      () => ({ tipo: "ok", observacion: placa() }),
    );
    await orq.ejecutarRonda(sesion, img);
    const eventos = leer();
    const invalido = eventos.find((e) => e.evento === "contrato_invalido")!;
    expect(invalido.datos.errores).toEqual(expect.arrayContaining([expect.objectContaining({ campo: "presencia_de_placa" })]));
    expect(eventos.some((e) => e.evento === "reintento")).toBe(true);
    expect(eventos.find((e) => e.evento === "observacion_modelo")!.datos).toMatchObject({ modelo: B, modelo_comercial: "Placa Demo X1" });
    expect(eventos.find((e) => e.evento === "comparador")!.datos).toMatchObject({ estado: "provisional" });
    const fin = eventos.filter((e) => e.evento === "inferencia_fin").at(-1)!.datos;
    expect(Object.keys(fin)).toEqual(expect.arrayContaining(["duracion_ms", "tokens_entrada", "tokens_salida", "tokens_razonamiento", "costo_estimado_usd", "costo_calculado_usd", "costo_informado_usd"]));
  });

  it("registra salida_max y una huella de parámetros igual en dos intentos idénticos, y la muestra en el diagnóstico", async () => {
    const { orq, sesion, img, reg } = montar(
      () => ({ tipo: "crudo", contenido: { ...placa(), presencia_de_placa: "sí" } }),
      () => ({ tipo: "ok", observacion: placa() }),
    );
    await orq.ejecutarRonda(sesion, img);
    const finesA = leer().filter((e) => e.evento === "inferencia_fin" && e.datos.modelo === A && e.datos.tipo === "identificacion");
    expect(finesA.length).toBeGreaterThanOrEqual(2);
    expect(finesA[0]!.datos.salida_max).toBe(SALIDA_MAX_SIMULADA);
    expect(finesA[0]!.datos.huella_parametros).toMatch(/^[0-9a-f]{16}$/);
    expect(finesA[1]!.datos.huella_parametros).toBe(finesA[0]!.datos.huella_parametros);
    const huellaB = leer().find((e) => e.evento === "inferencia_fin" && e.datos.modelo === B)!.datos.huella_parametros;
    expect(huellaB).not.toBe(finesA[0]!.datos.huella_parametros);
    const registros = sesion.consultas.filter((c) => c.tipo === "identificacion");
    expect(registros.every((c) => RegistroConsultaSchema.safeParse(c).success)).toBe(true);
    expect(registros.every((c) => c.salida_max === SALIDA_MAX_SIMULADA && typeof c.huella_parametros === "string")).toBe(true);
    reg.escribirDiagnostico("sesion-1");
    const md = readFileSync(join(dir, ARCHIVO_DIAGNOSTICO), "utf8");
    expect(md).toContain("| Razonamiento | salida_max | Huella |");
    expect(md).toContain(String(finesA[0]!.datos.huella_parametros));
  });

  it("registra la invocación y el resultado de Gemini Decision", async () => {
    const { orq, sesion, img } = montar(() => ({ tipo: "ok", observacion: placa() }), () => ({ tipo: "ok", observacion: placa({ modelo_comercial: "Placa Demo X2" }) }));
    await orq.ejecutarRonda(sesion, img);
    const nombres = leer().map((e) => e.evento);
    expect(nombres).toEqual(expect.arrayContaining(["decision_invocada", "decision_resultado", "estado_final"]));
    expect(leer().find((e) => e.evento === "estado_final")!.datos).toMatchObject({ estado: "provisional", motivo: expect.stringContaining("arbitraje eligió") });
  });

  it("sin diagnóstico no registra prompt ni respuesta original; con diagnóstico sí, sin bytes de imagen", async () => {
    const sin = montar(() => ({ tipo: "ok", observacion: placa() }), () => ({ tipo: "ok", observacion: placa() }));
    await sin.orq.ejecutarRonda(sin.sesion, sin.img);
    expect(leer().some((e) => e.evento === "inferencia_prompt" || e.evento === "respuesta_original")).toBe(false);
    rmSync(join(dir, ARCHIVO_ACTUAL));
    const con = montar(() => ({ tipo: "ok", observacion: placa() }), () => ({ tipo: "ok", observacion: placa() }), true);
    await con.orq.ejecutarRonda(con.sesion, con.img);
    const ev = leer();
    expect(ev.some((e) => e.evento === "inferencia_prompt")).toBe(true);
    expect(ev.some((e) => e.evento === "respuesta_original")).toBe(true);
  });
});

describe("GeminiProvider: descripción de la solicitud para el registro", () => {
  it("incluye modelo, versión de API y parámetros, sin bytes de imagen ni clave", () => {
    const cliente = { models: { generateContent: async () => ({}) }, decisions: { create: async () => ({}) } } as unknown as ClienteGemini;
    const p = new GeminiProvider("gemini-x", cliente, configPrueba());
    const d = p.describir({ imagen: { id: "i", bytes: new Uint8Array(1234), mime: "image/png" }, idioma: "es", signal: new AbortController().signal, ronda: 1 });
    expect(d.api_version).toBe("v1beta");
    expect(d.parametros).toMatchObject({ modelo: "gemini-x", responseMimeType: "application/json" });
    expect(JSON.stringify(d.parametros)).toContain("1234 bytes");
    expect(d.prompt).toMatch(/JSON object/);
  });

  it("informa el razonamiento y el límite de salida enviados", () => {
    const cliente = { models: { generateContent: async () => ({}) }, decisions: { create: async () => ({}) } } as unknown as ClienteGemini;
    const cfg = configPrueba();
    const d = new GeminiProvider("gemini-x", cliente, cfg).describir({ imagen: { id: "i", bytes: new Uint8Array(1), mime: "image/png" }, idioma: "es", signal: new AbortController().signal, ronda: 1 });
    expect(d.razonamiento_config).toEqual({ tipo: "presupuesto", tokens: cfg.tokens.razonamiento_max });
    expect(d.salida_max).toBe(cfg.tokens.salida_max);
  });
});
