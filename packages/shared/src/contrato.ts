import { z } from "zod";

/** Versión del formato de los contratos JSON de esta Spec. */
export const SCHEMA_VERSION = "1.0";

export const IDIOMAS = ["es", "en"] as const;
export type Idioma = (typeof IDIOMAS)[number];

export const ATRIBUTOS_CONTRATO = [
  "fabricante",
  "familia",
  "modelo_comercial",
  "variante_fisica",
  "sku",
  "revision_hardware",
  "presencia_de_placa",
  "accesorios_visibles",
  "componentes",
] as const;
export const AtributoContratoSchema = z.enum(ATRIBUTOS_CONTRATO);
export type AtributoContrato = z.infer<typeof AtributoContratoSchema>;

export const ATRIBUTOS_IDENTIDAD = ["fabricante", "familia", "modelo_comercial", "variante_fisica"] as const;
export const ATRIBUTOS_REFINAMIENTO = ["sku", "revision_hardware"] as const;
export type AtributoIdentidad = (typeof ATRIBUTOS_IDENTIDAD)[number];
export type AtributoRefinamiento = (typeof ATRIBUTOS_REFINAMIENTO)[number];
export type AtributoComparable = AtributoIdentidad | AtributoRefinamiento;

export const TIPOS_ADVERTENCIA_IMAGEN = [
  "desenfoque",
  "perspectiva_extrema",
  "iluminacion_deficiente",
  "obstruccion",
  "reflejos",
  "baja_resolucion",
  "otro",
] as const;
export const TipoAdvertenciaImagenSchema = z.enum(TIPOS_ADVERTENCIA_IMAGEN);
export type TipoAdvertenciaImagen = z.infer<typeof TipoAdvertenciaImagenSchema>;

export interface LimitesContrato {
  maxCadena: number;
  maxLista: number;
}
export const LIMITES_CONTRATO_POR_DEFECTO: LimitesContrato = { maxCadena: 200, maxLista: 20 };

/**
 * Esquema de la observación que devuelve cada modelo principal para UNA fotografía.
 * No incluye ningún campo de confianza autodeclarada. Los desconocidos son `null`.
 * Es estricto: cualquier campo no previsto (por ejemplo `confianza`) se rechaza.
 */
export function crearObservacionSchema(limites: LimitesContrato = LIMITES_CONTRATO_POR_DEFECTO) {
  const cadena = z.string().max(limites.maxCadena);
  const cadenaNull = cadena.nullable();
  const lista = <T extends z.ZodType>(item: T) => z.array(item).max(limites.maxLista);
  return z.strictObject({
    schema_version: z.string(),
    presencia_de_placa: z.boolean().nullable(),
    fabricante: cadenaNull,
    familia: cadenaNull,
    modelo_comercial: cadenaNull,
    variante_fisica: cadenaNull,
    sku: cadenaNull,
    revision_hardware: cadenaNull,
    accesorios_visibles: lista(cadena),
    evidencia_visual: lista(z.strictObject({ rasgo: cadena, ubicacion: cadenaNull })),
    datos_dudosos: lista(z.strictObject({ atributo: AtributoContratoSchema.nullable(), descripcion: cadena })),
    componentes_dudosos: lista(cadena),
    contradicciones: lista(z.strictObject({ atributo: AtributoContratoSchema.nullable(), descripcion: cadena })),
    advertencias_imagen: lista(z.strictObject({ tipo: TipoAdvertenciaImagenSchema, descripcion: cadena })),
  });
}

export const ObservacionModeloSchema = crearObservacionSchema();
export type ObservacionModelo = z.infer<typeof ObservacionModeloSchema>;

/** JSON Schema completo del contrato, generado desde el esquema Zod (fuente única). */
export function observacionJsonSchema(limites: LimitesContrato = LIMITES_CONTRATO_POR_DEFECTO) {
  return z.toJSONSchema(crearObservacionSchema(limites), { io: "output" });
}

