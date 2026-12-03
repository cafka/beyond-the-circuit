import { randomUUID } from "node:crypto";
import type { LedgerReal } from "./ledgerReal";

/**
 * Presupuesto de una identificación: USD y número de inferencias (Requisitos 7.3, 7.4).
 * Todo el estado se modifica de forma síncrona.
 */
export class CuentaIdentificacion {
  comprometido_usd = 0;
  inferencias = 0;
  constructor(readonly max_usd: number, readonly max_inferencias: number) {}
  restante() {
    return { usd: this.max_usd - this.comprometido_usd, inferencias: this.max_inferencias - this.inferencias };
  }
}

export interface ItemReserva {
  modelo: string;
  usd: number;
}

export interface Reserva {
  readonly id: string;
  readonly modelo: string;
  readonly estimado_usd: number;
  estado: "abierta" | "cargada" | "liberada";
  cargado_usd: number;
}

/** Desenlace de una consulta, para liquidar su reserva según design.md §9.4. */
export type Desenlace =
  | { tipo: "exito"; costo_con_usage_usd: number | null }
  | { tipo: "respuesta_invalida"; costo_con_usage_usd: number | null }
  | { tipo: "tiempo_agotado" | "cancelada" | "error_procesamiento" }
  | { tipo: "rechazo_previo_confirmado" };

export type ResultadoReserva = { ok: true; reservas: Reserva[] } | { ok: false; motivo: "presupuesto_identificacion" | "presupuesto_global" };

/**
 * Reserva atómica contra el presupuesto de la identificación y, si existe, el global de
 * llamadas reales (diario persistente). Entre la comprobación y el descuento no hay ningún
 * `await`: en un único proceso de Node, dos solicitudes concurrentes no pueden reservar el
 * mismo saldo. Un lote se reserva todo o nada.
 */
export class BudgetGuard {
  constructor(private readonly global: LedgerReal | null) {}

  reservar(cuenta: CuentaIdentificacion, items: readonly ItemReserva[]): ResultadoReserva {
    const total = items.reduce((s, i) => s + i.usd, 0);
    const r = cuenta.restante();
    if (total > r.usd + 1e-12 || items.length > r.inferencias) return { ok: false, motivo: "presupuesto_identificacion" };
    const reservas: Reserva[] = items.map((i) => ({
      id: randomUUID(),
      modelo: i.modelo,
      estimado_usd: i.usd,
      estado: "abierta",
      cargado_usd: i.usd,
    }));
    if (this.global && !this.global.reservar(reservas.map((x) => ({ id: x.id, usd: x.estimado_usd })))) {
      return { ok: false, motivo: "presupuesto_global" };
    }
    cuenta.comprometido_usd += total;
    cuenta.inferencias += items.length;
    return { ok: true, reservas };
  }

  /** Liquida una reserva. Devuelve el costo que queda cargado. */
  liquidar(cuenta: CuentaIdentificacion, reserva: Reserva, d: Desenlace): number {
    if (reserva.estado !== "abierta") return reserva.cargado_usd;
    if (d.tipo === "rechazo_previo_confirmado") {
      cuenta.comprometido_usd -= reserva.estimado_usd;
      cuenta.inferencias -= 1;
      reserva.estado = "liberada";
      reserva.cargado_usd = 0;
      this.global?.liberar(reserva.id);
      return 0;
    }
    let cargo = reserva.estimado_usd;
    if ((d.tipo === "exito" || d.tipo === "respuesta_invalida") && d.costo_con_usage_usd !== null) {
      cargo = d.costo_con_usage_usd;
    }
    // tiempo agotado, cancelación o error de procesamiento: se conserva el estimado completo.
    cuenta.comprometido_usd += cargo - reserva.estimado_usd;
    reserva.estado = "cargada";
    reserva.cargado_usd = cargo;
    this.global?.cargar(reserva.id, cargo);
    return cargo;
  }
}
