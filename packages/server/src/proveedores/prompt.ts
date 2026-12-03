import { SCHEMA_VERSION, TIPOS_ADVERTENCIA_IMAGEN, type Idioma, type LimitesContrato } from "@btc/shared";

const NOMBRE_IDIOMA: Record<Idioma, string> = { es: "Spanish", en: "English" };

/**
 * Prompt de identificación para UNA fotografía (design.md §5, §7).
 * - No recibe identidades ni observaciones previas: cada foto se analiza de forma independiente.
 * - No pide narración, Markdown ni razonamientos, ni ninguna autoevaluación numérica.
 * - Los textos libres se redactan en el idioma elegido; nombres, códigos e identificadores se
 *   transcriben literalmente, sin traducir.
 * - Las advertencias de calidad de imagen se piden en la misma consulta (sin inferencia aparte).
 */
export function construirPromptIdentificacion(idioma: Idioma, limites: LimitesContrato): string {
  return [
    "You analyze ONE photograph that may show an electronic circuit board.",
    "Return only one JSON object that matches the provided response schema. No prose, no Markdown.",
    `Set schema_version to "${SCHEMA_VERSION}".`,
    "presencia_de_placa: true if an electronic board is visible, false if none is visible, null if you cannot tell.",
    "fabricante, familia, modelo_comercial, variante_fisica, sku, revision_hardware: report only what the image supports.",
    "Use null for anything unknown or not visible. Never guess identifiers, revisions or SKUs.",
    "Transcribe manufacturer names, model names, part numbers, codes and silkscreen text exactly as printed. Do not translate them.",
    "accesorios_visibles: accessories or attachments seen (heatsink, fan, case, cables, shields).",
    "evidencia_visual: short observable features that support the identification, with their location.",
    "datos_dudosos: attributes you cannot state with certainty, with the affected attribute or null.",
    "componentes_dudosos: components you cannot identify with certainty.",
    "contradicciones: features in the image that conflict with each other, with the affected attribute or null.",
    `advertencias_imagen: image quality problems that limit the analysis, using only these types: ${TIPOS_ADVERTENCIA_IMAGEN.join(", ")}.`,
    "Areas hidden by heatsinks, fans or accessories are normal: report them as unknown, do not infer what is underneath.",
    `Keep every string under ${limites.maxCadena} characters and every list under ${limites.maxLista} items, keeping the most decisive evidence.`,
    `Write the free-text fields (rasgo, ubicacion, descripcion, componentes_dudosos) in ${NOMBRE_IDIOMA[idioma]}.`,
  ].join("\n");
}
