import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Traza de actividad en tiempo real del arnés de experimentos (design.md §6.1).
 * Una línea de texto por evento, en consola y en `logs/experimentos/<id>-actividad.txt`
 * (`.txt` porque `.kiroignore` bloquea `*.log`). No usa `Registro`: este escribe siempre en
 * `btc-actual.jsonl` con rotación, no admite un archivo propio ni texto plano. No realiza llamadas ni modifica el diario.
 */

export const HEARTBEAT_MS_POR_DEFECTO = 5000;

export type TipoEventoActividad = "arranque" | "inicio" | "esperando" | "fin" | "error" | "tiempo_agotado" | "parada";

export type CamposActividad = Record<string, string | number | boolean | null | undefined>;

export interface OpcionesActividad {
  archivo: string;
  /** Salida a consola; por defecto `console.log`. */
  salida?: (linea: string) => void;
  ahora?: () => Date;
  /** Valores que nunca deben escribirse (la clave de API). */
  secretos?: readonly string[];
}

const formato = (v: string | number | boolean | null | undefined): string => {
  if (v === null || v === undefined) return "-";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6)));
  const t = String(v).replace(/[\r\n]+/g, " ");
  return /[\s"=]/.test(t) ? JSON.stringify(t) : t;
};

export class Actividad {
  private readonly salida: (linea: string) => void;
  private readonly ahora: () => Date;

  constructor(private readonly o: OpcionesActividad) {
    this.salida = o.salida ?? ((l) => console.log(l));
    this.ahora = o.ahora ?? (() => new Date());
    try {
      mkdirSync(dirname(o.archivo), { recursive: true });
    } catch {
      // la traza nunca debe hacer fallar el experimento
    }
  }

  evento(tipo: TipoEventoActividad, campos: CamposActividad = {}): string {
    let linea = [this.ahora().toISOString(), tipo, ...Object.entries(campos).map(([k, v]) => `${k}=${formato(v)}`)].join(" ");
    for (const s of this.o.secretos ?? []) if (s) linea = linea.split(s).join("[redactado]");
    try {
      appendFileSync(this.o.archivo, linea + "\n");
    } catch {
      // idem
    }
    try {
      this.salida(linea);
    } catch {
      // idem
    }
    return linea;
  }
}

export const rutaActividad = (dirLogs: string, id: string): string => join(dirLogs, `${id}-actividad.txt`);
