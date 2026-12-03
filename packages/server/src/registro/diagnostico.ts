import type { Evento } from "./registro";

/**
 * Genera `ultimo-diagnostico.md` a partir de los eventos ya registrados de una identificación.
 * No consulta servicios ni modelos: solo resume lo que pasó.
 */

type D = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : String(v));
const usd = (v: unknown) => (typeof v === "number" ? v.toFixed(6) : "—");
const celda = (v: unknown) => s(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** Texto breve de la configuración de razonamiento enviada. */
function textoRazonamiento(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const c = v as { tipo?: unknown; tokens?: unknown; nivel?: unknown };
  if (c.tipo === "presupuesto") return `presupuesto ${s(c.tokens)}`;
  if (c.tipo === "nivel") return `nivel ${s(c.nivel)}`;
  if (c.tipo === "omitir") return "omitir";
  return null;
}

/** Causas posibles por código HTTP o por resultado; orientativas, no confirmadas. */
export function causasPosibles(http: number | null, resultado: string | null, mensaje: string): string[] {
  const m = mensaje.toLowerCase();
  const c: string[] = [];
  if (http === 400) {
    c.push("Solicitud rechazada por argumentos inválidos (INVALID_ARGUMENT): un parámetro, el esquema de respuesta o la configuración de razonamiento no es aceptado por este modelo.");
    if (/thinking|budget|level/.test(m)) c.push("El mensaje menciona la configuración de razonamiento (thinking): el modelo podría no admitir el parámetro enviado.");
    if (/schema|response_json_schema|responsejsonschema|\$schema/.test(m)) c.push("El mensaje menciona el esquema de respuesta: alguna palabra clave del JSON Schema no es admitida.");
    if (/api key|api_key/.test(m)) c.push("El mensaje menciona la clave: podría ser inválida.");
  }
  if (http === 401 || http === 403) c.push("Autenticación o permisos: clave inválida, restringida, o API no habilitada en el proyecto.");
  if (http === 404) c.push("El identificador del modelo no existe o no está disponible para esta clave o versión de la API.");
  if (http === 429) c.push("Cuota o límite de frecuencia agotado (RESOURCE_EXHAUSTED): revisar el nivel de facturación de la clave.");
  if (http !== null && http >= 500) c.push("Error del servicio: suele ser transitorio.");
  if (resultado === "tiempo_agotado") c.push("La consulta superó el tiempo límite configurado.");
  if (resultado === "esquema_invalido") c.push("El modelo respondió, pero la respuesta no cumple el contrato JSON (ver campos y causas).");
  if (http === null && resultado === "error" && /fetch failed|enotfound|econnreset|etimedout|network/.test(m)) c.push("Error de red al conectar con el servicio.");
  return c;
}

export function generarDiagnostico(sesionId: string, eventos: readonly Evento[], ahora: Date): string {
  const de = (nombre: string) => eventos.filter((e) => e.evento === nombre);
  const l: string[] = [];
  l.push(`# Último diagnóstico de identificación`);
  l.push("");
  l.push(`- Generado: ${ahora.toISOString()}`);
  l.push(`- Identificación (sesion_id): \`${sesionId}\``);
  const final = de("estado_final").at(-1)?.datos as D | undefined;
  const http = de("respuesta_http").at(-1)?.datos as D | undefined;
  l.push(`- Estado final: **${s(final?.estado)}**${final?.motivo ? ` — ${s(final.motivo)}` : ""}`);
  if (http) l.push(`- Respuesta HTTP al navegador: ${s(http.status)}${http.codigo ? ` (${s(http.codigo)})` : ""}, duración total ${s(http.duracion_total_ms)} ms`);
  l.push("");

  const recibidas = de("imagen_recibida");
  const validaciones = de("validacion_imagen");
  if (recibidas.length || validaciones.length) {
    l.push(`## Imagen`);
    for (const e of recibidas) {
      const d = e.datos;
      l.push(`- Recibida: ${s(d.bytes)} bytes, tipo declarado ${s(d.content_type)}, sha256 ${s(d.sha256)}`);
    }
    for (const e of validaciones) {
      const d = e.datos;
      l.push(`- Validación: ${d.ok ? "aceptada" : `rechazada (${s(d.codigo)})`}, formato ${s(d.formato)}, ${s(d.ancho)} × ${s(d.alto)}${d.bajo_recomendado ? ", por debajo de la resolución recomendada" : ""}`);
    }
    l.push("");
  }

  const fines = eventos.filter((e) => e.evento === "inferencia_fin");
  if (fines.length) {
    l.push(`## Consultas`);
    l.push("");
    l.push(`| Modelo | Tipo | Intento | Resultado | finishReason | Facturada | HTTP | Duración (ms) | Tokens entrada | Tokens salida | Tokens razonamiento | Costo estimado | Costo calculado | Costo informado | Razonamiento | salida_max | Huella |`);
    l.push(`|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|`);
    for (const e of fines) {
      const d = e.datos;
      l.push(`| ${celda(d.modelo)} | ${celda(d.tipo)} | ${celda(d.intento)} | ${celda(d.resultado)} | ${celda(d.finish_reason)} | ${d.facturada === false ? "no" : d.facturada === true ? "sí" : "—"} | ${celda(d.http_status)} | ${celda(d.duracion_ms)} | ${celda(d.tokens_entrada)} | ${celda(d.tokens_salida)} | ${celda(d.tokens_razonamiento)} | ${usd(d.costo_estimado_usd)} | ${usd(d.costo_calculado_usd)} | ${usd(d.costo_informado_usd)} | ${celda(textoRazonamiento(d.razonamiento_config))} | ${celda(d.salida_max)} | ${celda(d.huella_parametros)} |`);
    }
    l.push("");
  }

  const errores = de("inferencia_error");
  if (errores.length) {
    l.push(`## Errores exactos`);
    for (const e of errores) {
      const d = e.datos;
      const httpStatus = typeof d.http_status === "number" ? d.http_status : null;
      l.push("");
      l.push(`### ${s(d.modelo)} (intento ${s(d.intento)}): HTTP ${s(d.http_status)}, clase \`${s(d.clase)}\``);
      l.push("");
      l.push("```");
      l.push(s(d.mensaje));
      l.push("```");
      const causas = causasPosibles(httpStatus, d.abortada ? "tiempo_agotado" : "error", s(d.mensaje));
      if (causas.length) {
        l.push("");
        l.push(`Causas posibles (orientativas):`);
        for (const c of causas) l.push(`- ${c}`);
      }
    }
    l.push("");
  }

  const contrato = de("contrato_invalido");
  if (contrato.length) {
    l.push(`## Errores del contrato JSON`);
    for (const e of contrato) {
      const d = e.datos;
      l.push(`- ${s(d.modelo)}: ${s(d.motivo)}, finishReason ${s(d.finish_reason)}`);
      if (d.detalle) l.push(`  - detalle: ${s(d.detalle)}`);
      if (d.finish_reason === "MAX_TOKENS") {
        l.push(`  - La respuesta se cortó por alcanzar el límite de tokens de salida (incluye los tokens de razonamiento): el JSON quedó incompleto. Revisar \`salida_max\` y \`razonamiento_max\`.`);
      }
      for (const er of (d.errores as D[] | undefined) ?? []) l.push(`  - campo \`${s(er.campo)}\`: ${s(er.causa)}`);
    }
    l.push("");
  }

  const reintentos = de("reintento");
  if (reintentos.length) {
    l.push(`## Reintentos`);
    for (const e of reintentos) l.push(`- ${s(e.datos.modelo)}: intento ${s(e.datos.intento)}, motivo ${s(e.datos.motivo)}`);
    l.push("");
  }

  const presupuesto = de("presupuesto_rechazado");
  if (presupuesto.length) {
    l.push(`## Presupuesto`);
    for (const e of presupuesto) l.push(`- Consulta no ejecutada (${s(e.datos.tipo)}): ${s(e.datos.motivo)}`);
    l.push("");
  }

  const cmp = de("comparador").at(-1)?.datos as D | undefined;
  if (cmp) {
    l.push(`## Comparador`);
    l.push(`- Estado: ${s(cmp.estado)}; candidatos: ${s(cmp.candidatos)}; conflicto de identidad: ${s(cmp.conflicto_identidad)}`);
    for (const c of (cmp.contradicciones as D[] | undefined) ?? []) {
      l.push(`- Contradicción en \`${s(c.atributo)}\` (${s(c.tipo)}, ${s(c.nivel)}): ${s(c.valores)}`);
    }
    for (const h of (cmp.hallazgos as D[] | undefined) ?? []) l.push(`- Hallazgo ${s(h.tipo)} en \`${s(h.atributo)}\``);
    l.push("");
  }

  const dec = de("decision_resultado");
  if (dec.length) {
    l.push(`## Gemini Decision`);
    for (const e of dec) l.push(`- Resultado: ${s(e.datos.utilizable ? e.datos.seleccion : `no utilizable (${s(e.datos.motivo)})`)}`);
    l.push("");
  }

  if (!fines.length && !errores.length && !cmp) {
    l.push(`No hay consultas registradas para esta identificación.`);
  }
  l.push(`---`);
  l.push(`Registro completo: \`logs/btc-actual.jsonl\` (filtrar por \`sesion_id\`). Los prompts y respuestas completas solo se registran en modo diagnóstico local.`);
  return l.join("\n") + "\n";
}
