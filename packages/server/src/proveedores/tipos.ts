import type { Idioma, RazonamientoConfig } from "@btc/shared";

/** Uso informado por el proveedor (null si no lo informa). */
export interface UsoTokens {
  tokens_entrada: number | null;
  /** Tokens de salida facturables, incluidos los de razonamiento. */
  tokens_salida: number | null;
  /** Parte de `tokens_salida` que corresponde a razonamiento, si el proveedor la informa. */
  tokens_razonamiento?: number | null;
  por_modalidad: { modalidad: string; tokens: number }[] | null;
  /** Costo explícito informado por el proveedor, si lo informa. */
  costo_informado_usd: number | null;
}

export interface ImagenEntrada {
  id: string;
  bytes: Uint8Array;
  mime: string;
}

export interface SolicitudIdentificacion {
  imagen: ImagenEntrada;
  idioma: Idioma;
  signal: AbortSignal;
  /** Solo lo usan los proveedores simulados para elegir un escenario; los reales lo ignoran. */
  escenario?: string;
  ronda: number;
  /** Ajuste puntual de esta llamada (p. ej. reintento por truncamiento); lo aplica el proveedor real. */
  ajuste?: AjusteSolicitud;
}

/** Modo de razonamiento de una solicitud (mismo formato que se registra). */
export type RazonamientoModo = RazonamientoConfig;

export interface AjusteSolicitud {
  razonamiento?: RazonamientoModo;
  salida_max?: number;
}

/** Respuesta cruda: el contenido aún no está validado contra el esquema. */
export interface RespuestaProveedor {
  contenido: unknown;
  uso: UsoTokens | null;
  /** Metadatos de diagnóstico del proveedor (motivo de finalización, bloqueo, versión del modelo). */
  metadatos?: Record<string, unknown>;
}

/** Descripción de la solicitud para el registro: sin credenciales ni bytes de imagen. */
export interface DescripcionSolicitud {
  api_version: string;
  /** Resumen de parámetros (siempre registrado). */
  parametros: Record<string, unknown>;
  /** Parámetros completos, incluido el esquema (solo modo diagnóstico). */
  parametros_completos?: Record<string, unknown>;
  /** Prompt completo (solo modo diagnóstico). */
  prompt?: string;
  /** Razonamiento enviado (null si no aplica). Si se omite, no se informa. */
  razonamiento_config?: RazonamientoConfig | null;
  /** Límite de tokens de salida enviado (null si no aplica). */
  salida_max?: number | null;
}

/**
 * Clasificación de errores de proveedor, para reintentos y liquidación (§9.4, §9.5):
 * - transitorio: se puede reintentar; se asume procesado (no gratuito).
 * - rechazo_previo: rechazado antes de procesar (argumentos, autenticación, cuota) y sin usage.
 * - no_reintentable: error definitivo que pudo haberse procesado.
 */
export class ErrorProveedor extends Error {
  constructor(
    readonly clase: "transitorio" | "rechazo_previo" | "no_reintentable",
    mensaje: string,
    readonly uso: UsoTokens | null = null,
    /** Código HTTP devuelto por el servicio, si lo hubo. */
    readonly http_status: number | null = null,
    /** Mensaje exacto del servicio (se sanea antes de registrarlo). */
    readonly detalle: string | null = null,
  ) {
    super(mensaje);
    this.name = "ErrorProveedor";
  }
}

/** Puerto común de los modelos principales (Requisito 8.1). */
export interface ModelProvider {
  readonly modelo: string;
  identificar(s: SolicitudIdentificacion): Promise<RespuestaProveedor>;
  /** Opcional: describe la solicitud que se enviaría, para el registro. No realiza llamadas. */
  describir?(s: SolicitudIdentificacion): DescripcionSolicitud;
}

/** Respuesta nativa de una pregunta `choice` de la Decisions API (forma verificada en T0-a). */
export interface RespuestaDecisionNativa {
  answers?: Record<string, { type: string; choice?: string; confidence?: number; probabilities?: Record<string, number> }>;
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    input_tokens_by_modality?: { modality?: string; tokens?: number }[];
  };
}

export interface SolicitudDecisionNativa {
  imagenes: ImagenEntrada[];
  instrucciones: string;
  criterios: Record<string, string>;
  pregunta_id: string;
  signal: AbortSignal;
  escenario?: string;
}

/** Puerto del arbitraje: devuelve la respuesta nativa, que normaliza el adaptador. */
export interface DecisionPort {
  readonly modelo: string;
  decidir(s: SolicitudDecisionNativa): Promise<RespuestaDecisionNativa>;
  describir?(s: SolicitudDecisionNativa): DescripcionSolicitud;
}
