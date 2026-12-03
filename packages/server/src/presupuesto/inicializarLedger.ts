import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cargarConfig } from "../config";

// Rutas relativas a la raíz del repositorio, igual que el servidor (main.ts), para usar el mismo diario.
process.chdir(resolve(dirname(fileURLToPath(import.meta.url)), "../../../.."));
import { inicializarLedger } from "./ledgerReal";

/**
 * Crea el diario del presupuesto global de llamadas reales a partir de la configuración.
 * Uso (solo la usuaria, tras autorizar un presupuesto):
 *   npm run ledger:init -- ruta/a/config.json
 * Se niega a sobrescribir un diario existente, de modo que un saldo no se reinicia.
 */
const rutaConfig = process.argv[2];
if (!rutaConfig) {
  console.error("Uso: npm run ledger:init -- <ruta a config.json con la política real habilitada>");
  process.exit(1);
}
const cfg = cargarConfig(resolve(rutaConfig));
if (!cfg.real.enabled) {
  console.error("La política real está deshabilitada en la configuración: no se crea el diario.");
  process.exit(1);
}
inicializarLedger(resolve(cfg.real.ledger_path), cfg.real);
console.log(`Diario creado en ${cfg.real.ledger_path} para la autorización ${cfg.real.approval_id}.`);
