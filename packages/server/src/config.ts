import { readFileSync } from "node:fs";
import { z } from "zod";
import { ATRIBUTOS_IDENTIDAD, ATRIBUTOS_REFINAMIENTO, IDIOMAS } from "@btc/shared";

/**
 * Configuración versionada (Requisitos 3.13, 7.5, 8.2). Los valores por defecto son
 * PROVISIONALES: la usuaria todavía no fijó los límites definitivos (design.md §15).
 * Ninguna clave ni credencial forma parte de esta configuración: se leen del entorno.
 */

const TarifaSchema = z.strictObject({
  /** Fecha (UTC, AAAA-MM-DD) desde la que rige la tarifa. */
  desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** USD por 1.000.000 de tokens de entrada. */
  entrada_usd_por_millon: z.number().nonnegative(),
  /** USD por 1.000.000 de tokens de salida, incluidos los de razonamiento. */
  salida_usd_por_millon: z.number().nonnegative(),
});
export type Tarifa = z.infer<typeof TarifaSchema>;

export const RealCallsPolicySchema = z.strictObject({
  enabled: z.boolean(),
  approval_id: z.string().min(1).nullable(),
  max_budget_usd: z.number().nonnegative(),
  max_calls: z.number().int().nonnegative(),
  /** Diario persistente del presupuesto global (sin base de datos). */
  ledger_path: z.string().min(1),
});
export type RealCallsPolicy = z.infer<typeof RealCallsPolicySchema>;

export const NIVELES_RAZONAMIENTO = ["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"] as const;
export type NivelRazonamiento = (typeof NIVELES_RAZONAMIENTO)[number];

/** Cómo se controla el razonamiento de un modelo. Se valida al iniciar, sin condiciones por nombre de modelo. */
const ModoRazonamientoSchema = z.discriminatedUnion("tipo", [
  z.strictObject({ tipo: z.literal("nivel"), nivel: z.enum(NIVELES_RAZONAMIENTO) }),
  z.strictObject({ tipo: z.literal("presupuesto"), tokens: z.number().int().nonnegative() }),
  z.strictObject({ tipo: z.literal("omitir") }),
]);

const RazonamientoModeloSchema = z
  .strictObject({
    niveles_admitidos: z.array(z.enum(NIVELES_RAZONAMIENTO)),
    modo: ModoRazonamientoSchema,
    /** Techo de maxOutputTokens (salida + razonamiento) que se puede enviar a este modelo. */
    salida_max_techo: z.number().int().positive(),
  })
  .superRefine((r, ctx) => {
    if (r.modo.tipo === "nivel" && !r.niveles_admitidos.includes(r.modo.nivel)) {
      ctx.addIssue({ code: "custom", path: ["modo", "nivel"], message: `el nivel ${r.modo.nivel} no está en niveles_admitidos` });
    }
  });
export type RazonamientoModelo = z.infer<typeof RazonamientoModeloSchema>;