/**
 * Palabras clave que se quitan del esquema enviado al servicio de generación.
 * La decodificación restringida convierte los límites de tamaño en una máquina de estados que
 * crece con cada cadena y lista acotada; el servicio rechaza el esquema por «demasiados estados»
 * (HTTP 400 INVALID_ARGUMENT). Los límites siguen aplicándose al validar la respuesta.
 */
const PALABRAS_SOLO_VALIDACION = new Set(["$schema", "maxLength", "minLength", "maxItems", "minItems", "pattern", "format", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);

export function simplificarEsquemaParaServicio(esquema: unknown): unknown {
  if (Array.isArray(esquema)) return esquema.map(simplificarEsquemaParaServicio);
  if (esquema && typeof esquema === "object") {
    const salida: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(esquema as Record<string, unknown>)) {
      if (PALABRAS_SOLO_VALIDACION.has(k)) continue;
      // `properties` es un mapa de nombres de campo: sus claves nunca se filtran.
      salida[k] =
        k === "properties" && v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([p, s]) => [p, simplificarEsquemaParaServicio(s)]))
          : simplificarEsquemaParaServicio(v);
    }
    return salida;
  }
  return esquema;
}

/**
 * Esquema para Structured Outputs: misma estructura, tipos, enumeraciones, campos obligatorios y
 * `additionalProperties: false` que el contrato, sin los límites de tamaño (ver arriba).
 */
export function observacionJsonSchemaServicio(limites: LimitesContrato = LIMITES_CONTRATO_POR_DEFECTO) {
  return simplificarEsquemaParaServicio(observacionJsonSchema(limites)) as Record<string, unknown>;
}

export const EstadoIdentificacionSchema = z.enum([
  "imagen_invalida",
  "sin_placa",
  "presencia_indeterminada",
  "placa_desconocida",
  "ambigua",
  "provisional",
  "candidata_consistente",
]);
export type EstadoIdentificacion = z.infer<typeof EstadoIdentificacionSchema>;

export const ProcedenciaSchema = z.strictObject({
  valor: z.string(),
  modelo: z.string(),
  imagen_id: z.string(),
  ronda: z.number().int(),
});
export type Procedencia = z.infer<typeof ProcedenciaSchema>;

export const ObservacionRegistradaSchema = z.strictObject({
  imagen_id: z.string(),
  modelo: z.string(),
  ronda: z.number().int(),
  observacion: ObservacionModeloSchema,
});
export type ObservacionRegistrada = z.infer<typeof ObservacionRegistradaSchema>;

export const AtributosCandidatoSchema = z.strictObject({
  fabricante: z.string().nullable(),
  familia: z.string().nullable(),
  modelo_comercial: z.string().nullable(),
  variante_fisica: z.string().nullable(),
  sku: z.string().nullable(),
  revision_hardware: z.string().nullable(),
});
export type AtributosCandidato = z.infer<typeof AtributosCandidatoSchema>;

export const CandidatoSchema = z.strictObject({
  id: z.string(),
  atributos: AtributosCandidatoSchema,
  origen: z.literal("afirmada_por_modelo"),
  fuentes: z.array(ProcedenciaSchema),
});
export type Candidato = z.infer<typeof CandidatoSchema>;

export const ContradiccionSchema = z.strictObject({
  id: z.string(),
  /** null solo en contradicciones declaradas por un modelo sin atributo asociado. */
  atributo: AtributoContratoSchema.nullable(),
  tipo: z.enum(["entre_modelos", "entre_imagenes", "declarada_por_modelo", "con_evidencia_verificable"]),
  valores: z.array(ProcedenciaSchema),
  nivel: z.enum(["identidad", "refinamiento", "presencia", "otro"]),
  estado: z.enum(["pendiente", "arbitrada"]),
});
export type Contradiccion = z.infer<typeof ContradiccionSchema>;

export const HallazgoSchema = z.strictObject({
  tipo: z.enum(["equivalencia_no_demostrada", "complemento", "advertencia", "diferencia_de_clasificacion"]),
  atributo: AtributoContratoSchema,
  valores: z.array(ProcedenciaSchema),
});
export type Hallazgo = z.infer<typeof HallazgoSchema>;

