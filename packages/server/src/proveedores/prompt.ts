import { SCHEMA_VERSION, TIPOS_ADVERTENCIA_IMAGEN, type Idioma, type LimitesContrato } from "@btc/shared";

const NOMBRE_IDIOMA: Record<Idioma, string> = { es: "Spanish", en: "English" };

/**
 * Prompt de identificación para UNA fotografía (design.md §5, §7).
 * - No recibe identidades ni observaciones de otras fotografías: cada foto se analiza de forma independiente.
 * - No pide narración, Markdown ni autoevaluación numérica.
 * - Separa dos tareas: TRANSCRIBIR literalmente lo que está impreso e INFERIR la identidad comercial
 *   a partir de la evidencia visual, aunque su nombre no figure en la placa.
 * - Los textos libres se redactan en el idioma elegido; nombres, códigos e identificadores se
 *   transcriben literalmente, sin traducir.
 * - Las advertencias de calidad de imagen se piden en la misma consulta (sin inferencia aparte).
 * - Sin catálogos de excepciones por fabricante o placa.
 */
export function construirPromptIdentificacion(idioma: Idioma, limites: LimitesContrato): string {
  return [
    "You analyze ONE photograph that may show an electronic circuit board.",
    "Return only one JSON object that matches the provided response schema. No prose, no Markdown.",
    `Set schema_version to "${SCHEMA_VERSION}".`,
    "presencia_de_placa: true if an electronic board is visible, false if none is visible, null if you cannot tell.",
    "",
    "TASK 1 - TRANSCRIPTION (literal). Only what is physically printed, silkscreened or engraved in the photo.",
    "Transcribe manufacturer names, model names, part numbers, codes and silkscreen text exactly as printed. Do not translate them.",
    "sku and revision_hardware must come from visible text only. Never invent or complete an SKU, a revision, a part number or any code. Use null if it is not visible.",
    "Write the printed text you relied on in evidencia_visual, quoting it.",
    "",
    "TASK 2 - IDENTITY (inference). Decide which commercial product the board is, using the visual evidence: printed text if present, and also layout, connectors, chip markings, shape and other distinctive features.",
    "You may propose a reasonable modelo_comercial even when its name is NOT printed on the board. In that case say so: add an evidencia_visual entry that starts with \"Inferred:\" and names the features you used, and add a datos_dudosos entry for modelo_comercial that gives the basis.",
    "If the evidence is not enough to propose a model, use null for modelo_comercial instead of guessing.",
    "fabricante and familia may also be inferred the same way. familia is a classification (product line or series): report it at the level the evidence supports, and do not copy the model name into it.",
    "variante_fisica: physical variant visible in the photo (for example with or without soldered pins). Use null if unsure.",
    "",
    "Do not mix the two tasks: printed text is evidence, a proposed identity is an inference. Never present an inferred name as if it were printed.",
    "accesorios_visibles: accessories or add-ons attached to the board (heatsink, fan, case, cables, shields, daughter boards). List them ONLY here, never in evidencia_visual or componentes_dudosos.",
    "evidencia_visual: short observable features of the board itself, with their location.",
    "datos_dudosos: attributes you cannot state with certainty, with the affected attribute or null.",
    "componentes_dudosos: components of the board itself that you cannot identify.",
    "contradicciones: features in the image that conflict with each other, with the affected attribute or null. A different level of detail or naming for the same product is not a contradiction.",
    `advertencias_imagen: image quality problems that limit the analysis, using only these types: ${TIPOS_ADVERTENCIA_IMAGEN.join(", ")}.`,
    "Areas hidden by heatsinks, fans or accessories are normal: report them as unknown, do not infer what is underneath.",
    `Keep every string under ${limites.maxCadena} characters and every list under ${limites.maxLista} items, keeping the most decisive evidence.`,
    `Write the free-text fields (rasgo, ubicacion, descripcion, componentes_dudosos) in ${NOMBRE_IDIOMA[idioma]}. Names, codes and identifiers stay as printed.`,
  ].join("\n");
}