export const ConfigSchema = z.strictObject({
  config_version: z.literal("1"),
  modelos: z.strictObject({
    primario_a: z.string().min(1),
    primario_b: z.string().min(1),
    decision: z.string().min(1),
  }),
  tarifas: z.record(z.string(), z.array(TarifaSchema).min(1)),
  imagen: z
    .strictObject({
      formatos: z.array(z.enum(["image/jpeg", "image/png", "image/webp"])).min(1),
      maxBytes: z.number().int().positive(),
      /** Mínimo obligatorio por lado, independiente de la orientación. */
      minLadoMenor: z.number().int().positive(),
      minLadoMayor: z.number().int().positive(),
      /** Recomendado: por debajo solo se advierte. */
      recomendadoLadoMenor: z.number().int().positive(),
      recomendadoLadoMayor: z.number().int().positive(),
    })
    .refine((i) => i.minLadoMenor <= i.minLadoMayor && i.recomendadoLadoMenor <= i.recomendadoLadoMayor, "lado menor mayor que lado mayor")
    .refine((i) => i.minLadoMenor <= i.recomendadoLadoMenor && i.minLadoMayor <= i.recomendadoLadoMayor, "mínimo por encima del recomendado"),
  contrato: z.strictObject({
    maxCadena: z.number().int().positive(),
    maxLista: z.number().int().positive(),
  }),
  tokens: z.strictObject({
    /** Cotas superiores para la estimación conservadora (T0-c: ajustar con usage real). */
    entrada_max_texto: z.number().int().positive(),
    entrada_max_por_imagen: z.number().int().positive(),
    salida_max: z.number().int().positive(),
    razonamiento_max: z.number().int().nonnegative(),
    decision_texto_max: z.number().int().positive(),
    decision_max_por_imagen: z.number().int().positive(),
  }),
  /**
   * Razonamiento por modelo. Opcional: un modelo sin entrada conserva el comportamiento anterior
   * (presupuesto = tokens.razonamiento_max); ver razonamientoDe.
   */
  razonamiento: z.record(z.string(), RazonamientoModeloSchema).default({}),
  tiempos: z.strictObject({ consulta_ms: z.number().int().positive() }),
  reintentos: z.strictObject({
    max_por_modelo: z.number().int().nonnegative(),
    max_por_identificacion: z.number().int().nonnegative(),
    espera_base_ms: z.number().int().nonnegative(),
  }),
  rondas_maximas: z.number().int().positive(),
  sesiones: z.strictObject({
    max_simultaneas: z.number().int().positive(),
    max_bytes_totales: z.number().int().positive(),
    vencimiento_ms: z.number().int().positive(),
    idempotencia_ms: z.number().int().positive(),
  }),
  presupuesto_por_identificacion: z.strictObject({
    max_usd: z.number().nonnegative(),
    max_inferencias: z.number().int().positive(),
  }),
  comparacion: z.strictObject({
    atributos_identidad: z.array(z.enum(ATRIBUTOS_IDENTIDAD)).min(1),
    atributos_refinamiento: z.array(z.enum(ATRIBUTOS_REFINAMIENTO)),
    /**
     * Atributos de identidad que son una clasificación o nomenclatura (por ejemplo la familia): sus
     * diferencias se informan como hallazgo, no como contradicción, y no bloquean ni se arbitran.
     * Es una regla genérica por atributo, no un catálogo por fabricante o placa.
     */
    atributos_clasificacion: z.array(z.enum(ATRIBUTOS_IDENTIDAD)).default(["familia"]),
    /** Atributos que, con valor no nulo, definen un candidato razonable. */
    candidato_minimo: z.array(z.enum([...ATRIBUTOS_IDENTIDAD, ...ATRIBUTOS_REFINAMIENTO])).min(1),
  }),
  decision: z.strictObject({ resolucion: z.enum(["low", "medium", "high", "ultra_high"]) }),
  /** Registro estructurado (logs/). Opcional: si falta, se usan los valores por defecto. */
  registro: z
    .strictObject({
      nivel: z.enum(["ERROR", "WARN", "INFO", "DEBUG"]),
      dir: z.string().min(1),
      max_bytes_archivo: z.number().int().positive(),
      max_archivos: z.number().int().min(1),
      max_bytes_total: z.number().int().positive(),
      /** Prompts y respuestas completas. Solo tiene efecto si el servidor escucha en una dirección local. */
      diagnostico: z.boolean(),
    })
    .default({
      nivel: "INFO",
      dir: "logs",
      max_bytes_archivo: 5 * 1024 * 1024,
      max_archivos: 10,
      max_bytes_total: 50 * 1024 * 1024,
      diagnostico: false,
    }),
  idioma_por_defecto: z.enum(IDIOMAS),
  real: RealCallsPolicySchema,
});
export type Config = z.infer<typeof ConfigSchema>;

/**
 * Tarifas leídas de https://aistudio.google.com/docs/pricing el 2 de diciembre de 2026
 * (nivel de pago). La configuración es la fuente de verdad.
 */
