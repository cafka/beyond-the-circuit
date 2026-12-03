import { describe, expect, it } from "vitest";
import {
  ObservacionModeloSchema,
  RegistroConsultaSchema,
  SCHEMA_VERSION,
  crearObservacionSchema,
  observacionJsonSchema,
  observacionJsonSchemaServicio,
  simplificarEsquemaParaServicio,
  detectarFormato,
  validarImagenBasica,
  LIMITES_IMAGEN_POR_DEFECTO,
} from "../src";

const vacia = () => ({
  schema_version: SCHEMA_VERSION,
  presencia_de_placa: null,
  fabricante: null,
  familia: null,
  modelo_comercial: null,
  variante_fisica: null,
  sku: null,
  revision_hardware: null,
  accesorios_visibles: [],
  evidencia_visual: [],
  datos_dudosos: [],
  componentes_dudosos: [],
  contradicciones: [],
  advertencias_imagen: [],
});

describe("contrato ObservacionModelo", () => {
  it("acepta null en todos los datos desconocidos", () => {
    expect(ObservacionModeloSchema.safeParse(vacia()).success).toBe(true);
  });

  it("incluye los campos explícitos del Requisito 3.3 y las advertencias de calidad de imagen", () => {
    const campos = Object.keys(ObservacionModeloSchema.shape);
    for (const c of [
      "fabricante", "familia", "modelo_comercial", "variante_fisica", "sku", "revision_hardware",
      "presencia_de_placa", "accesorios_visibles", "evidencia_visual", "datos_dudosos",
      "componentes_dudosos", "contradicciones", "advertencias_imagen",
    ]) {
      expect(campos).toContain(c);
    }
  });

  it("rechaza campos de confianza autodeclarada y cualquier campo desconocido", () => {
    for (const campo of ["confianza", "confidence", "nivel_confianza", "porcentaje"]) {
      expect(ObservacionModeloSchema.safeParse({ ...vacia(), [campo]: 0.9 }).success).toBe(false);
    }
  });

  it("ningún nombre de campo del esquema expresa confianza", () => {
    const json = JSON.stringify(observacionJsonSchema());
    expect(json).not.toMatch(/confian|confidence|probab|porcentaje/i);
  });

  it("rechaza listas y cadenas por encima de los límites configurados", () => {
    const schema = crearObservacionSchema({ maxCadena: 5, maxLista: 2 });
    expect(schema.safeParse({ ...vacia(), accesorios_visibles: ["a", "b", "c"] }).success).toBe(false);
    expect(schema.safeParse({ ...vacia(), fabricante: "demasiado largo" }).success).toBe(false);
    expect(schema.safeParse({ ...vacia(), fabricante: "ok" }).success).toBe(true);
  });

  it("rechaza tipos de advertencia de imagen y atributos fuera de la enumeración", () => {
    expect(
      ObservacionModeloSchema.safeParse({ ...vacia(), advertencias_imagen: [{ tipo: "inventada", descripcion: "x" }] }).success,
    ).toBe(false);
    expect(
      ObservacionModeloSchema.safeParse({ ...vacia(), datos_dudosos: [{ atributo: "color", descripcion: "x" }] }).success,
    ).toBe(false);
    expect(
      ObservacionModeloSchema.safeParse({
        ...vacia(),
        advertencias_imagen: [{ tipo: "desenfoque", descripcion: "borrosa" }],
        datos_dudosos: [{ atributo: null, descripcion: "x" }],
      }).success,
    ).toBe(true);
  });

  it("el JSON Schema generado coincide con el esquema Zod", () => {
    const js = observacionJsonSchema() as { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    expect(js.type).toBe("object");
    expect(js.additionalProperties).toBe(false);
    expect(Object.keys(js.properties).sort()).toEqual(Object.keys(ObservacionModeloSchema.shape).sort());
    expect([...js.required].sort()).toEqual(Object.keys(ObservacionModeloSchema.shape).sort());
  });
});

describe("esquema para el servicio de generación (regresión HTTP 400 «too many states»)", () => {
  const recorrer = (v: unknown, f: (k: string, v: unknown) => void) => {
    if (Array.isArray(v)) v.forEach((x) => recorrer(x, f));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { f(k, x); recorrer(x, f); }
  };

  it("no contiene límites de tamaño ni $schema en ningún nivel", () => {
    const claves: string[] = [];
    recorrer(observacionJsonSchemaServicio(), (k) => claves.push(k));
    for (const p of ["maxLength", "minLength", "maxItems", "minItems", "$schema", "pattern", "format"]) expect(claves).not.toContain(p);
  });

  it("conserva propiedades, obligatorios, enumeraciones y additionalProperties del contrato", () => {
    const completo = observacionJsonSchema() as { properties: Record<string, unknown>; required: string[] };
    const servicio = observacionJsonSchemaServicio() as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    expect(Object.keys(servicio.properties).sort()).toEqual(Object.keys(completo.properties).sort());
    expect([...servicio.required].sort()).toEqual([...completo.required].sort());
    expect(servicio.additionalProperties).toBe(false);
    const json = JSON.stringify(servicio);
    expect(json).toContain('"desenfoque"');
    expect(json).toContain('"modelo_comercial"');
    expect(json).not.toMatch(/confian|confidence|probab/i);
  });

  it("no filtra un campo cuyo nombre coincida con una palabra clave", () => {
    const s = simplificarEsquemaParaServicio({ type: "object", properties: { format: { type: "string", maxLength: 5 } } }) as { properties: Record<string, unknown> };
    expect(s.properties).toEqual({ format: { type: "string" } });
  });
});

describe("validación básica de imagen", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

  it("detecta formatos por firma", () => {
    expect(detectarFormato(jpeg)).toBe("image/jpeg");
    expect(detectarFormato(png)).toBe("image/png");
    expect(detectarFormato(gif)).toBeNull();
  });

  it("rechaza vacía, demasiado grande, formato no admitido y sin dimensiones", () => {
    const lim = { ...LIMITES_IMAGEN_POR_DEFECTO, formatos: ["image/jpeg", "image/png"], maxBytes: 100 };
    expect(validarImagenBasica(new Uint8Array(), { ancho: 800, alto: 600 }, lim)).toEqual({ ok: false, codigo: "imagen_vacia" });
    expect(validarImagenBasica(new Uint8Array(101).fill(0xff), { ancho: 800, alto: 600 }, lim)).toEqual({ ok: false, codigo: "imagen_demasiado_grande" });
    expect(validarImagenBasica(gif, { ancho: 800, alto: 600 }, lim)).toEqual({ ok: false, codigo: "formato_no_admitido" });
    expect(validarImagenBasica(jpeg, null, lim)).toEqual({ ok: false, codigo: "no_decodificable" });
  });

  it("mínimo por defecto 128 × 128 por lado, en cualquier orientación", () => {
    const lim = LIMITES_IMAGEN_POR_DEFECTO;
    expect(lim).toMatchObject({ minLadoMenor: 128, minLadoMayor: 128, recomendadoLadoMenor: 480, recomendadoLadoMayor: 640 });
    expect(validarImagenBasica(jpeg, { ancho: 128, alto: 128 }, lim).ok).toBe(true);
    expect(validarImagenBasica(jpeg, { ancho: 480, alto: 256 }, lim).ok).toBe(true);
    expect(validarImagenBasica(jpeg, { ancho: 261, alto: 575 }, lim).ok).toBe(true);
    expect(validarImagenBasica(jpeg, { ancho: 127, alto: 600 }, lim)).toEqual({ ok: false, codigo: "resolucion_insuficiente" });
    expect(validarImagenBasica(jpeg, { ancho: 600, alto: 127 }, lim)).toEqual({ ok: false, codigo: "resolucion_insuficiente" });
  });

  it("por debajo del recomendado (640 × 480) se acepta con advertencia; desde el recomendado, sin advertencia", () => {
    const lim = LIMITES_IMAGEN_POR_DEFECTO;
    expect(validarImagenBasica(jpeg, { ancho: 261, alto: 575 }, lim)).toMatchObject({ ok: true, bajo_recomendado: true });
    expect(validarImagenBasica(jpeg, { ancho: 639, alto: 480 }, lim)).toMatchObject({ ok: true, bajo_recomendado: true });
    expect(validarImagenBasica(jpeg, { ancho: 640, alto: 480 }, lim)).toMatchObject({ ok: true, bajo_recomendado: false });
    expect(validarImagenBasica(jpeg, { ancho: 480, alto: 640 }, lim)).toMatchObject({ ok: true, bajo_recomendado: false });
    // se informan las dimensiones medidas, sin reescalar
    expect(validarImagenBasica(jpeg, { ancho: 261, alto: 575 }, lim)).toMatchObject({ ancho: 261, alto: 575 });
  });
});

