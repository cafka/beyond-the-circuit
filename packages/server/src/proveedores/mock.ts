import { SCHEMA_VERSION, type ObservacionModelo } from "@btc/shared";
import {
  ErrorProveedor,
  type DecisionPort,
  type DescripcionSolicitud,
  type ModelProvider,
  type RespuestaDecisionNativa,
  type RespuestaProveedor,
  type SolicitudDecisionNativa,
  type SolicitudIdentificacion,
  type UsoTokens,
} from "./tipos";

/** Observación completa a partir de valores parciales (todo lo no indicado es null o vacío). */
export function obs(p: Partial<ObservacionModelo> = {}): ObservacionModelo {
  return {
    schema_version: SCHEMA_VERSION,
    presencia_de_placa: true,
    fabricante: null,
    familia: null,
    modelo_comercial: null,
    variante_fisica: null,
    sku: null,
    revision_hardware: null,
    accesorios_visibles: [],
    evidencia_visual: [],
    datos_dudosos: [],
    componentes_dudosos: [],
    contradicciones: [],
    advertencias_imagen: [],
    ...p,
  };
}

export const USO_SIMULADO: UsoTokens = { tokens_entrada: 1800, tokens_salida: 300, por_modalidad: null, costo_informado_usd: null };

export const SALIDA_MAX_SIMULADA = 2048;

export type Fixture =
  | { tipo: "ok"; observacion: ObservacionModelo; uso?: UsoTokens | null }
  | { tipo: "crudo"; contenido: unknown; uso?: UsoTokens | null; metadatos?: Record<string, unknown> }
  | { tipo: "error"; clase: ErrorProveedor["clase"]; uso?: UsoTokens | null }
  | { tipo: "colgado" };

export type ResolverFixture = (s: SolicitudIdentificacion, intento: number) => Fixture;

/**
 * Proveedor simulado y determinista (Requisito 8.3). El resolver elige la respuesta según la
 * solicitud (imagen, escenario, ronda) y el número de intento.
 */
export class MockProvider implements ModelProvider {
  readonly llamadas: SolicitudIdentificacion[] = [];
  private intentos = new Map<string, number>();

  constructor(
    readonly modelo: string,
    private readonly resolver: ResolverFixture,
    private readonly salidaMaxBase: number = SALIDA_MAX_SIMULADA,
  ) {}

  /** Descripción determinista y sin red: parámetros fijos (más el ajuste de la llamada), para que la huella sea reproducible. */
  describir(s: SolicitudIdentificacion): DescripcionSolicitud {
    return {
      api_version: "simulado",
      parametros: {},
      razonamiento_config: s.ajuste?.razonamiento ?? null,
      salida_max: s.ajuste?.salida_max ?? this.salidaMaxBase,
    };
  }

  async identificar(s: SolicitudIdentificacion): Promise<RespuestaProveedor> {
    this.llamadas.push(s);
    const intento = (this.intentos.get(s.imagen.id) ?? 0) + 1;
    this.intentos.set(s.imagen.id, intento);
    const f = this.resolver(s, intento);
    await Promise.resolve();
    switch (f.tipo) {
      case "ok":
        return { contenido: JSON.parse(JSON.stringify(f.observacion)), uso: f.uso === undefined ? USO_SIMULADO : f.uso };
      case "crudo":
        return { contenido: f.contenido, uso: f.uso === undefined ? USO_SIMULADO : f.uso, ...(f.metadatos ? { metadatos: f.metadatos } : {}) };
      case "error":
        throw new ErrorProveedor(f.clase, `error simulado (${f.clase})`, f.uso ?? null);
      case "colgado":
        return new Promise<RespuestaProveedor>((_, rechazar) => {
          const abortar = () => rechazar(new DOMException("abortada", "AbortError"));
          if (s.signal.aborted) abortar();
          else s.signal.addEventListener("abort", abortar, { once: true });
        });
    }
  }
}

export type ResolverDecision = (s: SolicitudDecisionNativa) =>
  | { tipo: "elegir"; clave: string }
  | { tipo: "empate"; claves: string[] }
  | { tipo: "crudo"; respuesta: RespuestaDecisionNativa }
  | { tipo: "error"; clase: ErrorProveedor["clase"] };

/**
 * Decision simulada con la forma nativa verificada. Ante un empate exacto reproduce la regla
 * documentada de la API: gana la primera clave en orden alfabético (bytes UTF-8).
 */
export class MockDecision implements DecisionPort {
  readonly llamadas: SolicitudDecisionNativa[] = [];
  constructor(readonly modelo: string, private readonly resolver: ResolverDecision) {}

  async decidir(s: SolicitudDecisionNativa): Promise<RespuestaDecisionNativa> {
    this.llamadas.push(s);
    await Promise.resolve();
    const r = this.resolver(s);
    const claves = Object.keys(s.criterios);
    const usage = { total_input_tokens: 900 + 300 * s.imagenes.length, total_output_tokens: 0 };
    const responder = (choice: string, probs: Record<string, number>): RespuestaDecisionNativa => ({
      answers: { [s.pregunta_id]: { type: "choice", choice, confidence: probs[choice] ?? 0, probabilities: probs } },
      usage,
    });
    switch (r.tipo) {
      case "elegir": {
        const probs = Object.fromEntries(claves.map((k) => [k, k === r.clave ? 0.9 : 0.1 / Math.max(1, claves.length - 1)]));
        return responder(r.clave, probs);
      }
      case "empate": {
        const p = 1 / r.claves.length;
        const probs = Object.fromEntries(claves.map((k) => [k, r.claves.includes(k) ? p : 0]));
        const ganadora = [...r.claves].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))[0]!;
        return responder(ganadora, probs);
      }
      case "crudo":
        return r.respuesta;
      case "error":
        throw new ErrorProveedor(r.clase, `error simulado (${r.clase})`);
    }
  }
}
