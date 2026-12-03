import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import type { RealCallsPolicy } from "../config";

/**
 * Diario persistente (append-only, JSONL) del presupuesto global de llamadas reales.
 *
 * Objetivo: que un reinicio del servidor NO restablezca el saldo autorizado.
 * - El saldo se reconstruye leyendo el diario completo al iniciar.
 * - Cada reserva se escribe y se sincroniza a disco (fsync) ANTES de devolverla, es decir,
 *   antes de que pueda ejecutarse la llamada real.
 * - Una reserva sin liquidación (por ejemplo, el proceso cayó durante la llamada) cuenta
 *   como gastada por su importe estimado completo.
 * - Cada línea lleva el hash de la anterior: una línea alterada, truncada o eliminada rompe
 *   la cadena y el diario se declara no fiable.
 * - Si el diario falta, no se puede leer, está corrupto o no corresponde a la autorización
 *   configurada, el presupuesto queda BLOQUEADO: no se permite ninguna llamada real.
 *
 * No se usa base de datos: un único proceso escribe el archivo (design.md D3, §9.3).
 */

type Entrada =
  | { tipo: "init"; approval_id: string; max_budget_usd: number; max_calls: number; fecha: string }
  | { tipo: "reserva"; id: string; usd: number; llamadas: number; fecha: string }
  | { tipo: "cargo"; id: string; usd: number; fecha: string }
  | { tipo: "liberacion"; id: string; fecha: string };

type Linea = Entrada & { prev: string };

export type EstadoLedger =
  | {
      fiable: true;
      gastado_usd: number;
      /** Solicitudes intentadas: toda reserva escrita en el diario, incluidas las rechazadas antes de procesarse. */
      intentadas: number;
      /** Solicitudes facturables: las intentadas menos las liberadas (rechazo confirmado previo al procesamiento). Es el número que limita `max_calls`. */
      facturadas: number;
      reservas_abiertas: number;
    }
  | { fiable: false; motivo: string };

const GENESIS = "genesis";

function hashLinea(texto: string): string {
  return createHash("sha256").update(texto).digest("hex");
}

/** Crea el diario para una autorización. Falla si ya existe (no se reinicia un saldo). */
export function inicializarLedger(ruta: string, politica: Pick<RealCallsPolicy, "approval_id" | "max_budget_usd" | "max_calls">, fecha = new Date()): void {
  if (!politica.approval_id) throw new Error("approval_id obligatorio para inicializar el diario");
  if (existsSync(ruta)) {
    throw new Error(`El diario ${ruta} ya existe: no se reinicia un presupuesto ya autorizado`);
  }
  mkdirSync(dirname(ruta), { recursive: true });
  const linea: Linea = {
    tipo: "init",
    approval_id: politica.approval_id,
    max_budget_usd: politica.max_budget_usd,
    max_calls: politica.max_calls,
    fecha: fecha.toISOString(),
    prev: GENESIS,
  };
  writeFileSync(ruta, JSON.stringify(linea) + "\n", { flag: "wx" });
}

export class LedgerReal {
  private estado: EstadoLedger;
  private ultimoHash = GENESIS;
  private abiertas = new Map<string, number>();
  private gastado = 0;
  /** Solicitudes facturables (reservadas y no liberadas). */
  private llamadas = 0;
  /** Solicitudes intentadas (todas las reservas). */
  private intentadas = 0;

  constructor(
    private readonly ruta: string,
    private readonly politica: RealCallsPolicy,
    private readonly reloj: () => Date = () => new Date(),
  ) {
    this.estado = this.recuperar();
  }

  get estadoActual(): EstadoLedger {
    return this.estado;
  }

  private bloquear(motivo: string): EstadoLedger {
    this.estado = { fiable: false, motivo };
    return this.estado;
  }

