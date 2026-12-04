/**
 * Comparación genérica de dos valores (design.md §6.2). Sin listas de alias por placa.
 *
 * - `igual`: solo difieren en mayúsculas, diacríticos, espaciado o separadores.
 * - `posible_equivalencia`: mismos términos en otro orden, o los términos de uno son un
 *   subconjunto estricto de los del otro. No es equivalencia confirmada ni contradicción.
 * - `distinto`: cualquier otra diferencia.
 *
 * La normalización nunca elimina números, letras sueltas, sufijos ni términos de variante.
 */
export type ResultadoComparacionValor = "igual" | "posible_equivalencia" | "distinto";

const SEPARADORES = /[\s\-_/.,;:·]+/gu;

/** Texto normalizado en términos, separados por un espacio. */
export function normalizar(valor: string): string {
  return valor
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .normalize("NFC")
    .replace(SEPARADORES, " ")
    .trim();
}

/** Forma compacta: sin separadores. Dos valores con la misma forma compacta son `igual`. */
export function compactar(valor: string): string {
  return normalizar(valor).replace(/ /g, "");
}

export function terminos(valor: string): string[] {
  const n = normalizar(valor);
  return n === "" ? [] : n.split(" ");
}

/**
 * Términos del modelo sin el nombre del fabricante (o un alias conocido) como prefijo.
 * Solo se quita un prefijo completo y nunca si no quedaría nada; sufijos, revisiones y variantes se conservan.
 */
export function terminosSinFabricante(modelo: string, fabricantes: readonly string[]): string[] {
  const t = terminos(modelo);
  let mejor = 0;
  for (const f of fabricantes) {
    const tf = terminos(f);
    if (tf.length > mejor && tf.length < t.length && tf.every((x, i) => t[i] === x)) mejor = tf.length;
  }
  return t.slice(mejor);
}

/** Clave comparable de un modelo comercial independiente del prefijo de fabricante. */
export function compactarModelo(modelo: string, fabricantes: readonly string[]): string {
  return terminosSinFabricante(modelo, fabricantes).join("");
}

/** Entre dos grafías equivalentes, la que conserva más términos (la calificada por fabricante). */
export function grafiaMasCompleta(a: string, b: string): string {
  return terminos(b).length > terminos(a).length ? b : a;
}

export function compararValores(a: string, b: string): ResultadoComparacionValor {
  if (compactar(a) === compactar(b)) return "igual";
  const ta = terminos(a);
  const tb = terminos(b);
  const sa = [...ta].sort().join(" ");
  const sb = [...tb].sort().join(" ");
  if (sa === sb) return "posible_equivalencia";
  const setA = new Set(ta);
  const setB = new Set(tb);
  const subconjunto = (x: Set<string>, y: Set<string>) => x.size < y.size && [...x].every((t) => y.has(t));
  if (setA.size > 0 && setB.size > 0 && (subconjunto(setA, setB) || subconjunto(setB, setA))) {
    return "posible_equivalencia";
  }
  return "distinto";
}
