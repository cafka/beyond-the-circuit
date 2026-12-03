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
