import { validarImagenBasica, type LimitesImagen, type ValidacionImagen } from "@btc/shared";

export type Decodificador = (blob: Blob) => Promise<{ ancho: number; alto: number } | null>;

/** Decodifica con el navegador para comprobar que la imagen es legible y obtener sus dimensiones. */
export const decodificarConNavegador: Decodificador = async (blob) => {
  if (typeof createImageBitmap !== "function") return null;
  try {
    const bmp = await createImageBitmap(blob);
    const d = { ancho: bmp.width, alto: bmp.height };
    bmp.close();
    return d;
  } catch {
    return null;
  }
};

async function leerBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolver, rechazar) => {
    const r = new FileReader();
    r.onload = () => resolver(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => rechazar(r.error);
    r.readAsArrayBuffer(blob);
  });
}

export type ValidacionLocal =
  | (Extract<ValidacionImagen, { ok: true }> & { bytes: Uint8Array })
  | Extract<ValidacionImagen, { ok: false }>;

/**
 * LocalImageValidator (Requisitos 1.4, 1.5, 2.1): determinista y sin consultar modelos.
 * Comprueba tamaño, firma del archivo (no el nombre ni el MIME declarado), decodificación y
 * resolución mínima. Una imagen que no la supera no se envía al backend.
 */
export async function validarImagenLocal(blob: Blob, limites: LimitesImagen, decodificar: Decodificador = decodificarConNavegador): Promise<ValidacionLocal> {
  if (blob.size === 0) return { ok: false, codigo: "imagen_vacia" };
  if (blob.size > limites.maxBytes) return { ok: false, codigo: "imagen_demasiado_grande" };
  const bytes = await leerBytes(blob);
  const previa = validarImagenBasica(bytes, { ancho: 1, alto: 1 }, { ...limites, minLadoMenor: 1, minLadoMayor: 1, recomendadoLadoMenor: 1, recomendadoLadoMayor: 1 });
  if (!previa.ok) return previa;
  const dimensiones = await decodificar(blob);
  const v = validarImagenBasica(bytes, dimensiones, limites);
  return v.ok ? { ...v, bytes } : v;
}
