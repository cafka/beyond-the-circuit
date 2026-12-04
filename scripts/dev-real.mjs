// Arranca servidor (modo real) + web (vite) sin shell. La clave se toma de GEMINI_API_KEY o de .env; nunca se imprime.
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const raiz = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(resolve(raiz, ".env"))) process.loadEnvFile(resolve(raiz, ".env")); // no sobrescribe variables ya definidas

const env = { ...process.env, PROVEEDOR: "real", BTC_CONFIG: "pruebas-reales/config-real.json", PORT: "3000", HOST: "127.0.0.1" };
if (!env.GEMINI_API_KEY) {
  console.error("Falta GEMINI_API_KEY: defínela en el entorno o en .env (el servidor la exige en packages/server/src/arranque.ts).");
  process.exit(1);
}

const hijos = [
  spawn(process.execPath, [resolve(raiz, "node_modules/tsx/dist/cli.mjs"), "src/main.ts"], { cwd: resolve(raiz, "packages/server"), env, stdio: "inherit" }),
  spawn(process.execPath, [resolve(raiz, "node_modules/vite/bin/vite.js")], { cwd: resolve(raiz, "packages/web"), env, stdio: "inherit" }),
];
let saliendo = false;
const cerrar = (codigo) => {
  if (saliendo) return;
  saliendo = true;
  for (const h of hijos) h.kill();
  setTimeout(() => process.exit(codigo), 500);
};
for (const h of hijos) h.on("exit", (c) => cerrar(c ?? 0));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => cerrar(0));
