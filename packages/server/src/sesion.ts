import type { Idioma, IdentificationResult, MotivoParcial, ObservacionRegistrada, RegistroConsulta } from "@btc/shared";
import type { FalloProveedor } from "./comparador/comparador";
import { CuentaIdentificacion } from "./presupuesto/budgetGuard";
import type { ImagenEntrada } from "./proveedores/tipos";

export interface ImagenSesion extends ImagenEntrada {
  hash: string;
  ronda: number;
  /** Dimensiones medidas en la validación (nunca se reescala). */
  ancho?: number;
  alto?: number;
  bajo_recomendado?: boolean;
}

/** Estado en memoria de una identificación (design.md D3). Las imágenes no se escriben en disco. */
export interface Sesion {
  id: string;
  idioma: Idioma;
  escenario?: string;
  creada_ms: number;
  ultimo_acceso_ms: number;
  imagenes: ImagenSesion[];
  bytes: number;
  ronda: number;
  observaciones: ObservacionRegistrada[];
  fallos: FalloProveedor[];
  consultas: RegistroConsulta[];
  cuenta: CuentaIdentificacion;
  reintentos_usados: number;
  motivos: Set<MotivoParcial>;
  resultado: IdentificationResult | null;
  en_curso: boolean;
}

export function crearSesion(p: {
  id: string;
  idioma: Idioma;
  escenario?: string;
  ahora_ms: number;
  max_usd: number;
  max_inferencias: number;
}): Sesion {
  return {
    id: p.id,
    idioma: p.idioma,
    ...(p.escenario ? { escenario: p.escenario } : {}),
    creada_ms: p.ahora_ms,
    ultimo_acceso_ms: p.ahora_ms,
    imagenes: [],
    bytes: 0,
    ronda: 0,
    observaciones: [],
    fallos: [],
    consultas: [],
    cuenta: new CuentaIdentificacion(p.max_usd, p.max_inferencias),
    reintentos_usados: 0,
    motivos: new Set(),
    resultado: null,
    en_curso: false,
  };
}