  private recuperar(): EstadoLedger {
    if (!this.politica.enabled) return this.bloquear("politica_real_deshabilitada");
    if (!existsSync(this.ruta)) return this.bloquear("diario_inexistente");
    let contenido: string;
    try {
      contenido = readFileSync(this.ruta, "utf8");
    } catch {
      return this.bloquear("diario_ilegible");
    }
    if (!contenido.endsWith("\n")) return this.bloquear("diario_truncado");
    const lineas = contenido.split("\n").slice(0, -1);
    let prev = GENESIS;
    for (const [i, texto] of lineas.entries()) {
      let l: Linea;
      try {
        l = JSON.parse(texto) as Linea;
      } catch {
        return this.bloquear(`diario_corrupto_linea_${i + 1}`);
      }
      if (l.prev !== prev) return this.bloquear(`cadena_rota_linea_${i + 1}`);
      prev = hashLinea(texto);
      if (i === 0) {
        if (l.tipo !== "init") return this.bloquear("diario_sin_inicio");
        if (
          l.approval_id !== this.politica.approval_id ||
          l.max_budget_usd !== this.politica.max_budget_usd ||
          l.max_calls !== this.politica.max_calls
        ) {
          return this.bloquear("diario_no_corresponde_a_la_autorizacion");
        }
        continue;
      }
      if (l.tipo === "reserva") {
        if (!(l.usd >= 0) || l.llamadas !== 1 || this.abiertas.has(l.id)) return this.bloquear(`reserva_invalida_linea_${i + 1}`);
        this.abiertas.set(l.id, l.usd);
        this.gastado += l.usd;
        this.llamadas += 1;
        this.intentadas += 1;
      } else if (l.tipo === "cargo") {
        const reservado = this.abiertas.get(l.id);
        if (reservado === undefined || !(l.usd >= 0)) return this.bloquear(`cargo_invalido_linea_${i + 1}`);
        this.gastado += l.usd - reservado;
        this.abiertas.delete(l.id);
      } else if (l.tipo === "liberacion") {
        const reservado = this.abiertas.get(l.id);
        if (reservado === undefined) return this.bloquear(`liberacion_invalida_linea_${i + 1}`);
        this.gastado -= reservado;
        this.abiertas.delete(l.id);
        // una liberación corresponde a un rechazo confirmado previo al procesamiento:
        // la llamada no se cuenta como realizada.
        this.llamadas -= 1;
      } else {
        return this.bloquear(`entrada_desconocida_linea_${i + 1}`);
      }
    }
    this.ultimoHash = prev;
    // Reservas abiertas al iniciar: el proceso anterior cayó durante la llamada.
    // Quedan contadas por su estimado completo (ya sumado en `gastado`).
    return this.fiableActual();
  }

  private fiableActual(): EstadoLedger {
    return { fiable: true, gastado_usd: this.gastado, intentadas: this.intentadas, facturadas: this.llamadas, reservas_abiertas: this.abiertas.size };
  }

  /** Escribe una línea encadenada y la sincroniza a disco. Cualquier fallo bloquea el diario. */
  private escribir(e: Entrada): boolean {
    const texto = JSON.stringify({ ...e, prev: this.ultimoHash });
    try {
      appendFileSync(this.ruta, texto + "\n");
      const fd = openSync(this.ruta, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      this.bloquear("error_de_escritura");
      return false;
    }
    this.ultimoHash = hashLinea(texto);
    return true;
  }

  disponible(): { usd: number; llamadas: number } | null {
    if (!this.estado.fiable) return null;
    return {
      usd: this.politica.max_budget_usd - this.gastado,
      llamadas: this.politica.max_calls - this.llamadas,
    };
  }

  /**
   * Comprueba y registra, todo o nada, un lote de reservas de UNA llamada cada una, de forma
   * síncrona (sin await entre comprobar y descontar). Devuelve false si el diario no es
   * fiable o si el lote no cabe en el saldo de USD o de llamadas.
   */
  reservar(items: readonly { id: string; usd: number }[]): boolean {
    const d = this.disponible();
    if (!d) return false;
    const total = items.reduce((s, i) => s + i.usd, 0);
    if (total > d.usd + 1e-12 || items.length > d.llamadas) return false;
    for (const it of items) {
      if (!this.escribir({ tipo: "reserva", id: it.id, usd: it.usd, llamadas: 1, fecha: this.reloj().toISOString() })) {
        // Si una escritura falla, el diario queda bloqueado. Lo ya escrito cuenta como gastado
        // al recuperar, que es el resultado conservador.
        return false;
      }
      this.abiertas.set(it.id, it.usd);
      this.gastado += it.usd;
      this.llamadas += 1;
      this.intentadas += 1;
    }
    this.estado = this.fiableActual();
    return true;
  }

  cargar(id: string, usd: number): void {
    const reservado = this.abiertas.get(id);
    if (reservado === undefined || !this.estado.fiable) return;
    if (!this.escribir({ tipo: "cargo", id, usd, fecha: this.reloj().toISOString() })) return;
    this.gastado += usd - reservado;
    this.abiertas.delete(id);
    this.estado = this.fiableActual();
  }

  liberar(id: string): void {
    const reservado = this.abiertas.get(id);
    if (reservado === undefined || !this.estado.fiable) return;
    if (!this.escribir({ tipo: "liberacion", id, fecha: this.reloj().toISOString() })) return;
    this.gastado -= reservado;
    this.llamadas -= 1;
    this.abiertas.delete(id);
    this.estado = this.fiableActual();
  }
}
