import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { exigirAutorizacionReal } from "../../src/arranque";
import { cargarConfig } from "../../src/config";
import { LedgerReal } from "../../src/presupuesto/ledgerReal";

/**
 * Suite de integración con Gemini REAL (tarea 12.2). Excluida de `npm test`.
 * Se niega a ejecutarse salvo que:
 *  - BTC_CONFIG apunte a una configuración con la política real habilitada,
 *  - el diario de presupuesto global exista y sea fiable,
 *  - GEMINI_API_KEY esté en el entorno.
 * Los casos reales (tarea 12.3) quedan BLOQUEADOS hasta la autorización de la usuaria.
 */
const cfg = cargarConfig(process.env.BTC_CONFIG ? resolve(process.env.BTC_CONFIG) : undefined);
const ledger = cfg.real.enabled ? new LedgerReal(resolve(cfg.real.ledger_path), cfg.real) : null;
exigirAutorizacionReal(cfg, ledger, process.env.GEMINI_API_KEY);

describe("integración real", () => {
  it.todo("tarea 12.3: disponibilidad de modelos y conjunto acotado de fotografías (bloqueada hasta autorización)");
  it("autorización verificada", () => {
    expect(cfg.real.enabled).toBe(true);
  });
});