describe("RegistroConsulta: campos de parámetros opcionales", () => {
  const base = {
    modelo: "m",
    tipo: "identificacion" as const,
    imagen_ids: ["i"],
    ronda: 1,
    reintento: 0,
    inicio: "2026-12-03T00:00:00.000Z",
    duracion_ms: 10,
    tokens_entrada: 1,
    tokens_salida: 1,
    tokens_por_modalidad: null,
    costo_estimado_usd: 0.01,
    costo_calculado_con_usage_usd: null,
    costo_informado_usd: null,
    resultado: "ok" as const,
  };

  it("un registro anterior, sin los campos nuevos, sigue validando", () => {
    expect(RegistroConsultaSchema.safeParse(base).success).toBe(true);
  });

  it("acepta razonamiento_config, salida_max y huella_parametros (también null)", () => {
    for (const rc of [{ tipo: "presupuesto", tokens: 1024 }, { tipo: "nivel", nivel: "low" }, { tipo: "omitir" }, null]) {
      expect(RegistroConsultaSchema.safeParse({ ...base, razonamiento_config: rc, salida_max: 2048, huella_parametros: "0123456789abcdef" }).success).toBe(true);
    }
    expect(RegistroConsultaSchema.safeParse({ ...base, razonamiento_config: null, salida_max: null, huella_parametros: null }).success).toBe(true);
  });

  it("rechaza una configuración de razonamiento de forma desconocida", () => {
    expect(RegistroConsultaSchema.safeParse({ ...base, razonamiento_config: { tipo: "otro" } }).success).toBe(false);
  });
});
