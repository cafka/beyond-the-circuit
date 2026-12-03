import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { imageSize } from "image-size";
import { z } from "zod";
import { createHash } from "node:crypto";
import { detectarFormato, RazonamientoConfigSchema, validarImagenBasica, type Idioma, type LimitesImagen, type ObservacionModelo, type RazonamientoConfig } from "@btc/shared";
import { compararValores, terminos } from "../comparador/normalizar";
import { respaldoIdentidad } from "../comparador/respaldoIdentidad";
import { construirResumen, escribirResumen, type FilaIntento, type ResumenVariantes } from "./resumen";
import { Actividad, HEARTBEAT_MS_POR_DEFECTO, rutaActividad } from "./actividad";
import { exigirAutorizacionReal } from "../arranque";
import { costoUsd, estimarIdentificacion, tarifaVigente, type Config } from "../config";
import { parametrosDeConsulta } from "../orquestador";
import { BudgetGuard, CuentaIdentificacion, type Desenlace } from "../presupuesto/budgetGuard";
import { LedgerReal } from "../presupuesto/ledgerReal";
import { construirPromptIdentificacion } from "../proveedores/prompt";
import { ErrorProveedor, type AjusteSolicitud, type ModelProvider, type UsoTokens } from "../proveedores/tipos";
import { validarRespuesta } from "../proveedores/validador";

/**
 * Arnés de experimentos controlados (design.md §6.1, §6.2). Cada intento es una medición:
 * no hay reintentos y un truncamiento solo se registra. Reutiliza el diario global, BudgetGuard y
 * las tarifas existentes; no crea otro mecanismo de presupuesto ni otro formato de persistencia.
 */

/**
 * Autorización de la usuaria del 3 de diciembre de 2026 para los experimentos de esta Spec:
 * USD 10 EN TOTAL, acumulados entre todas las ejecuciones (se calculan leyendo `logs/experimentos/*.jsonl`),
 * sin sublímite de intentos (`max_intentos: null`): los intentos solo los limita el diario global (500 en total).
 * Es un tope adicional al saldo global del diario; el presupuesto es un techo, no una meta.
 */
export const AUTORIZACION_EXPERIMENTOS: { readonly max_usd: number; readonly max_intentos: number | null; readonly fecha: string } = { max_usd: 10, max_intentos: null, fecha: "2026-12-03" };

/** Prompts alternativos seleccionables por `prompt_variante`. Por ahora solo existe la base (las variantes llegan en las tareas 8.x). */
export const PROMPTS_VARIANTE: Record<string, (idioma: Idioma, limites: Config["contrato"]) => string> = {
  base: construirPromptIdentificacion,
};

const IdSeguro = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "solo letras, números, guion y guion bajo (máx. 64)");

export const DefinicionExperimentoSchema = z
  .strictObject({
    id: IdSeguro,
    descripcion: z.string(),
    tope: z.strictObject({ max_usd: z.number().positive(), max_intentos: z.number().int().positive() }),
    /** Rutas relativas a la raíz del repositorio. */
    fotos: z.array(z.string().min(1)).min(1),
    variantes: z
      .array(
        z.strictObject({
          id: IdSeguro,
          modelo: z.string().min(1),
          razonamiento: RazonamientoConfigSchema.optional(),
          salida_max: z.number().int().positive().optional(),
          prompt_variante: z.string().min(1).optional(),
        }),
      )
      .min(1),
    repeticiones: z.number().int().positive(),
    modo: z.enum(["sondeo", "completo"]),
  })
  .refine((d) => new Set(d.variantes.map((v) => v.id)).size === d.variantes.length, "ids de variante repetidos");
export type DefinicionExperimento = z.infer<typeof DefinicionExperimentoSchema>;

/** Negativa previa a cualquier llamada (diario no fiable o en uso, política, clave, definición inválida). */
export class ExperimentoRechazado extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = "ExperimentoRechazado";
  }
}

export interface FotoLeida {
  bytes: Uint8Array;
  mime: string;
}

