import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RespaldoIdentidad } from "../comparador/respaldoIdentidad";

/** Resumen por variante (y por foto en modo completo) de una ejecución (design.md §6.1, §6.3). Solo agrega datos ya medidos. */

export interface FilaIntento {
  variante: string;
  foto: number;
  resultado: "ok" | "esquema_invalido" | "respuesta_truncada" | "error";
  finish_reason: string | null;
  duracion_ms: number;
  tokens_entrada: number | null;
  tokens_salida: number | null;
  tokens_razonamiento: number | null;
  costo_calculado_usd: number | null;
  evaluacion: "si" | "parcial" | "no" | "sin_propuesta" | null;
  respaldo: RespaldoIdentidad | null;
  propuesta: { fabricante: string | null; modelo_comercial: string | null } | null;
}

export interface GrupoResumen {
  variante: string;
  /** Índice de la foto; null en la fila agregada de la variante (o en modo sondeo). */
  foto: number | null;
  intentos: number;
  pct_json_valido: number;
  finish_reason: Record<string, number>;
  duracion_media_ms: number;
  duracion_max_ms: number;
  tokens_medios: { entrada: number | null; salida: number | null; razonamiento: number | null };
  costo_calculado_total_usd: number;
  costo_calculado_medio_usd: number | null;
  evaluacion: { si: number; parcial: number; no: number; sin_propuesta: number; sin_evaluar: number };
  respaldo: Record<RespaldoIdentidad, number> & { sin_observacion: number };
  identidades: { identidad: string; cantidad: number }[];
}

export interface TotalResumen {
  intentos: number;
  usd_esta_ejecucion: number;
  acumulado: { intentos: number; usd: number };
  autorizacion: { max_usd: number; max_intentos: number | null };
}

export interface ResumenVariantes {
  experimento: string;
  modo: "sondeo" | "completo";
  grupos: GrupoResumen[];
  total: TotalResumen;
}

const media = (v: number[]): number | null => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const conteo = <T extends string>(valores: T[]): Record<string, number> => {
  const r: Record<string, number> = {};
  for (const v of valores) r[v] = (r[v] ?? 0) + 1;
  return r;
};
const presentes = (v: (number | null)[]): number[] => v.filter((x): x is number => x !== null);

function agrupar(filas: FilaIntento[], variante: string, foto: number | null): GrupoResumen {
  const duraciones = filas.map((f) => f.duracion_ms);
  const costos = presentes(filas.map((f) => f.costo_calculado_usd));
  const evaluadas = filas.map((f) => f.evaluacion);
  const respaldos = filas.map((f) => f.respaldo);
  const identidades = new Map<string, number>();
  for (const f of filas) {
    if (!f.propuesta) continue;
    const texto = [f.propuesta.fabricante, f.propuesta.modelo_comercial].filter((x): x is string => !!x).join(" ") || "(sin propuesta)";
    identidades.set(texto, (identidades.get(texto) ?? 0) + 1);
  }
  return {
    variante,
    foto,
    intentos: filas.length,
    pct_json_valido: (100 * filas.filter((f) => f.resultado === "ok").length) / filas.length,
    finish_reason: conteo(filas.map((f) => f.finish_reason ?? "(sin dato)")),
    duracion_media_ms: media(duraciones)!,
    duracion_max_ms: Math.max(...duraciones),
    tokens_medios: {
      entrada: media(presentes(filas.map((f) => f.tokens_entrada))),
      salida: media(presentes(filas.map((f) => f.tokens_salida))),
      razonamiento: media(presentes(filas.map((f) => f.tokens_razonamiento))),
    },
    costo_calculado_total_usd: costos.reduce((a, b) => a + b, 0),
    costo_calculado_medio_usd: media(costos),
    evaluacion: {
      si: evaluadas.filter((e) => e === "si").length,
      parcial: evaluadas.filter((e) => e === "parcial").length,
      no: evaluadas.filter((e) => e === "no").length,
      sin_propuesta: evaluadas.filter((e) => e === "sin_propuesta").length,
      sin_evaluar: evaluadas.filter((e) => e === null).length,
    },
    respaldo: {
      textual: respaldos.filter((r) => r === "textual").length,
      inferido: respaldos.filter((r) => r === "inferido").length,
      sin_respaldo: respaldos.filter((r) => r === "sin_respaldo").length,
      sin_propuesta: respaldos.filter((r) => r === "sin_propuesta").length,
      sin_observacion: respaldos.filter((r) => r === null).length,
    },
    identidades: [...identidades].map(([identidad, cantidad]) => ({ identidad, cantidad })).sort((a, b) => b.cantidad - a.cantidad || a.identidad.localeCompare(b.identidad)),
  };
}