export const ProcedenciaModeloSchema = z.strictObject({ modelo: z.string(), imagen_id: z.string() });
export type ProcedenciaModelo = z.infer<typeof ProcedenciaModeloSchema>;

/** Evidencia visual afirmada por uno o más modelos: las coincidentes se agrupan conservando cada procedencia. */
export const EvidenciaAfirmadaSchema = z.strictObject({
  rasgo: z.string(),
  ubicacion: z.string().nullable(),
  procedencias: z.array(ProcedenciaModeloSchema).min(1),
  origen: z.literal("afirmada_por_modelo"),
});
export type EvidenciaAfirmada = z.infer<typeof EvidenciaAfirmadaSchema>;

/** Accesorio añadido (disipador, ventilador, carcasa, cables...): no es un componente propio de la placa. */
export const AccesorioAgrupadoSchema = z.strictObject({
  nombre: z.string(),
  procedencias: z.array(ProcedenciaModeloSchema).min(1),
});
export type AccesorioAgrupado = z.infer<typeof AccesorioAgrupadoSchema>;

export const AdvertenciaImagenSchema = z.strictObject({
  imagen_id: z.string(),
  modelo: z.string(),
  tipo: TipoAdvertenciaImagenSchema,
  descripcion: z.string(),
});
export type AdvertenciaImagen = z.infer<typeof AdvertenciaImagenSchema>;

export const AdvertenciaValidacionSchema = z.strictObject({
  imagen_id: z.string(),
  codigo: z.literal("resolucion_bajo_recomendada"),
  ancho: z.number().int(),
  alto: z.number().int(),
});
export type AdvertenciaValidacion = z.infer<typeof AdvertenciaValidacionSchema>;

export const EvidenciaSolicitadaSchema = z.strictObject({
  codigo: z.enum(["foto_completa_cenital", "serigrafia_modelo_fabricante", "zona_atributo"]),
  atributo: AtributoContratoSchema.nullable(),
});
export type EvidenciaSolicitada = z.infer<typeof EvidenciaSolicitadaSchema>;

/** Configuración de razonamiento enviada al modelo (lo enviado, no lo observado). */
export const RazonamientoConfigSchema = z.discriminatedUnion("tipo", [
  z.strictObject({ tipo: z.literal("presupuesto"), tokens: z.number() }),
  z.strictObject({ tipo: z.literal("nivel"), nivel: z.string() }),
  z.strictObject({ tipo: z.literal("omitir") }),
]);
export type RazonamientoConfig = z.infer<typeof RazonamientoConfigSchema>;

export const RegistroConsultaSchema = z.strictObject({
  modelo: z.string(),
  tipo: z.enum(["identificacion", "decision"]),
  imagen_ids: z.array(z.string()),
  ronda: z.number().int(),
  reintento: z.number().int(),
  inicio: z.string(),
  duracion_ms: z.number(),
  tokens_entrada: z.number().nullable(),
  tokens_salida: z.number().nullable(),
  /** Parte de tokens_salida correspondiente a razonamiento, si el proveedor la informa. */
  tokens_razonamiento: z.number().nullable().optional(),
  /** Motivo de finalización informado por el modelo (por ejemplo STOP o MAX_TOKENS). */
  finish_reason: z.string().nullable().optional(),
  /** true si la solicitud pudo facturarse; false si se rechazó antes de procesarse (solicitud solo intentada). */
  facturada: z.boolean().optional(),
  /** Razonamiento enviado en la solicitud; null si no aplica. Opcional: los registros anteriores no lo traen. */
  razonamiento_config: RazonamientoConfigSchema.nullable().optional(),
  /** maxOutputTokens enviado; null si no aplica. */
  salida_max: z.number().nullable().optional(),
  /** Hash corto (sha256) de modelo, razonamiento, salida_max y prompt. */
  huella_parametros: z.string().nullable().optional(),
  tokens_por_modalidad: z.array(z.strictObject({ modalidad: z.string(), tokens: z.number() })).nullable(),
  costo_estimado_usd: z.number(),
  costo_calculado_con_usage_usd: z.number().nullable(),
  costo_informado_usd: z.number().nullable(),
  resultado: z.enum(["ok", "esquema_invalido", "error", "tiempo_agotado", "cancelada", "omitida_por_presupuesto"]),
  /** Subtipo del resultado (p. ej. esquema_invalido por truncamiento). Opcional: los registros anteriores no lo traen. */
  motivo: z.enum(["respuesta_truncada"]).optional(),
});
export type RegistroConsulta = z.infer<typeof RegistroConsultaSchema>;

