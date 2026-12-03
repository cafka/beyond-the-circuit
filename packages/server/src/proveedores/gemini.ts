import { GoogleGenAI } from "@google/genai";
import { observacionJsonSchemaServicio } from "@btc/shared";
import { razonamientoDe, type Config } from "../config";
import { construirPromptIdentificacion } from "./prompt";
import {
  ErrorProveedor,
  type DecisionPort,
  type DescripcionSolicitud,
  type ModelProvider,
  type RazonamientoModo,
  type RespuestaDecisionNativa,
  type RespuestaProveedor,
  type SolicitudDecisionNativa,
  type SolicitudIdentificacion,
  type UsoTokens,
} from "./tipos";

/**
 * Adaptadores reales con el SDK oficial `@google/genai` y `apiVersion: "v1beta"` explícito
 * (design.md D7). Se usan SOLO en modo real, con la política de llamadas reales habilitada.
 *
 * El SDK reintenta por defecto: aquí se desactivan sus reintentos internos para que cada
 * intento pase por el control presupuestario del orquestador.
 */

export const API_VERSION = "v1beta";

type ParteGemini = { text: string } | { inlineData: { mimeType: string; data: string } };
interface ConfigGeneracion {
  responseMimeType: string;
  responseJsonSchema: unknown;
  maxOutputTokens: number;
  /** Budget y level son excluyentes: nunca se envían juntos. */
  thinkingConfig?: { thinkingBudget: number } | { thinkingLevel: string };
  abortSignal?: AbortSignal;
}

/** Subconjunto del cliente que usan los adaptadores (permite sustituirlo en pruebas, sin red). */
export interface ClienteGemini {
  models: {
    generateContent(p: { model: string; contents: { role: string; parts: ParteGemini[] }[]; config: ConfigGeneracion }): Promise<{
      text?: string | undefined;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; promptTokensDetails?: { modality?: string; tokenCount?: number }[] } | undefined;
      candidates?: { finishReason?: string; finishMessage?: string }[] | undefined;
      promptFeedback?: { blockReason?: string; blockReasonMessage?: string } | undefined;
      modelVersion?: string | undefined;
      responseId?: string | undefined;
    }>;
  };
  decisions: {
    create(
      p: {
        model: string;
        input: ({ type: "text"; text: string } | { type: "image"; data: string; mime_type: string; resolution: string })[];
        questions: Record<string, { type: "choice"; instructions: string; criteria: Record<string, string> }>;
      },
      opciones?: { retries?: { strategy: "none" }; timeout_ms?: number },
    ): Promise<RespuestaDecisionNativa>;
  };
}

export function crearClienteGemini(apiKey: string): ClienteGemini {
  const ai = new GoogleGenAI({ apiKey, apiVersion: API_VERSION, httpOptions: { retryOptions: { attempts: 1 } } });
  return ai as unknown as ClienteGemini;
}