export interface DependenciasExperimento {
  config: Config;
  /** Raíz del repositorio: base de las rutas de fotos, del diario y de `logs/experimentos/`. */
  raiz: string;
  crearProveedor: (modelo: string) => ModelProvider;
  /** Solo para exigir la política real y para redactar mensajes de error; nunca se registra. */
  apiKey: string | undefined;
  /** Guarda la respuesta cruda. El llamador lo habilita solo con el modo diagnóstico local. */
  diagnostico?: boolean;
  dirLogs?: string;
  ahora?: () => Date;
  leerFoto?: (rutaAbsoluta: string) => FotoLeida;
  /** Carpeta de las fotos de claves numéricas. Por defecto `<raiz>/pruebas-reales/fotos`. */
  dirFotos?: string;
  /** Archivo con las identidades esperadas (solo evaluación). Por defecto `<dirFotos>/expected_boards.json`. */
  archivoEsperados?: string;
  /** Traza en tiempo real (consola + `<id>-actividad.txt`). */
  actividad?: {
    /** Intervalo del latido `esperando`. Por defecto 5000 ms. */
    heartbeat_ms?: number;
    /** Salida a consola; por defecto `console.log`. */
    salida?: (linea: string) => void;
  };
  /** Señal de interrupción (SIGINT): aborta la consulta en curso, no inicia otra y cierra con `parada: interrupcion`. */
  interrupcion?: AbortSignal;
}

export type ResultadoIntento = "ok" | "esquema_invalido" | "respuesta_truncada" | "error";

export interface ResumenExperimento {
  experimento: string;
  intentos: number;
  costo_cargado_usd: number;
  planificados: number;
  parada: "completo" | "tope_definicion" | "tope_autorizado" | "saldo_global" | "interrupcion";
  limite: "usd" | "intentos" | null;
  topes: { max_usd: number; max_intentos: number };
  previo: { intentos: number; costo_usd: number };
  archivo: string;
  /** Resumen por variante (y por foto en modo completo), el mismo contenido que `archivo_resumen`. */
  resumen: ResumenVariantes;
  archivo_resumen: string;
  archivo_actividad: string;
}

function leerDimensiones(bytes: Uint8Array): { ancho: number; alto: number } | null {
  try {
    const d = imageSize(bytes);
    if (!d.width || !d.height) return null;
    return d.orientation && d.orientation >= 5 ? { ancho: d.height, alto: d.width } : { ancho: d.width, alto: d.height };
  } catch {
    return null;
  }
}

/** Lee una foto; el MIME sale de la firma de bytes (no del nombre) y se aplica la validación básica de la app. Rechaza antes de cualquier llamada. */
export function leerFotoDeDisco(ruta: string, limites: LimitesImagen): FotoLeida {
  const bytes = new Uint8Array(readFileSync(ruta));
  const mime = detectarFormato(bytes);
  if (!mime) throw new ExperimentoRechazado(`Formato de imagen no reconocido en ${ruta}.`);
  const v = validarImagenBasica(bytes, leerDimensiones(bytes), limites);
  if (!v.ok) throw new ExperimentoRechazado(`Imagen inválida en ${ruta}: ${v.codigo}.`);
  return { bytes, mime };
}

const CLAVE_NUMERICA = /^\d+$/;

/** Una entrada numérica ("1") se resuelve al archivo de `dirFotos` cuyo nombre sin extensión coincide; otra entrada es una ruta relativa a la raíz. */
function resolverRutaFoto(entrada: string, raiz: string, dirFotos: string): string {
  if (!CLAVE_NUMERICA.test(entrada)) return resolve(raiz, entrada);
  const nombre = existsSync(dirFotos) ? readdirSync(dirFotos).find((n) => n.replace(/\.[^.]+$/, "") === entrada && !n.endsWith(".json")) : undefined;
  if (!nombre) throw new ExperimentoRechazado(`No hay archivo para la foto "${entrada}" en la carpeta de fotos.`);
  return join(dirFotos, nombre);
}

/** Clave de la identidad esperada: la clave numérica o el nombre sin extensión. */
function claveEsperada(entrada: string): string {
  return CLAVE_NUMERICA.test(entrada) ? entrada : (entrada.split(/[\\/]/).pop() ?? entrada).replace(/\.[^.]+$/, "");
}