export const CONFIG_POR_DEFECTO: Config = {
  config_version: "1",
  modelos: {
    primario_a: "gemini-3.5-flash-lite",
    primario_b: "gemini-3.8-flash",
    decision: "gemini-decision-1",
  },
  tarifas: {
    "gemini-3.5-flash-lite": [{ desde: "2026-01-01", entrada_usd_por_millon: 0.3, salida_usd_por_millon: 2.5 }],
    "gemini-3.8-flash": [
      { desde: "2026-01-01", entrada_usd_por_millon: 0.75, salida_usd_por_millon: 3.75 },
      { desde: "2027-01-01", entrada_usd_por_millon: 1.5, salida_usd_por_millon: 7.5 },
    ],
    "gemini-decision-1": [{ desde: "2026-01-01", entrada_usd_por_millon: 0.1, salida_usd_por_millon: 0 }],
  },
  imagen: {
    formatos: ["image/jpeg", "image/png", "image/webp"],
    maxBytes: 8 * 1024 * 1024,
    minLadoMenor: 128,
    minLadoMayor: 128,
    recomendadoLadoMenor: 480,
    recomendadoLadoMayor: 640,
  },
  contrato: { maxCadena: 200, maxLista: 20 },
  tokens: {
    entrada_max_texto: 3000,
    entrada_max_por_imagen: 3000,
    // 1024 truncó respuestas de gemini-3.5-flash-lite (finishReason MAX_TOKENS): el razonamiento
    // consume el mismo límite de salida. Con 2048 las respuestas fueron válidas.
    salida_max: 2048,
    razonamiento_max: 1024,
    decision_texto_max: 1000,
    decision_max_por_imagen: 3000,
  },
  // E1 seleccionó MEDIUM para gemini-3.8-flash por exactitud en la muestra. Es una configuración
  // provisional y por modelo; Flash-Lite conserva el control anterior porque E1 no justificó una ganadora.
  razonamiento: {
    "gemini-3.5-flash-lite": {
      niveles_admitidos: ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
      modo: { tipo: "presupuesto", tokens: 1024 },
      salida_max_techo: 4096,
    },
    "gemini-3.8-flash": {
      niveles_admitidos: ["LOW", "MEDIUM", "HIGH"],
      modo: { tipo: "nivel", nivel: "MEDIUM" },
      salida_max_techo: 4096,
    },
  },
  tiempos: { consulta_ms: 30_000 },
  reintentos: { max_por_modelo: 1, max_por_identificacion: 4, espera_base_ms: 500 },
  rondas_maximas: 3,
  sesiones: {
    max_simultaneas: 50,
    max_bytes_totales: 200 * 1024 * 1024,
    vencimiento_ms: 30 * 60 * 1000,
    idempotencia_ms: 10 * 60 * 1000,
  },
  presupuesto_por_identificacion: { max_usd: 0.1, max_inferencias: 12 },
  comparacion: {
    atributos_identidad: ["fabricante", "familia", "modelo_comercial", "variante_fisica"],
    atributos_refinamiento: ["sku", "revision_hardware"],
    atributos_clasificacion: ["familia"],
    candidato_minimo: ["modelo_comercial"],
  },
  decision: { resolucion: "low" },
  registro: {
    nivel: "INFO",
    dir: "logs",
    max_bytes_archivo: 5 * 1024 * 1024,
    max_archivos: 10,
    max_bytes_total: 50 * 1024 * 1024,
    diagnostico: false,
  },
  idioma_por_defecto: "es",
  real: {
    enabled: false,
    approval_id: null,
    max_budget_usd: 0,
    max_calls: 0,
    ledger_path: "data/real-calls-ledger.jsonl",
  },
};

