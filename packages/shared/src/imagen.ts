export type FormatoImagen = "image/jpeg" | "image/png" | "image/webp";

/** Detecta el formato por firma de bytes ("magic bytes"), sin confiar en el nombre ni en el MIME declarado. */
export function detectarFormato(bytes: Uint8Array): FormatoImagen | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export type CodigoImagenInvalida =
  | "formato_no_admitido"
  | "imagen_demasiado_grande"
  | "imagen_vacia"
  | "no_decodificable"
  | "resolucion_insuficiente";

/**
 * Límites por lado, independientes de la orientación: «lado menor» y «lado mayor» de la imagen.
 * El mínimo es obligatorio; el recomendado solo genera una advertencia.
 */
export interface LimitesImagen {
  formatos: readonly string[];
  maxBytes: number;
  minLadoMenor: number;
  minLadoMayor: number;
  recomendadoLadoMenor: number;
  recomendadoLadoMayor: number;
}

export const LIMITES_IMAGEN_POR_DEFECTO: LimitesImagen = {
  formatos: ["image/jpeg", "image/png", "image/webp"],
  maxBytes: 8 * 1024 * 1024,
  // Valores validados con pruebas reales: imágenes de 261 × 575, 300 × 300 y 500 × 209 se identificaron bien.
  minLadoMenor: 128,
  minLadoMayor: 128,
  recomendadoLadoMenor: 480,
  recomendadoLadoMayor: 640,
};

export type ValidacionImagen =
  | { ok: true; formato: FormatoImagen; ancho: number; alto: number; bajo_recomendado: boolean }
  | { ok: false; codigo: CodigoImagenInvalida };

/**
 * Validación determinista compartida (cliente y servidor). Las dimensiones las aporta
 * quien llama: el navegador las obtiene al decodificar, el servidor las lee de la cabecera.
 * Se acepta cualquier orientación. La imagen nunca se reescala: solo se mide.
 */
export function validarImagenBasica(
  bytes: Uint8Array,
  dimensiones: { ancho: number; alto: number } | null,
  limites: LimitesImagen = LIMITES_IMAGEN_POR_DEFECTO,
): ValidacionImagen {
  if (bytes.length === 0) return { ok: false, codigo: "imagen_vacia" };
  if (bytes.length > limites.maxBytes) return { ok: false, codigo: "imagen_demasiado_grande" };
  const formato = detectarFormato(bytes);
  if (!formato || !limites.formatos.includes(formato)) return { ok: false, codigo: "formato_no_admitido" };
  if (!dimensiones || !(dimensiones.ancho > 0) || !(dimensiones.alto > 0)) {
    return { ok: false, codigo: "no_decodificable" };
  }
  const mayor = Math.max(dimensiones.ancho, dimensiones.alto);
  const menor = Math.min(dimensiones.ancho, dimensiones.alto);
  if (mayor < limites.minLadoMayor || menor < limites.minLadoMenor) return { ok: false, codigo: "resolucion_insuficiente" };
  const bajo_recomendado = mayor < limites.recomendadoLadoMayor || menor < limites.recomendadoLadoMenor;
  return { ok: true, formato, ancho: dimensiones.ancho, alto: dimensiones.alto, bajo_recomendado };
}