export interface EvaluacionIdentidad {
  modelo_esperado: string;
  propuesta: { fabricante: string | null; modelo_comercial: string | null };
  coincide: "si" | "no" | "parcial" | "sin_propuesta";
}

/** Solo evaluación: se calcula tras recibir la respuesta y nunca se envía al proveedor. */
export function evaluar(observacion: ObservacionModelo, esperado: string): EvaluacionIdentidad {
  const fabricante = observacion.fabricante ?? null;
  const modelo = observacion.modelo_comercial ?? null;
  const propuesta = { fabricante, modelo_comercial: modelo };
  if (!modelo) return { modelo_esperado: esperado, propuesta, coincide: "sin_propuesta" };
  const comparaciones = [compararValores(modelo, esperado)];
  if (fabricante) comparaciones.push(compararValores(`${fabricante} ${modelo}`, esperado));
  if (comparaciones.includes("igual")) return { modelo_esperado: esperado, propuesta, coincide: "si" };
  const tokensModelo = new Set(terminos(`${fabricante ?? ""} ${modelo}`));
  const contenidos = terminos(esperado).every((t) => tokensModelo.has(t));
  if (comparaciones.includes("posible_equivalencia") || contenidos) return { modelo_esperado: esperado, propuesta, coincide: "parcial" };
  return { modelo_esperado: esperado, propuesta, coincide: "no" };
}

function leerEsperados(ruta: string): Record<string, string> | null {
  try {
    const j = JSON.parse(readFileSync(ruta, "utf8")) as unknown;
    return j && typeof j === "object" ? (j as Record<string, string>) : null;
  } catch {
    return null;
  }
}

/** Intentos y costo cargado de todas las ejecuciones anteriores (todas las líneas de `logs/experimentos/*.jsonl`). Falla cerrado si una línea es ilegible. */
export function usoPrevioExperimentos(dir: string): { intentos: number; costo_usd: number } {
  if (!existsSync(dir)) return { intentos: 0, costo_usd: 0 };
  let intentos = 0;
  let costo = 0;
  for (const nombre of readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
    const lineas = readFileSync(join(dir, nombre), "utf8").split("\n").filter((l) => l.trim() !== "");
    for (const [i, texto] of lineas.entries()) {
      let usd: unknown;
      try {
        usd = (JSON.parse(texto) as { costo_cargado_usd?: unknown }).costo_cargado_usd;
      } catch {
        usd = undefined;
      }
      if (typeof usd !== "number" || !(usd >= 0)) {
        throw new ExperimentoRechazado(`Registro de experimentos ilegible (${nombre}, línea ${i + 1}): no se puede calcular el gasto acumulado.`);
      }
      intentos += 1;
      costo += usd;
    }
  }
  return { intentos, costo_usd: costo };
}

type Origen = "definicion" | "autorizacion" | "saldo_global";

function minimo(candidatos: { valor: number; origen: Origen }[]): { valor: number; origen: Origen } {
  return candidatos.reduce((a, b) => (b.valor < a.valor ? b : a));
}

interface ItemPlan {
  variante: DefinicionExperimento["variantes"][number];
  foto: number;
  repeticion: number;
}

/** `sondeo`: un intento por variante sobre la primera foto. `completo`: `repeticiones` sobre cada foto. */
export function planificar(def: DefinicionExperimento): ItemPlan[] {
  const plan: ItemPlan[] = [];
  for (const variante of def.variantes) {
    if (def.modo === "sondeo") {
      plan.push({ variante, foto: 0, repeticion: 1 });
      continue;
    }
    for (let foto = 0; foto < def.fotos.length; foto++) {
      for (let repeticion = 1; repeticion <= def.repeticiones; repeticion++) plan.push({ variante, foto, repeticion });
    }
  }
  return plan;
}

function costoConUso(cfg: Config, modelo: string, uso: UsoTokens | null, fecha: Date): number | null {
  if (!uso || uso.tokens_entrada === null || uso.tokens_salida === null) return null;
  return costoUsd(tarifaVigente(cfg, modelo, fecha), uso.tokens_entrada, uso.tokens_salida);
}

