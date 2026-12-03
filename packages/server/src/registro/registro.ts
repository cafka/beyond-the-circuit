import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sanear } from "./sanear";
import { generarDiagnostico } from "./diagnostico";

/**
 * Registro estructurado y persistente en JSONL (una línea por evento).
 * - Escritura síncrona: los eventos sobreviven a fallos y reinicios del servidor.
 * - Niveles ERROR, WARN, INFO, DEBUG.
 * - Rotación por tamaño y límites de cantidad y de bytes totales.
 * - Saneamiento obligatorio: sin claves, credenciales ni imágenes en Base64.
 * - Prompts y respuestas completas solo en modo diagnóstico (local).
 * - Todos los eventos de una identificación comparten `sesion_id`.
 * No realiza inferencias ni llamadas externas.
 */

export const NIVELES = ["ERROR", "WARN", "INFO", "DEBUG"] as const;
export type Nivel = (typeof NIVELES)[number];
const PESO: Record<Nivel, number> = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };

export interface OpcionesRegistro {
  dir: string;
  nivel: Nivel;
  max_bytes_archivo: number;
  max_archivos: number;
  max_bytes_total: number;
  /** Habilita prompts y respuestas completas. Solo debe activarse en ejecución local. */
  diagnostico: boolean;
  /** Valores secretos que nunca deben escribirse (por ejemplo, la clave del entorno). */
  secretos?: readonly string[];
  ahora?: () => Date;
}

export interface Evento {
  ts: string;
  nivel: Nivel;
  evento: string;
  sesion_id: string | null;
  datos: Record<string, unknown>;
}

export const ARCHIVO_ACTUAL = "btc-actual.jsonl";
export const ARCHIVO_DIAGNOSTICO = "ultimo-diagnostico.md";
const PREFIJO_ROTADO = "btc-";

export class Registro {
  private bytesActuales = 0;
  private readonly porSesion = new Map<string, Evento[]>();
  private readonly ahora: () => Date;
  private deshabilitado = false;

  constructor(readonly o: OpcionesRegistro) {
    this.ahora = o.ahora ?? (() => new Date());
    try {
      mkdirSync(o.dir, { recursive: true });
      const actual = join(o.dir, ARCHIVO_ACTUAL);
      this.bytesActuales = existsSync(actual) ? statSync(actual).size : 0;
    } catch {
      this.deshabilitado = true;
    }
  }

  get diagnostico(): boolean {
    return this.o.diagnostico;
  }

  habilitado(nivel: Nivel): boolean {
    return PESO[nivel] <= PESO[this.o.nivel];
  }

  log(nivel: Nivel, evento: string, datos: Record<string, unknown> = {}, sesion_id: string | null = null): void {
    if (!this.habilitado(nivel)) return;
    const ev: Evento = {
      ts: this.ahora().toISOString(),
      nivel,
      evento,
      sesion_id,
      datos: sanear(datos, { maxCadena: this.o.diagnostico ? 20_000 : 2_000, secretos: this.o.secretos ?? [] }) as Record<string, unknown>,
    };
    this.recordar(ev);
    this.escribir(ev);
  }

  error(evento: string, datos?: Record<string, unknown>, sesion?: string | null) { this.log("ERROR", evento, datos, sesion ?? null); }
  warn(evento: string, datos?: Record<string, unknown>, sesion?: string | null) { this.log("WARN", evento, datos, sesion ?? null); }
  info(evento: string, datos?: Record<string, unknown>, sesion?: string | null) { this.log("INFO", evento, datos, sesion ?? null); }
  debug(evento: string, datos?: Record<string, unknown>, sesion?: string | null) { this.log("DEBUG", evento, datos, sesion ?? null); }

  /** Eventos con contenido sensible al diagnóstico (prompts, respuestas): solo en modo diagnóstico. */
  diag(evento: string, datos: Record<string, unknown>, sesion: string | null) {
    if (!this.o.diagnostico) return;
    this.log("DEBUG", evento, datos, sesion);
  }

  eventosDe(sesion_id: string): readonly Evento[] {
    return this.porSesion.get(sesion_id) ?? [];
  }

  /** Escribe `ultimo-diagnostico.md` con el resumen legible de la identificación indicada. */
  escribirDiagnostico(sesion_id: string): void {
    if (this.deshabilitado) return;
    try {
      writeFileSync(join(this.o.dir, ARCHIVO_DIAGNOSTICO), generarDiagnostico(sesion_id, this.eventosDe(sesion_id), this.ahora()));
    } catch {
      // un fallo al escribir el diagnóstico no debe interrumpir la identificación
    }
  }

  private recordar(ev: Evento) {
    if (!ev.sesion_id) return;
    let lista = this.porSesion.get(ev.sesion_id);
    if (!lista) {
      lista = [];
      this.porSesion.set(ev.sesion_id, lista);
      // memoria acotada: se conservan las 50 sesiones más recientes
      if (this.porSesion.size > 50) this.porSesion.delete(this.porSesion.keys().next().value!);
    }
    lista.push(ev);
    if (lista.length > 500) lista.splice(0, lista.length - 500);
  }

  private escribir(ev: Evento) {
    if (this.deshabilitado) return;
    const linea = JSON.stringify(ev) + "\n";
    const bytes = Buffer.byteLength(linea);
    try {
      if (this.bytesActuales > 0 && this.bytesActuales + bytes > this.o.max_bytes_archivo) this.rotar();
      appendFileSync(join(this.o.dir, ARCHIVO_ACTUAL), linea);
      this.bytesActuales += bytes;
    } catch {
      // el registro nunca debe hacer fallar la identificación
    }
  }

  private rotar() {
    const marca = this.ahora().toISOString().replace(/[:.]/g, "-");
    let destino = join(this.o.dir, `${PREFIJO_ROTADO}${marca}.jsonl`);
    for (let n = 1; existsSync(destino); n++) destino = join(this.o.dir, `${PREFIJO_ROTADO}${marca}-${n}.jsonl`);
    renameSync(join(this.o.dir, ARCHIVO_ACTUAL), destino);
    this.bytesActuales = 0;
    this.podar();
  }

  /** Aplica los límites de cantidad de archivos y de bytes totales, borrando los más antiguos. */
  private podar() {
    const rotados = readdirSync(this.o.dir)
      .filter((f) => f.startsWith(PREFIJO_ROTADO) && f.endsWith(".jsonl") && f !== ARCHIVO_ACTUAL)
      .sort();
    const tam = (f: string) => statSync(join(this.o.dir, f)).size;
    let total = rotados.reduce((s, f) => s + tam(f), 0);
    while (rotados.length > 0 && (rotados.length > this.o.max_archivos - 1 || total > this.o.max_bytes_total)) {
      const f = rotados.shift()!;
      total -= tam(f);
      unlinkSync(join(this.o.dir, f));
    }
  }
}

/** Registro que no escribe nada (pruebas y modo sin registro). */
export class RegistroNulo extends Registro {
  constructor() {
    super({ dir: "", nivel: "ERROR", max_bytes_archivo: 1, max_archivos: 1, max_bytes_total: 1, diagnostico: false });
  }
  override log(): void {}
  override escribirDiagnostico(): void {}
}