export function construirResumen(
  experimento: string,
  modo: "sondeo" | "completo",
  filas: FilaIntento[],
  total: { usd_esta_ejecucion: number; previo: { intentos: number; costo_usd: number }; autorizacion: { max_usd: number; max_intentos: number | null } },
): ResumenVariantes {
  const grupos: GrupoResumen[] = [];
  const variantes = [...new Set(filas.map((f) => f.variante))];
  for (const v of variantes) {
    const deVariante = filas.filter((f) => f.variante === v);
    grupos.push(agrupar(deVariante, v, null));
    if (modo === "completo") {
      for (const foto of [...new Set(deVariante.map((f) => f.foto))].sort((a, b) => a - b)) {
        grupos.push(agrupar(deVariante.filter((f) => f.foto === foto), v, foto));
      }
    }
  }
  return {
    experimento,
    modo,
    grupos,
    total: {
      intentos: filas.length,
      usd_esta_ejecucion: total.usd_esta_ejecucion,
      acumulado: { intentos: total.previo.intentos + filas.length, usd: total.previo.costo_usd + total.usd_esta_ejecucion },
      autorizacion: total.autorizacion,
    },
  };
}

const num = (n: number | null, d = 0): string => (n === null ? "-" : n.toFixed(d));
const usd = (n: number | null): string => (n === null ? "-" : `$${n.toFixed(5)}`);
const celda = (t: string): string => t.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
const dic = (o: Record<string, number>): string => {
  const e = Object.entries(o).filter(([, n]) => n > 0);
  return e.length ? e.map(([k, n]) => `${k}: ${n}`).join(", ") : "-";
};

export function renderizarMarkdown(r: ResumenVariantes): string {
  const L: string[] = [];
  L.push(`# Resumen del experimento ${r.experimento}`, "");
  L.push(`Modo: ${r.modo}. Una fila por variante${r.modo === "completo" ? " y por foto (foto = índice en la definición)" : ""}.`, "");
  L.push(
    "| Variante | Foto | Intentos | % JSON válido | finishReason | Duración media / máx (ms) | Tokens medios ent / sal / razon. | Costo total / medio | Evaluación | Respaldo de identidad |",
    "|---|---|---|---|---|---|---|---|---|---|",
  );
  for (const g of r.grupos) {
    const ev = g.evaluacion;
    L.push(
      `| ${celda(g.variante)} | ${g.foto === null ? "todas" : g.foto} | ${g.intentos} | ${g.pct_json_valido.toFixed(0)} % | ${celda(dic(g.finish_reason))} | ${num(g.duracion_media_ms)} / ${num(g.duracion_max_ms)} | ${num(g.tokens_medios.entrada)} / ${num(g.tokens_medios.salida)} / ${num(g.tokens_medios.razonamiento)} | ${usd(g.costo_calculado_total_usd)} / ${usd(g.costo_calculado_medio_usd)} | ${celda(dic({ si: ev.si, parcial: ev.parcial, no: ev.no, sin_propuesta: ev.sin_propuesta, sin_evaluar: ev.sin_evaluar }))} | ${celda(dic(g.respaldo))} |`,
    );
  }
  L.push("", "## Identidades propuestas (fabricante + modelo comercial)", "");
  for (const g of r.grupos) {
    const lista = g.identidades.map((i) => `${i.identidad} (${i.cantidad})`).join("; ") || "-";
    L.push(`- ${g.variante}${g.foto === null ? "" : ` / foto ${g.foto}`}: ${celda(lista)}`);
  }
  const t = r.total;
  L.push(
    "",
    "## Total",
    "",
    `- Intentos de esta ejecución: ${t.intentos}.`,
    `- USD cargados en esta ejecución: ${t.usd_esta_ejecucion.toFixed(5)}.`,
    `- Acumulado frente a la autorización: USD ${t.acumulado.usd.toFixed(5)} de ${t.autorizacion.max_usd}; ${t.autorizacion.max_intentos === null ? `${t.acumulado.intentos} intentos (sin sublímite; límite global del diario)` : `${t.acumulado.intentos} de ${t.autorizacion.max_intentos} intentos`}.`,
    "",
    "Nota: el costo calculado usa los tokens informados por la API (el cargado puede diferir); la señal de respaldo es informativa y no prueba que la identidad sea correcta ni incorrecta.",
    "",
  );
  return L.join("\n");
}

/** Escribe `<dir>/<id>-resumen.md` y devuelve su ruta. */
export function escribirResumen(dir: string, r: ResumenVariantes): string {
  mkdirSync(dir, { recursive: true });
  const ruta = join(dir, `${r.experimento}-resumen.md`);
  writeFileSync(ruta, renderizarMarkdown(r), "utf8");
  return ruta;
}