export async function ejecutarExperimento(def: DefinicionExperimento, d: DependenciasExperimento): Promise<ResumenExperimento> {
  const cfg = d.config;
  const ahora = d.ahora ?? (() => new Date());
  const dirLogs = d.dirLogs ?? resolve(d.raiz, "logs", "experimentos");
  const leerFoto = d.leerFoto ?? ((ruta: string) => leerFotoDeDisco(ruta, cfg.imagen));
  const dirFotos = d.dirFotos ?? resolve(d.raiz, "pruebas-reales", "fotos");
  const archivoEsperados = d.archivoEsperados ?? join(dirFotos, "expected_boards.json");
  const redactar = (t: string) => (d.apiKey ? t.split(d.apiKey).join("[redactado]") : t);

  // Validaciones previas, sin diario ni llamadas.
  for (const v of def.variantes) {
    const prompt = v.prompt_variante ?? "base";
    if (!PROMPTS_VARIANTE[prompt]) throw new ExperimentoRechazado(`Variante ${v.id}: prompt_variante desconocida (${prompt}). Disponibles: ${Object.keys(PROMPTS_VARIANTE).join(", ")}.`);
    try {
      tarifaVigente(cfg, v.modelo, ahora());
    } catch (e) {
      throw new ExperimentoRechazado(`Variante ${v.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const plan = planificar(def);
  const fotos = new Map<number, FotoLeida & { sha256: string }>();
  for (const indice of new Set(plan.map((p) => p.foto))) {
    const ruta = resolverRutaFoto(def.fotos[indice]!, d.raiz, dirFotos);
    const rel = relative(resolve(d.raiz), ruta);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new ExperimentoRechazado(`La foto ${indice} queda fuera del repositorio.`);
    try {
      const leida = leerFoto(ruta);
      fotos.set(indice, { ...leida, sha256: createHash("sha256").update(leida.bytes).digest("hex") });
    } catch (e) {
      if (e instanceof ExperimentoRechazado) throw e;
      throw new ExperimentoRechazado(`No se puede leer la foto ${indice}.`);
    }
  }
  const previo = usoPrevioExperimentos(dirLogs);

  const ledger = new LedgerReal(resolve(d.raiz, cfg.real.ledger_path), cfg.real, ahora, { proposito: "experimento" });
  try {
    const estado = ledger.estadoActual;
    if (!estado.fiable && estado.motivo === "diario_en_uso") {
      throw new ExperimentoRechazado("El diario de presupuesto está en uso (diario_en_uso): detenga el servidor real antes de ejecutar un experimento.");
    }
    try {
      exigirAutorizacionReal(cfg, ledger, d.apiKey);
    } catch (e) {
      throw new ExperimentoRechazado(e instanceof Error ? e.message : String(e));
    }

    const global = ledger.disponible()!;
    const capUsd = minimo([
      { valor: def.tope.max_usd, origen: "definicion" },
      { valor: Math.max(0, AUTORIZACION_EXPERIMENTOS.max_usd - previo.costo_usd), origen: "autorizacion" },
      { valor: Math.max(0, global.usd), origen: "saldo_global" },
    ]);
    const capIntentos = minimo([
      { valor: def.tope.max_intentos, origen: "definicion" },
      ...(AUTORIZACION_EXPERIMENTOS.max_intentos === null ? [] : [{ valor: Math.max(0, AUTORIZACION_EXPERIMENTOS.max_intentos - previo.intentos), origen: "autorizacion" as const }]),
      { valor: Math.max(0, global.llamadas), origen: "saldo_global" },
    ]);
    const paradaDe = (o: Origen): ResumenExperimento["parada"] => (o === "definicion" ? "tope_definicion" : o === "autorizacion" ? "tope_autorizado" : "saldo_global");

    const guardia = new BudgetGuard(ledger);
    const cuenta = new CuentaIdentificacion(capUsd.valor, capIntentos.valor);
    mkdirSync(dirLogs, { recursive: true });
    const archivo = join(dirLogs, `${def.id}.jsonl`);
    const archivoActividad = rutaActividad(dirLogs, def.id);
    const actividad = new Actividad({ archivo: archivoActividad, ahora, ...(d.actividad?.salida ? { salida: d.actividad.salida } : {}), ...(d.apiKey ? { secretos: [d.apiKey] } : {}) });
    const heartbeatMs = d.actividad?.heartbeat_ms ?? HEARTBEAT_MS_POR_DEFECTO;
    const proveedores = new Map<string, ModelProvider>();
    let intentos = 0;
    let costoRun = 0;
    const filas: FilaIntento[] = [];
    let parada: ResumenExperimento["parada"] = "completo";
    let limite: ResumenExperimento["limite"] = null;
    const total = plan.length;
    /** `completados` = intentos terminados; el porcentaje se refiere a ellos. */
    const progreso = (n: number, completados: number) => ({ intento: `${n}/${total}`, progreso_pct: Number(((100 * completados) / total).toFixed(1)) });
    const saldos = () => {
      const g = ledger.disponible();
      return {
        costo_run_usd: costoRun,
        costo_acumulado_experimentos_usd: previo.costo_usd + costoRun,
        saldo_autorizacion_usd: Math.max(0, AUTORIZACION_EXPERIMENTOS.max_usd - previo.costo_usd - costoRun),
        saldo_global_usd: g ? g.usd : null,
        saldo_global_llamadas: g ? g.llamadas : null,
      };
    };
    actividad.evento("arranque", { experimento: def.id, modo: def.modo, planificados: total, tope_usd: capUsd.valor, tope_intentos: capIntentos.valor, previo_intentos: previo.intentos, ...saldos() });

    for (const item of plan) {
      const v = item.variante;
      if (d.interrupcion?.aborted) {
        parada = "interrupcion";
        break;
      }
      if (intentos >= capIntentos.valor) {
        parada = paradaDe(capIntentos.origen);
        limite = "intentos";
        break;
      }
      const t0 = ahora();
      const estimado = estimarIdentificacion(cfg, v.modelo, t0, v.salida_max);
      const reserva = guardia.reservar(cuenta, [{ modelo: v.modelo, usd: estimado }]);
      if (!reserva.ok) {
        parada = reserva.motivo === "presupuesto_global" ? "saldo_global" : paradaDe(capUsd.origen);
        limite = "usd";
        break;
      }
      const r = reserva.reservas[0]!;
      let proveedor = proveedores.get(v.modelo);
      if (!proveedor) {
        proveedor = d.crearProveedor(v.modelo);
        proveedores.set(v.modelo, proveedor);
      }
      const foto = fotos.get(item.foto)!;
      const ajuste: AjusteSolicitud = {
        ...(v.razonamiento ? { razonamiento: v.razonamiento } : {}),
        ...(v.salida_max !== undefined ? { salida_max: v.salida_max } : {}),
      };
      const ctl = new AbortController();
      const solicitud = {
        // Id neutro: nunca el nombre ni el número de la foto.
        imagen: { id: `img_${foto.sha256.slice(0, 12)}`, bytes: foto.bytes, mime: foto.mime },
        idioma: cfg.idioma_por_defecto,
        signal: ctl.signal,
        ronda: 1,
        ...(Object.keys(ajuste).length ? { ajuste } : {}),
      };
      const desc = proveedor.describir?.(solicitud);
      const prompt = desc?.prompt ?? PROMPTS_VARIANTE[v.prompt_variante ?? "base"]!(cfg.idioma_por_defecto, cfg.contrato);
      const params = parametrosDeConsulta(v.modelo, desc, prompt);
      const razonamiento: RazonamientoConfig | null = params.razonamiento_config;

      let resultado: ResultadoIntento;
      let desenlace: Desenlace;
      let uso: UsoTokens | null = null;
      let finishReason: string | null = null;
      let httpStatus: number | null = null;
      let observacion: ObservacionModelo | null = null;
      let motivoInvalido: string | null = null;
      let errorInfo: { clase: string; detalle: string } | null = null;
      let crudo: string | null = null;
      const n = intentos + 1;
      const contexto = { modelo: v.modelo, variante: v.id, foto: item.foto, repeticion: item.repeticion };
      let motivoAbort = null as "tiempo" | "interrupcion" | null;
      const abortar = (m: "tiempo" | "interrupcion") => {
        if (motivoAbort) return;
        motivoAbort = m;
        ctl.abort();
      };
      const temporizador = setTimeout(() => abortar("tiempo"), cfg.tiempos.consulta_ms);
      const alInterrumpir = () => abortar("interrupcion");
      d.interrupcion?.addEventListener("abort", alInterrumpir, { once: true });
      // Se anota antes de enviar la solicitud.
      actividad.evento("inicio", { ...progreso(n, intentos), ...contexto, timeout_ms: cfg.tiempos.consulta_ms, ...saldos() });
      const inicioReal = Date.now();
      const latido = setInterval(
        () => actividad.evento("esperando", { ...progreso(n, intentos), ...contexto, transcurrido_s: Number(((Date.now() - inicioReal) / 1000).toFixed(1)) }),
        heartbeatMs,
      );
      try {
        // Carrera contra la señal: un proveedor colgado que ignore `signal` no bloquea el experimento.
        const cancelacion = new Promise<never>((_, rechazar) => {
          const f = () => rechazar(new DOMException("abortada", "AbortError"));
          if (ctl.signal.aborted) f();
          else ctl.signal.addEventListener("abort", f, { once: true });
        });
        cancelacion.catch(() => {});
        const consulta = proveedor.identificar(solicitud);
        consulta.catch(() => {}); // si pierde la carrera, su rechazo tardío no debe quedar sin atender
        const resp = await Promise.race([consulta, cancelacion]);
        uso = resp.uso;
        finishReason = typeof resp.metadatos?.finishReason === "string" ? resp.metadatos.finishReason : null;
        if (d.diagnostico && typeof resp.contenido === "string") crudo = resp.contenido;
        const costo = costoConUso(cfg, v.modelo, uso, t0);
        const val = validarRespuesta(resp.contenido, cfg.contrato);
        if (val.ok) {
          resultado = "ok";
          observacion = val.observacion;
          desenlace = { tipo: "exito", costo_con_usage_usd: costo };
        } else {
          resultado = finishReason === "MAX_TOKENS" ? "respuesta_truncada" : "esquema_invalido";
          motivoInvalido = val.motivo;
          desenlace = { tipo: "respuesta_invalida", costo_con_usage_usd: costo };
        }
      } catch (e) {
        resultado = "error";
        const abortada = ctl.signal.aborted;
        const interrumpida = motivoAbort === "interrupcion";
        const clase = e instanceof ErrorProveedor ? e.clase : "no_reintentable";
        uso = e instanceof ErrorProveedor ? e.uso : null;
        httpStatus = e instanceof ErrorProveedor ? e.http_status : null;
        const mensaje = e instanceof ErrorProveedor ? (e.detalle ?? e.message) : e instanceof Error ? e.message : String(e);
        errorInfo = { clase: interrumpida ? "interrupcion" : abortada ? "tiempo_agotado" : clase, detalle: redactar(mensaje).slice(0, 500) };
        // Tiempo agotado o cancelación: se conserva el estimado (no es gratis). Ver BudgetGuard.liquidar.
        desenlace = interrumpida
          ? { tipo: "cancelada" }
          : abortada
            ? { tipo: "tiempo_agotado" }
            : clase === "rechazo_previo" && !uso
              ? { tipo: "rechazo_previo_confirmado" }
              : { tipo: "error_procesamiento" };
      } finally {
        clearTimeout(temporizador);
        clearInterval(latido);
        d.interrupcion?.removeEventListener("abort", alInterrumpir);
      }
      const duracion = Math.max(0, ahora().getTime() - t0.getTime());
      const cargado = guardia.liquidar(cuenta, r, desenlace);
      intentos += 1;
      costoRun += cargado;
      // Evaluación posterior a la respuesta: la identidad esperada se lee ahora y no sale al registro de la solicitud.
      let evaluacion: EvaluacionIdentidad | null = null;
      if (observacion) {
        const esperado = leerEsperados(archivoEsperados)?.[claveEsperada(def.fotos[item.foto]!)];
        if (typeof esperado === "string") evaluacion = evaluar(observacion, esperado);
      }
      const respaldo = observacion ? respaldoIdentidad(observacion) : null;
      const calculado = desenlace.tipo === "exito" || desenlace.tipo === "respuesta_invalida" ? desenlace.costo_con_usage_usd : null;
      filas.push({
        variante: v.id,
        foto: item.foto,
        resultado,
        finish_reason: finishReason,
        duracion_ms: duracion,
        tokens_entrada: uso?.tokens_entrada ?? null,
        tokens_salida: uso?.tokens_salida ?? null,
        tokens_razonamiento: uso?.tokens_razonamiento ?? null,
        costo_calculado_usd: calculado,
        evaluacion: evaluacion?.coincide ?? null,
        respaldo,
        propuesta: observacion ? { fabricante: observacion.fabricante ?? null, modelo_comercial: observacion.modelo_comercial ?? null } : null,
      });
      appendFileSync(
        archivo,
        JSON.stringify({
          timestamp: t0.toISOString(),
          experimento: def.id,
          variante: v.id,
          foto: item.foto,
          sha256: foto.sha256.slice(0, 16),
          repeticion: item.repeticion,
          modelo: v.modelo,
          prompt_variante: v.prompt_variante ?? "base",
          razonamiento,
          salida_max: params.salida_max,
          huella_parametros: params.huella_parametros,
          // El SDK no expone el estado de una respuesta correcta: solo se informa el de los errores.
          http_status: httpStatus,
          finish_reason: finishReason,
          duracion_ms: duracion,
          tokens_entrada: uso?.tokens_entrada ?? null,
          tokens_salida: uso?.tokens_salida ?? null,
          tokens_razonamiento: uso?.tokens_razonamiento ?? null,
          costo_estimado_usd: estimado,
          costo_calculado_usd: calculado,
          costo_cargado_usd: cargado,
          resultado,
          ...(observacion ? { observacion } : {}),
          ...(evaluacion ? { evaluacion } : {}),
          ...(respaldo ? { respaldo_identidad: respaldo } : {}),
          ...(motivoInvalido ? { motivo_invalido: motivoInvalido } : {}),
          ...(errorInfo ? { error: errorInfo } : {}),
          ...(crudo !== null ? { crudo } : {}),
        }) + "\n",
      );
      actividad.evento("fin", {
        ...progreso(n, intentos),
        ...contexto,
        duracion_ms: duracion,
        resultado,
        finish_reason: finishReason,
        tokens_entrada: uso?.tokens_entrada ?? null,
        tokens_salida: uso?.tokens_salida ?? null,
        tokens_razonamiento: uso?.tokens_razonamiento ?? null,
        costo_calculado_usd: calculado,
        costo_cargado_usd: cargado,
        propuesta: observacion ? [observacion.fabricante, observacion.modelo_comercial].filter((x) => !!x).join(" ") || "(sin propuesta)" : null,
        evaluacion: evaluacion?.coincide ?? null,
        ...saldos(),
      });
      if (errorInfo) {
        actividad.evento(errorInfo.clase === "tiempo_agotado" ? "tiempo_agotado" : "error", {
          ...progreso(n, intentos),
          ...contexto,
          clase: errorInfo.clase,
          ...(errorInfo.clase === "tiempo_agotado" ? { timeout_ms: cfg.tiempos.consulta_ms } : { detalle: errorInfo.detalle }),
        });
      }
      if (motivoAbort === "interrupcion") {
        parada = "interrupcion";
        break;
      }
    }
    actividad.evento("parada", { motivo: parada, limite, intentos, planificados: total, ...saldos() });

    const resumen = construirResumen(def.id, def.modo, filas, {
      usd_esta_ejecucion: costoRun,
      previo,
      autorizacion: { max_usd: AUTORIZACION_EXPERIMENTOS.max_usd, max_intentos: AUTORIZACION_EXPERIMENTOS.max_intentos },
    });
    const archivoResumen = escribirResumen(dirLogs, resumen);
    return {
      experimento: def.id,
      intentos,
      costo_cargado_usd: costoRun,
      planificados: plan.length,
      parada,
      limite,
      topes: { max_usd: capUsd.valor, max_intentos: capIntentos.valor },
      previo,
      archivo,
      resumen,
      archivo_resumen: archivoResumen,
      archivo_actividad: archivoActividad,
    };
  } finally {
    ledger.cerrar();
  }
}