export const MotivoParcialSchema = z.enum(["presupuesto_agotado", "proveedor_fallido", "tiempo_agotado", "arbitraje_no_disponible"]);
export type MotivoParcial = z.infer<typeof MotivoParcialSchema>;

export const IdentificationResultSchema = z.strictObject({
  schema_version: z.string(),
  id: z.string(),
  ronda: z.number().int(),
  rondas_maximas: z.number().int(),
  rondas_agotadas: z.boolean(),
  idioma: z.enum(IDIOMAS),
  estado: EstadoIdentificacionSchema,
  motivos_parciales: z.array(MotivoParcialSchema),
  identidad: AtributosCandidatoSchema.nullable(),
  candidatos: z.array(CandidatoSchema),
  candidatos_descartados: z.array(z.strictObject({ candidato: CandidatoSchema, motivo: z.string() })),
  observaciones: z.array(ObservacionRegistradaSchema),
  evidencias: z.array(EvidenciaAfirmadaSchema),
  accesorios: z.array(AccesorioAgrupadoSchema),
  /**
   * true si fotografías distintas de la misma identificación tienen identidades incompatibles entre sí:
   * puede tratarse de placas diferentes. No se arbitra ni se descarta ninguna identidad.
   */
  posible_cambio_de_placa: z.boolean(),
  datos_pendientes: z.array(z.string()),
  hallazgos: z.array(HallazgoSchema),
  contradicciones: z.array(ContradiccionSchema),
  arbitraje: z.strictObject({ seleccion: z.string() }).nullable(),
  advertencias_imagen: z.array(AdvertenciaImagenSchema),
  /** Advertencias de la validación local determinista (no provienen de los modelos). */
  advertencias_validacion: z.array(AdvertenciaValidacionSchema),
  evidencia_solicitada: EvidenciaSolicitadaSchema.nullable(),
  consultas: z.array(RegistroConsultaSchema),
});
export type IdentificationResult = z.infer<typeof IdentificationResultSchema>;

/**
 * Un candidato razonable para continuar al catálogo: consistente, o provisional con fabricante y modelo
 * propuestos, sin posible cambio de placa ni contradicciones de identidad pendientes.
 */
export function identificacionApta(r: IdentificationResult): boolean {
  const id = r.identidad;
  if (id === null || !id.modelo_comercial) return false;
  if (r.estado === "candidata_consistente") return true;
  if (r.estado !== "provisional" || !id.fabricante) return false;
  if (r.posible_cambio_de_placa) return false;
  return !r.contradicciones.some((c) => c.estado === "pendiente" && c.nivel === "identidad");
}

export const ErrorApiSchema = z.strictObject({
  error: z.strictObject({
    codigo: z.string(),
    mensaje: z.string().optional(),
  }),
  id: z.string().optional(),
});
export type ErrorApi = z.infer<typeof ErrorApiSchema>;

export interface ConfigPublica {
  modo: "simulado" | "real";
  imagen: {
    formatos: string[];
    maxBytes: number;
    minLadoMenor: number;
    minLadoMayor: number;
    recomendadoLadoMenor: number;
    recomendadoLadoMayor: number;
  };
  rondas_maximas: number;
  escenarios_simulados: string[];
}
