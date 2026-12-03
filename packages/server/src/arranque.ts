import { resolve } from "node:path";
import type { Config } from "./config";
import { BudgetGuard } from "./presupuesto/budgetGuard";
import { LedgerReal } from "./presupuesto/ledgerReal";
import { Orquestador } from "./orquestador";
import { crearProveedoresSimulados, NOMBRES_ESCENARIOS } from "./proveedores/escenarios";
import { crearClienteGemini, GeminiDecisionAdapter, GeminiProvider } from "./proveedores/gemini";
import { NIVELES, Registro, type Nivel } from "./registro/registro";

export type Modo = "simulado" | "real";

export interface Arranque {
  modo: Modo;
  orquestador: Orquestador;
  escenarios: string[];
  /** Libera recursos (bloqueo del diario real). */
  cerrar: () => void;
}

/** Verificación previa a cualquier llamada real (Requisitos 7.5, 7.9, 8.4). */
export function exigirAutorizacionReal(cfg: Config, ledger: LedgerReal | null, apiKey: string | undefined): void {
  if (!cfg.real.enabled) throw new Error("Llamadas reales deshabilitadas: la política RealCallsPolicy no está habilitada.");
  if (!cfg.real.approval_id) throw new Error("Llamadas reales bloqueadas: falta approval_id.");
  if (!ledger) throw new Error("Llamadas reales bloqueadas: no hay diario de presupuesto.");
  const e = ledger.estadoActual;
  if (!e.fiable) throw new Error(`Llamadas reales bloqueadas: el saldo global no se puede recuperar de forma fiable (${e.motivo}).`);
  if (!apiKey) throw new Error("Llamadas reales bloqueadas: falta GEMINI_API_KEY en el entorno del servidor.");
}

export function arrancar(cfg: Config, modo: Modo, env: NodeJS.ProcessEnv = process.env, registro?: Registro): Arranque {
  if (modo === "simulado") {
    const { proveedores, decision } = crearProveedoresSimulados(cfg.modelos);
    // En modo simulado no hay presupuesto global real: solo el límite por identificación.
    return {
      modo,
      orquestador: new Orquestador({ config: cfg, proveedores, decision, presupuesto: new BudgetGuard(null), ...(registro ? { registro } : {}) }),
      escenarios: NOMBRES_ESCENARIOS,
      cerrar: () => {},
    };
  }
  const ledger = new LedgerReal(resolve(cfg.real.ledger_path), cfg.real);
  const apiKey = env.GEMINI_API_KEY;
  try {
    exigirAutorizacionReal(cfg, ledger, apiKey);
  } catch (e) {
    ledger.cerrar();
    throw e;
  }
  const cliente = crearClienteGemini(apiKey!);
  return {
    modo,
    orquestador: new Orquestador({
      config: cfg,
      proveedores: [new GeminiProvider(cfg.modelos.primario_a, cliente, cfg), new GeminiProvider(cfg.modelos.primario_b, cliente, cfg)],
      decision: new GeminiDecisionAdapter(cfg.modelos.decision, cliente, cfg),
      presupuesto: new BudgetGuard(ledger),
      ...(registro ? { registro } : {}),
    }),
    escenarios: [],
    cerrar: () => ledger.cerrar(),
  };
}

/** Construye el registro según la configuración. El modo diagnóstico solo se activa en direcciones locales. */
export function crearRegistro(cfg: Config, raiz: string, host: string, env: NodeJS.ProcessEnv = process.env): Registro {
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const pedido = env.BTC_DIAGNOSTICO === "1" || cfg.registro.diagnostico;
  const nivelEnv = (env.BTC_LOG_NIVEL ?? "").toUpperCase();
  const nivel = (NIVELES as readonly string[]).includes(nivelEnv) ? (nivelEnv as Nivel) : cfg.registro.nivel;
  return new Registro({
    dir: resolve(raiz, cfg.registro.dir),
    nivel: pedido && local && nivel !== "DEBUG" ? "DEBUG" : nivel,
    max_bytes_archivo: cfg.registro.max_bytes_archivo,
    max_archivos: cfg.registro.max_archivos,
    max_bytes_total: cfg.registro.max_bytes_total,
    diagnostico: pedido && local,
    secretos: [env.GEMINI_API_KEY ?? "", env.GOOGLE_API_KEY ?? ""].filter(Boolean),
  });
}
