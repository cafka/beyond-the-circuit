function terminosNombre(valor: string): string[] {
  return valor
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .split(/[\s\-_/.,;:·]+/u)
    .filter((t) => t !== "");
}

/**
 * Nombre comercial para mostrar: fabricante + modelo sin repetir el fabricante cuando el modelo ya lo incluye
 * como prefijo (tras normalizar mayúsculas, diacríticos y separadores).
 */
export function nombreComercial(fabricante: string | null | undefined, modelo: string | null | undefined): string | null {
  const f = fabricante?.trim() ? fabricante.trim() : null;
  const m = modelo?.trim() ? modelo.trim() : null;
  if (m === null) return f;
  if (f === null) return m;
  const tf = terminosNombre(f);
  const tm = terminosNombre(m);
  const incluido = tf.length > 0 && tf.length <= tm.length && tf.every((t, i) => tm[i] === t);
  return incluido ? m : `${f} ${m}`;
}