/** Extrae el código HTTP de un error del SDK (o del texto del mensaje, si solo viene ahí). */
export function statusDe(e: unknown): number | null {
  const directo = (e as { status?: unknown; statusCode?: unknown; code?: unknown }) ?? {};
  for (const v of [directo.status, directo.statusCode, directo.code]) {
    if (typeof v === "number" && v >= 100 && v < 600) return v;
  }
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const hallado = /"code"\s*:\s*(\d{3})|got status:?\s*(\d{3})|\bHTTP\s*(\d{3})\b/i.exec(m);
  const n = hallado ? Number(hallado[1] ?? hallado[2] ?? hallado[3]) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Clasifica un error del SDK para reintentos y liquidación, conservando código y mensaje exactos. */
export function clasificarError(e: unknown): ErrorProveedor {
  const status = statusDe(e);
  const detalle = (e instanceof Error ? e.message : String(e)).slice(0, 4000);
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 429) {
    // Argumentos, autenticación, modelo inexistente o cuota: rechazado antes de procesar.
    return new ErrorProveedor("rechazo_previo", `HTTP ${status}`, null, status, detalle);
  }
  if (status !== null && status >= 500) return new ErrorProveedor("transitorio", `HTTP ${status}`, null, status, detalle);
  if (status === 408) return new ErrorProveedor("transitorio", "HTTP 408", null, status, detalle);
  // Errores de red sin estado: pudieron haberse procesado; se reintenta de forma acotada.
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|network/i.test(detalle)) return new ErrorProveedor("transitorio", "error_de_red", null, status, detalle);
  return new ErrorProveedor("no_reintentable", "error_desconocido", null, status, detalle);
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export class GeminiProvider implements ModelProvider {
  constructor(readonly modelo: string, private readonly cliente: ClienteGemini, private readonly cfg: Config) {}

  private prompt(s: SolicitudIdentificacion) {
    return construirPromptIdentificacion(s.idioma, this.cfg.contrato);
  }

  /** Modo de razonamiento efectivo: ajuste de la llamada o, si no hay, el configurado para el modelo. */
  private razonamiento(s: SolicitudIdentificacion): RazonamientoModo {
    return s.ajuste?.razonamiento ?? razonamientoDe(this.cfg, this.modelo).modo;
  }

  private salidaMax(s: SolicitudIdentificacion): number {
    return s.ajuste?.salida_max ?? this.cfg.tokens.salida_max;
  }

  private configuracion(s: SolicitudIdentificacion): Omit<ConfigGeneracion, "abortSignal"> {
    const modo = this.razonamiento(s);
    const base = {
      responseMimeType: "application/json",
      // Esquema sin límites de tamaño: el servicio rechaza los límites anidados por «demasiados
      // estados». Los límites se exigen al validar la respuesta (validarRespuesta).
      responseJsonSchema: observacionJsonSchemaServicio(this.cfg.contrato),
      maxOutputTokens: this.salidaMax(s),
    };
    // El razonamiento se traduce solo según el modo configurado, sin condiciones por modelo.
    if (modo.tipo === "nivel") return { ...base, thinkingConfig: { thinkingLevel: modo.nivel } };
    if (modo.tipo === "presupuesto") return { ...base, thinkingConfig: { thinkingBudget: modo.tokens } };
    return base;
  }

  describir(s: SolicitudIdentificacion): DescripcionSolicitud {
    const { responseJsonSchema, ...resto } = this.configuracion(s);
    const prompt = this.prompt(s);
    const esquema = responseJsonSchema as { properties?: Record<string, unknown> };
    return {
      api_version: API_VERSION,
      parametros: {
        metodo: "models.generateContent",
        modelo: this.modelo,
        ...resto,
        responseJsonSchema: `ObservacionModelo (${Object.keys(esquema.properties ?? {}).length} propiedades)`,
        partes: [`text (${prompt.length} caracteres)`, `inlineData ${s.imagen.mime} (${s.imagen.bytes.byteLength} bytes)`],
      },
      parametros_completos: { modelo: this.modelo, config: { ...resto, responseJsonSchema } },
      prompt,
      razonamiento_config: this.razonamiento(s),
      salida_max: this.salidaMax(s),
    };
  }

  async identificar(s: SolicitudIdentificacion): Promise<RespuestaProveedor> {
    try {
      const r = await this.cliente.models.generateContent({
        model: this.modelo,
        contents: [{ role: "user", parts: [{ text: this.prompt(s) }, { inlineData: { mimeType: s.imagen.mime, data: base64(s.imagen.bytes) } }] }],
        config: { ...this.configuracion(s), abortSignal: s.signal },
      });
      const u = r.usageMetadata;
      const uso: UsoTokens | null = u
        ? {
            tokens_entrada: u.promptTokenCount ?? null,
            // Salida facturable = candidatos + razonamiento (la tarifa de salida incluye thinking).
            tokens_salida: u.candidatesTokenCount === undefined && u.thoughtsTokenCount === undefined
              ? null
              : (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
            tokens_razonamiento: u.thoughtsTokenCount ?? null,
            por_modalidad: u.promptTokensDetails
              ? u.promptTokensDetails.map((m) => ({ modalidad: String(m.modality ?? "desconocida"), tokens: m.tokenCount ?? 0 }))
              : null,
            costo_informado_usd: null,
          }
        : null;
      const metadatos: Record<string, unknown> = {};
      const c0 = r.candidates?.[0];
      if (c0?.finishReason) metadatos.finishReason = c0.finishReason;
      if (c0?.finishMessage) metadatos.finishMessage = c0.finishMessage;
      if (r.promptFeedback?.blockReason) metadatos.blockReason = r.promptFeedback.blockReason;
      if (r.modelVersion) metadatos.modelVersion = r.modelVersion;
      if (r.responseId) metadatos.responseId = r.responseId;
      return { contenido: r.text ?? "", uso, metadatos };
    } catch (e) {
      if (s.signal.aborted) throw e;
      throw clasificarError(e);
    }
  }
}

export class GeminiDecisionAdapter implements DecisionPort {
  constructor(readonly modelo: string, private readonly cliente: ClienteGemini, private readonly cfg: Config) {}

  describir(s: SolicitudDecisionNativa): DescripcionSolicitud {
    return {
      api_version: API_VERSION,
      parametros: {
        metodo: "decisions.create",
        modelo: this.modelo,
        pregunta: s.pregunta_id,
        tipo: "choice",
        opciones: Object.keys(s.criterios),
        imagenes: s.imagenes.map((i) => `${i.mime} (${i.bytes.byteLength} bytes)`),
        resolucion: this.cfg.decision.resolucion,
        reintentos_sdk: "none",
      },
      parametros_completos: { instrucciones: s.instrucciones, criterios: s.criterios },
      prompt: s.instrucciones,
      razonamiento_config: null,
      salida_max: null,
    };
  }

  async decidir(s: SolicitudDecisionNativa): Promise<RespuestaDecisionNativa> {
    const llamada = this.cliente.decisions.create(
      {
        model: this.modelo,
        input: [
          { type: "text", text: `${s.instrucciones}\n` },
          ...s.imagenes.map((i) => ({ type: "image" as const, data: base64(i.bytes), mime_type: i.mime, resolution: this.cfg.decision.resolucion })),
        ],
        questions: { [s.pregunta_id]: { type: "choice", instructions: s.instrucciones, criteria: s.criterios } },
      },
      { retries: { strategy: "none" }, timeout_ms: this.cfg.tiempos.consulta_ms },
    );
    const abortada = new Promise<never>((_, rechazar) => {
      const f = () => rechazar(new DOMException("abortada", "AbortError"));
      if (s.signal.aborted) f();
      else s.signal.addEventListener("abort", f, { once: true });
    });
    try {
      return await Promise.race([llamada, abortada]);
    } catch (e) {
      if (s.signal.aborted) throw e;
      throw clasificarError(e);
    }
  }
}
