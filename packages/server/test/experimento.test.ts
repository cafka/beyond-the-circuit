import { appendFileSync, existsSync, mkdirSync, statSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config";
import { AUTORIZACION_EXPERIMENTOS, DefinicionExperimentoSchema, ejecutarExperimento, evaluar, ExperimentoRechazado, type DefinicionExperimento } from "../src/experimento/ejecutar";
import { inicializarLedger, LedgerReal } from "../src/presupuesto/ledgerReal";
import { MockProvider, type Fixture } from "../src/proveedores/mock";
import type { ModelProvider, RespuestaProveedor, SolicitudIdentificacion } from "../src/proveedores/tipos";
import { A, B, configPrueba, placa, pngDePrueba } from "./helpers";

let raiz: string;
let dirLogs: string;
const abiertos: LedgerReal[] = [];

beforeEach(() => {
  raiz = mkdtempSync(join(tmpdir(), "btc-exp-"));
  dirLogs = join(raiz, "logs", "experimentos");
  mkdirSync(join(raiz, "fotos"), { recursive: true });
  writeFileSync(join(raiz, "fotos", "a.png"), pngDePrueba(800, 600, 1));
  writeFileSync(join(raiz, "fotos", "b.png"), pngDePrueba(800, 600, 2));
});
afterEach(() => {
  for (const l of abiertos.splice(0)) l.cerrar();
  rmSync(raiz, { recursive: true, force: true });
});

function config(real: { max_budget_usd?: number; max_calls?: number } = {}): Config {
  return configPrueba((c) => {
    c.real = { enabled: true, approval_id: "test", max_budget_usd: real.max_budget_usd ?? 10, max_calls: real.max_calls ?? 500, ledger_path: "ledger.jsonl" };
  });
}

function conDiario(cfg: Config) {
  inicializarLedger(join(raiz, cfg.real.ledger_path), cfg.real);
}

function definicion(c: Partial<DefinicionExperimento> = {}): DefinicionExperimento {
  return DefinicionExperimentoSchema.parse({
    id: "exp1",
    descripcion: "prueba",
    tope: { max_usd: 1, max_intentos: 50 },
    fotos: ["fotos/a.png", "fotos/b.png"],
    variantes: [
      { id: "control", modelo: A },
      { id: "nivel", modelo: B, razonamiento: { tipo: "nivel", nivel: "LOW" }, salida_max: 3072 },
    ],
    repeticiones: 2,
    modo: "completo",
    ...c,
  });
}

const ok = (): Fixture => ({ tipo: "ok", observacion: placa() });

function proveedores(resolver: (modelo: string) => Fixture = ok) {
  const creados = new Map<string, MockProvider>();
  return {
    creados,
    crear: (modelo: string) => {
      const p = new MockProvider(modelo, () => resolver(modelo));
      creados.set(modelo, p);
      return p;
    },
    llamadas: () => [...creados.values()].reduce((s, p) => s + p.llamadas.length, 0),
  };
}

const lineas = (id = "exp1") =>
  readFileSync(join(dirLogs, `${id}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

const ejecutar = (def: DefinicionExperimento, cfg: Config, p: ReturnType<typeof proveedores>, extra: Partial<Parameters<typeof ejecutarExperimento>[1]> = {}) =>
  ejecutarExperimento(def, { config: cfg, raiz, crearProveedor: p.crear, apiKey: "clave-de-prueba", ...extra });

describe("experimento: rechazos previos a cualquier llamada (tarea 6.1)", () => {
  it("sin diario, se niega y no llama al proveedor", async () => {
    const p = proveedores();
    await expect(ejecutar(definicion(), config(), p)).rejects.toThrow(ExperimentoRechazado);
    expect(p.llamadas()).toBe(0);
  });

  it("con el diario en uso (servidor corriendo), se niega indicando diario_en_uso y no llama", async () => {
    const cfg = config();
    conDiario(cfg);
    const servidor = new LedgerReal(join(raiz, cfg.real.ledger_path), cfg.real, undefined, { liberarAlSalir: false });
    abiertos.push(servidor);
    const p = proveedores();
    await expect(ejecutar(definicion(), cfg, p)).rejects.toThrow(/diario_en_uso/);
    expect(p.llamadas()).toBe(0);
  });

  it("sin clave en el entorno, se niega y libera el bloqueo del diario", async () => {
    const cfg = config();
    conDiario(cfg);
    const p = proveedores();
    await expect(ejecutar(definicion(), cfg, p, { apiKey: undefined })).rejects.toThrow(/GEMINI_API_KEY/);
    expect(p.llamadas()).toBe(0);
    const l = new LedgerReal(join(raiz, cfg.real.ledger_path), cfg.real, undefined, { liberarAlSalir: false });
    abiertos.push(l);
    expect(l.estadoActual.fiable).toBe(true);
  });

  it("rechaza una prompt_variante desconocida y un modelo sin tarifa", async () => {
    const cfg = config();
    conDiario(cfg);
    const p = proveedores();
    const v = (extra: object) => definicion({ variantes: [{ id: "x", modelo: A, ...extra }] });
    await expect(ejecutar(v({ prompt_variante: "inexistente" }), cfg, p)).rejects.toThrow(/prompt_variante/);
    await expect(ejecutar(definicion({ variantes: [{ id: "x", modelo: "sin-tarifa" }] }), cfg, p)).rejects.toThrow(/tarifa/i);
    expect(p.llamadas()).toBe(0);
  });
});

describe("experimento: ejecución y registro por intento", () => {
  it("modo completo: repeticiones sobre cada foto, una línea JSONL por intento, y libera el diario", async () => {
    const cfg = config();
    conDiario(cfg);
    const p = proveedores();
    const r = await ejecutar(definicion(), cfg, p);
    expect(r).toMatchObject({ intentos: 8, planificados: 8, parada: "completo" });
    const l = lineas();
    expect(l).toHaveLength(8);
    expect(l[0]).toMatchObject({ experimento: "exp1", variante: "control", foto: 0, repeticion: 1, modelo: A, resultado: "ok", prompt_variante: "base" });
    expect(l[0]!.huella_parametros).toEqual(expect.any(String));
    expect(l[0]!.observacion).toBeTruthy();
    expect(l[0]!.crudo).toBeUndefined();
    expect(l.find((x) => x.variante === "nivel")).toMatchObject({ razonamiento: { tipo: "nivel", nivel: "LOW" }, salida_max: 3072 });
    expect(l.map((x) => x.huella_parametros)).toContain(l.find((x) => x.variante === "nivel")!.huella_parametros);
    const texto = JSON.stringify(l);
    expect(texto).not.toContain("clave-de-prueba");
    expect(texto).not.toContain("fotos/");
    const reabierto = new LedgerReal(join(raiz, cfg.real.ledger_path), cfg.real, undefined, { liberarAlSalir: false });
    abiertos.push(reabierto);
    expect(reabierto.estadoActual).toMatchObject({ fiable: true, intentadas: 8 });
  });

  it("modo sondeo: un intento por variante sobre la primera foto", async () => {
    const cfg = config();
    conDiario(cfg);
    const p = proveedores();
    const r = await ejecutar(definicion({ modo: "sondeo" }), cfg, p);
    expect(r.intentos).toBe(2);
    expect(lineas().map((x) => [x.variante, x.foto])).toEqual([["control", 0], ["nivel", 0]]);
  });

  it("registra truncamiento, esquema inválido y error sin reintentar, y la respuesta cruda solo en diagnóstico", async () => {
    const cfg = config();
    conDiario(cfg);
    const respuestas: Fixture[] = [
      { tipo: "crudo", contenido: '{"schema_version":', metadatos: { finishReason: "MAX_TOKENS" } },
      { tipo: "crudo", contenido: '{"x":1}', metadatos: { finishReason: "STOP" } },
      { tipo: "error", clase: "transitorio" },
    ];
    let i = 0;
    const p = proveedores(() => respuestas[i++]!);
    const def = definicion({ variantes: [{ id: "v", modelo: A }], fotos: ["fotos/a.png"], repeticiones: 3 });
    const r = await ejecutar(def, cfg, p, { diagnostico: true });
    expect(r.intentos).toBe(3);
    expect(p.llamadas()).toBe(3);
    const l = lineas();
    expect(l.map((x) => x.resultado)).toEqual(["respuesta_truncada", "esquema_invalido", "error"]);
    expect(l[0]).toMatchObject({ finish_reason: "MAX_TOKENS", crudo: '{"schema_version":' });
    expect(l[2]).toMatchObject({ error: { clase: "transitorio" } });
  });
});

describe("experimento: topes", () => {
  it("se detiene al alcanzar el tope de intentos de la definición y escribe el resumen", async () => {
    const cfg = config();
    conDiario(cfg);
    const p = proveedores();
    const r = await ejecutar(definicion({ tope: { max_usd: 1, max_intentos: 3 } }), cfg, p);
    expect(r).toMatchObject({ intentos: 3, parada: "tope_definicion", limite: "intentos" });
    expect(lineas()).toHaveLength(3);
    expect(p.llamadas()).toBe(3);
  });

  it("se detiene al alcanzar el tope de USD sin superarlo", async () => {
    const cfg = config();
    conDiario(cfg);
    const p = proveedores();
    const r = await ejecutar(definicion({ tope: { max_usd: 0.02, max_intentos: 50 } }), cfg, p);
    expect(r).toMatchObject({ parada: "tope_definicion", limite: "usd" });
    expect(r.intentos).toBeGreaterThan(0);
    expect(r.intentos).toBeLessThan(8);
    expect(r.costo_cargado_usd).toBeLessThanOrEqual(0.02);
  });

  it("la autorización no impone sublímite de intentos: los registros previos no detienen la ejecución", async () => {
    const cfg = config();
    conDiario(cfg);
    mkdirSync(dirLogs, { recursive: true });
    const previas = Array.from({ length: 200 }, () => JSON.stringify({ costo_cargado_usd: 0 })).join("\n") + "\n";
    writeFileSync(join(dirLogs, "anterior.jsonl"), previas);
    const p = proveedores();
    const r = await ejecutar(definicion({ tope: { max_usd: 1, max_intentos: 1 } }), cfg, p);
    expect(AUTORIZACION_EXPERIMENTOS.max_intentos).toBeNull();
    expect(r).toMatchObject({ intentos: 1, parada: "tope_definicion", limite: "intentos", previo: { intentos: 200 } });
    expect(p.llamadas()).toBe(1);
  });

  it("cuenta el gasto de ejecuciones anteriores contra la autorización total (USD) y no llama si no cabe", async () => {
    const cfg = config();
    conDiario(cfg);
    mkdirSync(dirLogs, { recursive: true });
    appendFileSync(join(dirLogs, "anterior.jsonl"), JSON.stringify({ costo_cargado_usd: AUTORIZACION_EXPERIMENTOS.max_usd - 0.005 }) + "\n");
    const p = proveedores();
    const r = await ejecutar(definicion(), cfg, p);
    expect(r).toMatchObject({ intentos: 0, parada: "tope_autorizado", limite: "usd" });
    expect(p.llamadas()).toBe(0);
  });

  it("el saldo global del diario limita el experimento", async () => {
    const cfg = config({ max_budget_usd: 0.005 });
    conDiario(cfg);
    const p = proveedores();
    const r = await ejecutar(definicion(), cfg, p);
    expect(r).toMatchObject({ intentos: 0, parada: "saldo_global" });
    expect(p.llamadas()).toBe(0);
  });

  it("un registro previo ilegible se trata como fallo: no se puede calcular el gasto acumulado", async () => {
    const cfg = config();
    conDiario(cfg);
    mkdirSync(dirLogs, { recursive: true });
    writeFileSync(join(dirLogs, "roto.jsonl"), "no es json\n");
    const p = proveedores();
    await expect(ejecutar(definicion(), cfg, p)).rejects.toThrow(/ilegible/);
    expect(p.llamadas()).toBe(0);
  });
});

describe("experimento: resumen por variante (tarea 6.3)", () => {
  it("agrega 2 variantes × 2 fotos con un truncamiento y escribe el .md", async () => {
    const cfg = config();
    conDiario(cfg);
    let n = 0;
    const p = proveedores(() =>
      n++ === 0
        ? { tipo: "crudo", contenido: '{"schema_version":', metadatos: { finishReason: "MAX_TOKENS" } }
        : { tipo: "ok", observacion: placa({ evidencia_visual: [{ rasgo: "Placa Demo X1", ubicacion: null }] }) },
    );
    const r = await ejecutar(definicion({ repeticiones: 1 }), cfg, p);
    expect(r.intentos).toBe(4);
    const control = r.resumen.grupos.find((g) => g.variante === "control" && g.foto === null)!;
    expect(control).toMatchObject({ intentos: 2, pct_json_valido: 50, finish_reason: expect.any(Object) });
    expect(control.respaldo).toMatchObject({ textual: 1, sin_observacion: 1 });
    expect(control.identidades).toEqual([{ identidad: "Ejemplo Labs Placa Demo X1", cantidad: 1 }]);
    expect(r.resumen.grupos).toHaveLength(6);
    expect(r.resumen.grupos.find((g) => g.variante === "control" && g.foto === 0)).toMatchObject({ intentos: 1, pct_json_valido: 0 });
    expect(r.resumen.grupos.find((g) => g.variante === "nivel" && g.foto === null)).toMatchObject({ pct_json_valido: 100 });
    expect(r.resumen.total).toMatchObject({ intentos: 4, autorizacion: { max_usd: 10, max_intentos: null }, acumulado: { intentos: 4 } });
    expect(r.resumen.total.usd_esta_ejecucion).toBeCloseTo(r.costo_cargado_usd, 10);
    const md = readFileSync(r.archivo_resumen, "utf8");
    expect(r.archivo_resumen).toBe(join(dirLogs, "exp1-resumen.md"));
    expect(md).toContain("| control | todas | 2 | 50 %");
    expect(md).toContain("MAX_TOKENS: 1");
    expect(md).toContain("no prueba que la identidad sea correcta");
    expect(md).toContain("sin sublímite");
    expect(lineas()[1]).toMatchObject({ respaldo_identidad: "textual" });
  });

  it("modo sondeo: una fila por variante, sin filas por foto", async () => {
    const cfg = config();
    conDiario(cfg);
    const r = await ejecutar(definicion({ modo: "sondeo" }), cfg, proveedores());
    expect(r.resumen.grupos.map((g) => [g.variante, g.foto])).toEqual([["control", null], ["nivel", null]]);
  });
});

describe("experimento: fotos numéricas, ciego a la identidad esperada y evaluación (tarea 6.2)", () => {
  const ESPERADO = "Zorbulator Quantum 9000";

  function fotosNumericas() {
    const dir = join(raiz, "pruebas-reales", "fotos");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "1.png"), pngDePrueba(800, 600, 11));
    writeFileSync(join(dir, "2.png"), pngDePrueba(800, 600, 12));
    // Contenido PNG con extensión engañosa: el MIME sale de la firma.
    writeFileSync(join(dir, "3.jfif"), pngDePrueba(800, 600, 13));
    writeFileSync(join(dir, "expected_boards.json"), JSON.stringify({ "1": ESPERADO, "2": "Placa Demo X1", "3": "Otra Cosa" }));
    return dir;
  }

  it("la solicitud lleva solo bytes, mime e idioma: sin nombre de archivo ni identidad esperada; el id es neutro", async () => {
    const cfg = config();
    conDiario(cfg);
    fotosNumericas();
    const p = proveedores();
    await ejecutar(definicion({ fotos: ["1", "3"], modo: "completo", repeticiones: 1, variantes: [{ id: "control", modelo: A }] }), cfg, p);
    const enviadas = p.creados.get(A)!.llamadas;
    expect(enviadas).toHaveLength(2);
    for (const s of enviadas) {
      const json = JSON.stringify(s, (k, v) => (k === "bytes" || k === "signal" ? undefined : v));
      expect(json).not.toContain(ESPERADO);
      expect(json).not.toContain("Zorbulator");
      expect(json).not.toContain("1.png");
      expect(json).not.toContain("3.jfif");
      expect(json).not.toContain("expected_boards");
      expect(s.imagen.id).toMatch(/^img_[0-9a-f]{12}$/);
      expect(s.imagen.mime).toBe("image/png");
    }
    const l = lineas();
    expect(l.map((x) => x.foto)).toEqual([0, 1]);
    expect(l[0]!.sha256).toMatch(/^[0-9a-f]{16}$/);
  });

  it("evalúa tras la respuesta y lo registra en `evaluacion`", async () => {
    const cfg = config();
    conDiario(cfg);
    fotosNumericas();
    const p = proveedores();
    await ejecutar(definicion({ fotos: ["1", "2"], modo: "completo", repeticiones: 1, variantes: [{ id: "control", modelo: A }] }), cfg, p);
    const l = lineas();
    expect(l[0]!.evaluacion).toMatchObject({ modelo_esperado: ESPERADO, coincide: "no", propuesta: { fabricante: "Ejemplo Labs", modelo_comercial: "Placa Demo X1" } });
    expect(l[1]!.evaluacion).toMatchObject({ modelo_esperado: "Placa Demo X1", coincide: "si" });
  });

  it("evaluar: si / parcial / no / sin_propuesta", () => {
    const o = (fabricante: string | null, modelo_comercial: string | null) => placa({ fabricante, modelo_comercial });
    expect(evaluar(o("Arduino", "Uno R3"), "Arduino Uno R3").coincide).toBe("si");
    expect(evaluar(o("Raspberry Pi", "5"), "Raspberry Pi 5").coincide).toBe("si");
    expect(evaluar(o(null, "Raspberry Pi 5 Model B"), "Raspberry Pi 5").coincide).toBe("parcial");
    expect(evaluar(o(null, "Uno"), "Arduino Uno R3").coincide).toBe("parcial");
    expect(evaluar(o("Arduino", "Nano ESP32"), "Arduino Uno R3").coincide).toBe("no");
    expect(evaluar(o("Arduino", null), "Arduino Uno R3").coincide).toBe("sin_propuesta");
  });

  it("rechaza antes de llamar una foto inexistente o con formato no reconocido", async () => {
    const cfg = config();
    conDiario(cfg);
    const dir = fotosNumericas();
    writeFileSync(join(dir, "4.png"), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const p = proveedores();
    await expect(ejecutar(definicion({ fotos: ["1", "4"] }), cfg, p)).rejects.toThrow(ExperimentoRechazado);
    await expect(ejecutar(definicion({ fotos: ["9"] }), cfg, p)).rejects.toThrow(ExperimentoRechazado);
    expect(p.llamadas()).toBe(0);
  });
});

describe("experimento: aislamiento del diario real (tarea 6.4)", () => {
  it("con diario temporal inyectado no toca data/real-calls-ledger.jsonl ni crea su .lock; ejecutar.ts no usa GeminiProvider", async () => {
    const repo = resolve(__dirname, "../../..");
    const real = join(repo, "data", "real-calls-ledger.jsonl");
    const instantanea = () => (existsSync(real) ? { mtime: statSync(real).mtimeMs, size: statSync(real).size } : null);
    const antes = instantanea();
    const cfg = config();
    conDiario(cfg);
    const p = proveedores();
    await ejecutar(definicion({ modo: "sondeo" }), cfg, p);
    expect(instantanea()).toEqual(antes);
    expect(existsSync(`${real}.lock`)).toBe(false);
    expect(existsSync(join(raiz, "ledger.jsonl"))).toBe(true);
    expect(readFileSync(resolve(__dirname, "../src/experimento/ejecutar.ts"), "utf8")).not.toMatch(/GeminiProvider|crearClienteGemini/);
  });
});

describe("experimento: traza de actividad, latido y timeout (tarea 7.1)", () => {
  const actividadDe = (id = "exp1") => readFileSync(join(dirLogs, `${id}-actividad.txt`), "utf8").split("\n").filter(Boolean);
  const tipoDe = (l: string) => l.split(" ")[1]!;
  const una = (extra: Partial<DefinicionExperimento> = {}) => definicion({ variantes: [{ id: "v", modelo: A }], fotos: ["fotos/a.png"], repeticiones: 2, ...extra });
  const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Proveedor cuya n-ésima llamada hace lo indicado; las demás responden bien. */
  function proveedorA(comportamiento: (n: number, s: SolicitudIdentificacion) => Promise<RespuestaProveedor> | null) {
    const base = new MockProvider(A, ok);
    let n = 0;
    const p: ModelProvider = {
      modelo: A,
      describir: (s) => base.describir(s),
      identificar: (s) => comportamiento(++n, s) ?? base.identificar(s),
    };
    return { crear: () => p, llamadas: () => n };
  }
  const correr = (def: DefinicionExperimento, cfg: Config, crear: (m: string) => ModelProvider, extra: Partial<Parameters<typeof ejecutarExperimento>[1]> = {}) =>
    ejecutarExperimento(def, { config: cfg, raiz, crearProveedor: crear, apiKey: "clave-de-prueba", actividad: { salida: () => {}, heartbeat_ms: 10 }, ...extra });

  it("emite `esperando` mientras la consulta está pendiente y deja de emitirlo al terminar", async () => {
    const cfg = config();
    conDiario(cfg);
    const base = new MockProvider(A, ok);
    const lento = proveedorA((n, s) => (n === 1 ? espera(120).then(() => base.identificar(s)) : null));
    await correr(una({ repeticiones: 1 }), cfg, lento.crear);
    const antes = actividadDe();
    const tipos = antes.map(tipoDe);
    expect(tipos.filter((t) => t === "esperando").length).toBeGreaterThanOrEqual(3);
    expect(tipos.indexOf("inicio")).toBeLessThan(tipos.indexOf("esperando"));
    expect(tipos.lastIndexOf("esperando")).toBeLessThan(tipos.indexOf("fin"));
    expect(antes.find((l) => tipoDe(l) === "esperando")).toMatch(/transcurrido_s=\d/);
    await espera(60);
    expect(actividadDe()).toEqual(antes);
  });

  it("escribe `inicio` antes de llamar al proveedor", async () => {
    const cfg = config();
    conDiario(cfg);
    let vistoAlLlamar: string[] = [];
    const p = proveedorA((n) => {
      if (n === 1) vistoAlLlamar = actividadDe().map(tipoDe);
      return null;
    });
    await correr(una({ repeticiones: 1 }), cfg, p.crear);
    expect(vistoAlLlamar).toEqual(["arranque", "inicio"]);
  });

  it("un proveedor que nunca responde ni respeta la señal: `tiempo_agotado` dentro del timeout, se conserva el estimado y sigue el siguiente intento", async () => {
    const cfg = config();
    conDiario(cfg);
    const p = proveedorA((n) => (n === 1 ? new Promise<RespuestaProveedor>(() => {}) : null));
    const t0 = Date.now();
    const r = await correr(una(), cfg, p.crear);
    expect(Date.now() - t0).toBeLessThan(cfg.tiempos.consulta_ms + 1500);
    expect(r).toMatchObject({ intentos: 2, parada: "completo" });
    const l = lineas();
    expect(l[0]).toMatchObject({ resultado: "error", error: { clase: "tiempo_agotado" } });
    expect(l[0]!.costo_cargado_usd).toBe(l[0]!.costo_estimado_usd);
    expect(l[1]).toMatchObject({ resultado: "ok" });
    expect(p.llamadas()).toBe(2);
    expect(actividadDe().map(tipoDe)).toContain("tiempo_agotado");
  });

  it("la traza lleva progreso n/total (x %), costos y saldos; no filtra la identidad esperada ni la clave", async () => {
    const cfg = config();
    conDiario(cfg);
    writeFileSync(join(raiz, "esp.json"), JSON.stringify({ a: "Zorbulator Quantum 9000" }));
    const consola: string[] = [];
    const p = proveedores();
    await ejecutar(una(), cfg, p, { archivoEsperados: join(raiz, "esp.json"), actividad: { salida: (l) => consola.push(l), heartbeat_ms: 1000 } });
    const l = actividadDe();
    expect(consola).toEqual(l);
    expect(l[0]).toMatch(/^\S+ arranque .*planificados=2/);
    expect(l.find((x) => tipoDe(x) === "inicio")).toMatch(/intento=1\/2 progreso_pct=0 modelo=\S+ variante=v foto=0 repeticion=1/);
    const fines = l.filter((x) => tipoDe(x) === "fin");
    expect(fines).toHaveLength(2);
    expect(fines[1]).toMatch(/intento=2\/2 progreso_pct=100 .*resultado=ok finish_reason=- tokens_entrada=1800 tokens_salida=300 tokens_razonamiento=- costo_calculado_usd=\S+ costo_cargado_usd=\S+ propuesta="Ejemplo Labs Placa Demo X1" evaluacion=no .*costo_run_usd=\S+ costo_acumulado_experimentos_usd=\S+ saldo_autorizacion_usd=\S+ saldo_global_usd=\S+ saldo_global_llamadas=498/);
    expect(l.at(-1)).toMatch(/ parada motivo=completo /);
    const todo = l.join("\n");
    expect(todo).not.toContain("Zorbulator");
    expect(todo).not.toContain("clave-de-prueba");
    expect(todo).not.toContain("fotos/");
  });

  it("registra el tope como `parada`", async () => {
    const cfg = config();
    conDiario(cfg);
    await correr(definicion({ tope: { max_usd: 1, max_intentos: 3 } }), cfg, proveedores().crear);
    expect(actividadDe().at(-1)).toMatch(/ parada motivo=tope_definicion limite=intentos intentos=3 planificados=8 /);
  });

  it("interrupción (SIGINT): cancela la consulta en curso, escribe el resumen y libera el diario", async () => {
    const cfg = config();
    conDiario(cfg);
    const ctl = new AbortController();
    const p = proveedorA((n) => {
      if (n !== 2) return null;
      setTimeout(() => ctl.abort(), 20);
      return new Promise<RespuestaProveedor>(() => {});
    });
    const r = await correr(una({ repeticiones: 3 }), cfg, p.crear, { interrupcion: ctl.signal });
    expect(r).toMatchObject({ intentos: 2, planificados: 3, parada: "interrupcion" });
    expect(p.llamadas()).toBe(2);
    expect(lineas()[1]).toMatchObject({ error: { clase: "interrupcion" } });
    expect(lineas()[1]!.costo_cargado_usd).toBe(lineas()[1]!.costo_estimado_usd);
    expect(existsSync(r.archivo_resumen)).toBe(true);
    expect(actividadDe().at(-1)).toMatch(/ parada motivo=interrupcion /);
    expect(existsSync(`${join(raiz, cfg.real.ledger_path)}.lock`)).toBe(false);
  });
});