/** Valida una configuración; lanza un error descriptivo si es inválida. */
export function validarConfig(datos: unknown): Config {
  const r = ConfigSchema.safeParse(datos);
  if (!r.success) {
    throw new Error(`Configuración inválida: ${z.prettifyError(r.error)}`);
  }
  const cfg = r.data;
  for (const modelo of Object.values(cfg.modelos)) {
    if (!cfg.tarifas[modelo]) throw new Error(`Configuración inválida: falta la tarifa de ${modelo}`);
  }
  for (const [modelo, r] of Object.entries(cfg.razonamiento)) {
    if (r.salida_max_techo < cfg.tokens.salida_max) {
      throw new Error(`Configuración inválida: razonamiento.${modelo}.salida_max_techo (${r.salida_max_techo}) es menor que tokens.salida_max (${cfg.tokens.salida_max})`);
    }
  }
  if (cfg.real.enabled && (!cfg.real.approval_id || cfg.real.max_budget_usd <= 0 || cfg.real.max_calls <= 0)) {
    throw new Error("Configuración inválida: la política real habilitada exige approval_id, max_budget_usd y max_calls positivos");
  }
  return cfg;
}

/** Carga la configuración desde un archivo JSON opcional; sin archivo usa la configuración por defecto. */
export function cargarConfig(ruta?: string): Config {
  if (!ruta) return validarConfig(CONFIG_POR_DEFECTO);
  return validarConfig(JSON.parse(readFileSync(ruta, "utf8")));
}

/** Techo de salida por defecto para modelos sin entrada en `razonamiento`. */
const SALIDA_MAX_TECHO_POR_DEFECTO = 4096;

/** Razonamiento de un modelo; sin entrada devuelve el comportamiento anterior (presupuesto = razonamiento_max). */
export function razonamientoDe(cfg: Pick<Config, "tokens" | "razonamiento">, modelo: string): RazonamientoModelo {
  const r = cfg.razonamiento?.[modelo];
  if (r) return r;
  return {
    niveles_admitidos: [],
    modo: { tipo: "presupuesto", tokens: cfg.tokens.razonamiento_max },
    salida_max_techo: Math.max(SALIDA_MAX_TECHO_POR_DEFECTO, cfg.tokens.salida_max),
  };
}

/** Tarifa vigente de un modelo en una fecha (comparación por fecha UTC). */
export function tarifaVigente(cfg: Pick<Config, "tarifas">, modelo: string, fecha: Date): Tarifa {
  const tarifas = cfg.tarifas[modelo];
  if (!tarifas) throw new Error(`Sin tarifa configurada para ${modelo}`);
  const dia = fecha.toISOString().slice(0, 10);
  const vigentes = tarifas.filter((t) => t.desde <= dia).sort((a, b) => (a.desde < b.desde ? 1 : -1));
  const t = vigentes[0];
  if (!t) throw new Error(`Sin tarifa vigente para ${modelo} el ${dia}`);
  return t;
}

/** Costo en USD: las tarifas se expresan por MILLÓN de tokens. */
export function costoUsd(tarifa: Tarifa, tokensEntrada: number, tokensSalida: number): number {
  return (tokensEntrada * tarifa.entrada_usd_por_millon + tokensSalida * tarifa.salida_usd_por_millon) / 1_000_000;
}

/** Estimación conservadora (cota superior) de una consulta de identificación con una imagen. */
export function estimarIdentificacion(cfg: Config, modelo: string, fecha: Date, salidaMax?: number): number {
  const t = tarifaVigente(cfg, modelo, fecha);
  const entrada = cfg.tokens.entrada_max_texto + cfg.tokens.entrada_max_por_imagen;
  const salida = (salidaMax ?? cfg.tokens.salida_max) + cfg.tokens.razonamiento_max;
  return costoUsd(t, entrada, salida);
}

/** Estimación conservadora de un arbitraje: solo tokens de entrada (Decision no factura salida). */
export function estimarDecision(cfg: Config, nImagenes: number, fecha: Date): number {
  const t = tarifaVigente(cfg, cfg.modelos.decision, fecha);
  const entrada = cfg.tokens.decision_texto_max + nImagenes * cfg.tokens.decision_max_por_imagen;
  return costoUsd(t, entrada, 0);
}
