import { createHash } from "node:crypto";
import type {
  AccesorioAgrupado,
  AdvertenciaImagen,
  AtributoComparable,
  AtributoContrato,
  AtributosCandidato,
  Candidato,
  Contradiccion,
  EstadoIdentificacion,
  EvidenciaAfirmada,
  EvidenciaSolicitada,
  Hallazgo,
  ObservacionRegistrada,
  Procedencia,
} from "@btc/shared";
import type { Config } from "../config";
import { compactar, compactarModelo, compararValores, grafiaMasCompleta } from "./normalizar";

/**
 * Comparador (design.md §6): función pura y determinista sobre TODAS las observaciones
 * acumuladas de la sesión. Primero calcula todos los hallazgos y después asigna el estado.
 * No contiene reglas por placa: solo niveles de atributo configurables.
 */

export interface FalloProveedor {
  imagen_id: string;
  modelo: string;
}

export interface EntradaComparacion {
  observaciones: readonly ObservacionRegistrada[];
  fallos: readonly FalloProveedor[];
  /** Modelos principales esperados por imagen (normalmente dos). */
  modelos: readonly string[];
  config: Config["comparacion"];
  /** Nombres y alias de publicadores conocidos; se ignoran como prefijo al comparar modelos comerciales. */
  fabricantesConocidos?: readonly string[];
}

export interface ResultadoComparacion {
  estado: Exclude<EstadoIdentificacion, "imagen_invalida">;
  identidad: AtributosCandidato | null;
  candidatos: Candidato[];
  hallazgos: Hallazgo[];
  contradicciones: Contradiccion[];
  evidencias: EvidenciaAfirmada[];
  accesorios: AccesorioAgrupado[];
  datos_pendientes: string[];
  advertencias_imagen: AdvertenciaImagen[];
  evidencia_solicitada: EvidenciaSolicitada | null;
  /**
   * true solo si Gemini Decision puede arbitrar: exactamente dos candidatos con propuestas realmente
   * contradictorias entre modelos sobre la misma fotografía, sin indicios de placas distintas.
   */
  conflicto_identidad: boolean;
  /** Fotografías en las que ambos candidatos fueron propuestos (las únicas que se envían al arbitraje). */
  imagenes_conflicto: string[];
  /** Identidades incompatibles entre fotografías distintas: pueden ser placas diferentes. */
  posible_cambio_de_placa: boolean;
}

function agruparEvidencias(obs: readonly ObservacionRegistrada[]): EvidenciaAfirmada[] {
  const grupos = new Map<string, EvidenciaAfirmada>();
  for (const o of obs) {
    for (const e of o.observacion.evidencia_visual) {
      const clave = compactar(e.rasgo);
      if (!clave) continue;
      const p = { modelo: o.modelo, imagen_id: o.imagen_id };
      const g = grupos.get(clave);
      if (!g) grupos.set(clave, { rasgo: e.rasgo, ubicacion: e.ubicacion, procedencias: [p], origen: "afirmada_por_modelo" });
      else {
        if (!g.procedencias.some((x) => x.modelo === p.modelo && x.imagen_id === p.imagen_id)) g.procedencias.push(p);
        g.ubicacion ??= e.ubicacion;
      }
    }
  }
  return [...grupos.values()];
}

function agruparAccesorios(obs: readonly ObservacionRegistrada[]): AccesorioAgrupado[] {
  const grupos = new Map<string, AccesorioAgrupado>();
  for (const o of obs) {
    for (const nombre of o.observacion.accesorios_visibles) {
      const clave = compactar(nombre);
      if (!clave) continue;
      const p = { modelo: o.modelo, imagen_id: o.imagen_id };
      const g = grupos.get(clave);
      if (!g) grupos.set(clave, { nombre, procedencias: [p] });
      else if (!g.procedencias.some((x) => x.modelo === p.modelo && x.imagen_id === p.imagen_id)) g.procedencias.push(p);
    }
  }
  return [...grupos.values()];
}

const ATRIBUTOS_CANDIDATO: readonly (keyof AtributosCandidato)[] = [
  "fabricante",
  "familia",
  "modelo_comercial",
  "variante_fisica",
  "sku",
  "revision_hardware",
];

type Nivel = Contradiccion["nivel"];

function idEstable(prefijo: string, partes: unknown): string {
  return `${prefijo}_${createHash("sha256").update(JSON.stringify(partes)).digest("hex").slice(0, 12)}`;
}

function ordenarProcedencias(v: Procedencia[]): Procedencia[] {
  return [...v].sort((a, b) =>
    a.imagen_id !== b.imagen_id ? (a.imagen_id < b.imagen_id ? -1 : 1)
    : a.modelo !== b.modelo ? (a.modelo < b.modelo ? -1 : 1)
    : a.ronda !== b.ronda ? a.ronda - b.ronda
    : a.valor < b.valor ? -1 : a.valor > b.valor ? 1 : 0,
  );
}

function ordenarObservaciones(obs: readonly ObservacionRegistrada[]): ObservacionRegistrada[] {
  return [...obs].sort((a, b) =>
    a.imagen_id !== b.imagen_id ? (a.imagen_id < b.imagen_id ? -1 : 1)
    : a.modelo !== b.modelo ? (a.modelo < b.modelo ? -1 : 1)
    : a.ronda - b.ronda,
  );
}

function nivelDe(cfg: Config["comparacion"], atributo: AtributoContrato | null): Nivel {
  if (atributo === null) return "otro";
  if (atributo === "presencia_de_placa") return "presencia";
  if ((cfg.atributos_identidad as readonly string[]).includes(atributo)) return "identidad";
  if ((cfg.atributos_refinamiento as readonly string[]).includes(atributo)) return "refinamiento";
  return "otro";
}

function procedencia(o: ObservacionRegistrada, valor: string): Procedencia {
  return { valor, modelo: o.modelo, imagen_id: o.imagen_id, ronda: o.ronda };
}

export function comparar(entrada: EntradaComparacion): ResultadoComparacion {
  const cfg = entrada.config;
  const obs = ordenarObservaciones(entrada.observaciones);
  const atributosComparables: AtributoComparable[] = [...cfg.atributos_identidad, ...cfg.atributos_refinamiento];

  const clasificacion = cfg.atributos_clasificacion as readonly string[];
  const evidencias = agruparEvidencias(obs);
  const accesorios = agruparAccesorios(obs);
  const advertencias_imagen: AdvertenciaImagen[] = obs.flatMap((o) =>
    o.observacion.advertencias_imagen.map((a) => ({ imagen_id: o.imagen_id, modelo: o.modelo, tipo: a.tipo, descripcion: a.descripcion })),
  );

  const contradicciones: Contradiccion[] = [];
  const hallazgos: Hallazgo[] = [];

  // 1. Presencia, por imagen (§6.4 paso 1). Un fallo de proveedor no cuenta como ausencia ni presencia.
  const imagenes = [...new Set([...obs.map((o) => o.imagen_id), ...entrada.fallos.map((f) => f.imagen_id)])].sort();
  type EstadoPresencia = "sin_placa" | "presente" | "indeterminada";
  const presenciaPorImagen = new Map<string, EstadoPresencia>();
  for (const img of imagenes) {
    const validas = obs.filter((o) => o.imagen_id === img);
    const valores = validas.map((o) => o.observacion.presencia_de_placa);
    const hayTrue = valores.includes(true);
    const hayFalse = valores.includes(false);
    let estado: EstadoPresencia;
    if (validas.length >= entrada.modelos.length && valores.every((v) => v === false)) estado = "sin_placa";
    else if (hayTrue && !hayFalse) estado = "presente";
    else estado = "indeterminada";
    presenciaPorImagen.set(img, estado);
    if (hayTrue && hayFalse) {
      const valoresC = ordenarProcedencias(
        validas.filter((o) => o.observacion.presencia_de_placa !== null).map((o) => procedencia(o, String(o.observacion.presencia_de_placa))),
      );
      contradicciones.push({
        id: idEstable("ct", ["presencia", valoresC]),
        atributo: "presencia_de_placa",
        tipo: "entre_modelos",
        valores: valoresC,
        nivel: "presencia",
        estado: "pendiente",
      });
    }
  }
  const estados = [...presenciaPorImagen.values()];
  const base = {
    evidencias,
    accesorios,
    advertencias_imagen,
    hallazgos,
    contradicciones,
    candidatos: [] as Candidato[],
    identidad: null,
    datos_pendientes: [] as string[],
    conflicto_identidad: false,
    imagenes_conflicto: [] as string[],
    posible_cambio_de_placa: false,
  };
  if (estados.length > 0 && estados.every((e) => e === "sin_placa")) {
    return { ...base, estado: "sin_placa", evidencia_solicitada: { codigo: "foto_completa_cenital", atributo: null } };
  }
  if (!estados.includes("presente")) {
    return { ...base, estado: "presencia_indeterminada", evidencia_solicitada: { codigo: "foto_completa_cenital", atributo: null } };
  }

  // Observaciones utilizables: no descartan la placa y su imagen no fue declarada sin placa.
  const utiles = obs.filter((o) => presenciaPorImagen.get(o.imagen_id) !== "sin_placa" && o.observacion.presencia_de_placa !== false);
  const modelosConObservacion = new Set(utiles.map((o) => o.modelo));
  // Nombres de fabricante conocidos: los propuestos en la sesión y los alias del registro de publicadores.
  const fabricantes = [
    ...(entrada.fabricantesConocidos ?? []),
    ...utiles.flatMap((o) => (o.observacion.fabricante ? [o.observacion.fabricante] : [])),
  ];
  const claveValor = (atributo: string, valor: string) =>
    atributo === "modelo_comercial" ? compactarModelo(valor, fabricantes) : compactar(valor);

  // 2. Hallazgos por atributo (§6.2, §6.3).
  const consenso: Partial<Record<AtributoComparable, string | null>> = {};
  const atributosConConflicto: AtributoComparable[] = [];
  const atributosConEquivalencia: AtributoComparable[] = [];
  let apoyosModeloComercial = 0;

  for (const atributo of atributosComparables) {
    const valores = ordenarProcedencias(
      utiles.flatMap((o) => {
        const v = o.observacion[atributo];
        return v === null ? [] : [procedencia(o, v)];
      }),
    );
    if (valores.length === 0) {
      consenso[atributo] = null;
      continue;
    }
    const grupos = new Map<string, Procedencia[]>();
    for (const v of valores) {
      const k = claveValor(atributo, v.valor);
      grupos.set(k, [...(grupos.get(k) ?? []), v]);
    }
    const listaGrupos = [...grupos.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, g]) => g);
    if (listaGrupos.length === 1) {
      const unico = listaGrupos[0]!;
      consenso[atributo] = atributo === "modelo_comercial"
        ? unico.map((v) => v.valor).reduce(grafiaMasCompleta)
        : unico[0]!.valor;
      const modelosQueLoAportan = new Set(unico.map((v) => v.modelo));
      if (atributo === "modelo_comercial") apoyosModeloComercial = modelosQueLoAportan.size;
      if (modelosQueLoAportan.size < modelosConObservacion.size) {
        hallazgos.push({ tipo: "complemento", atributo, valores: unico });
      }
      continue;
    }
    consenso[atributo] = null;
    let hayDistinto = false;
    let distintoEnMismaImagen = false;
    for (let i = 0; i < listaGrupos.length; i++) {
      for (let j = i + 1; j < listaGrupos.length; j++) {
        const gi = listaGrupos[i]!;
        const gj = listaGrupos[j]!;
        if (compararValores(gi[0]!.valor, gj[0]!.valor) === "distinto") {
          hayDistinto = true;
          if (gi.some((a) => gj.some((b) => a.imagen_id === b.imagen_id))) distintoEnMismaImagen = true;
        }
      }
    }
    if (clasificacion.includes(atributo)) {
      // Nomenclatura o clasificación (p. ej. familia): se informa, pero no es una contradicción real
      // ni bloquea la identificación ni se arbitra.
      hallazgos.push({ tipo: hayDistinto ? "diferencia_de_clasificacion" : "equivalencia_no_demostrada", atributo, valores });
    } else if (hayDistinto) {
      atributosConConflicto.push(atributo);
      contradicciones.push({
        id: idEstable("ct", [atributo, valores]),
        atributo,
        tipo: distintoEnMismaImagen ? "entre_modelos" : "entre_imagenes",
        valores,
        nivel: nivelDe(cfg, atributo),
        estado: "pendiente",
      });
    } else {
      atributosConEquivalencia.push(atributo);
      hallazgos.push({ tipo: "equivalencia_no_demostrada", atributo, valores });
    }
  }

  // Contradicciones declaradas por los propios modelos.
  for (const o of utiles) {
    for (const c of o.observacion.contradicciones) {
      const valores = [procedencia(o, c.descripcion)];
      contradicciones.push({
        id: idEstable("ct", ["declarada", c.atributo, valores]),
        atributo: c.atributo,
        tipo: "declarada_por_modelo",
        valores,
        nivel: nivelDe(cfg, c.atributo),
        estado: "pendiente",
      });
    }
  }

  // Discrepancias irrelevantes para la identidad (por ejemplo accesorios): solo advertencia.
  for (const img of imagenes) {
    const delaImagen = utiles.filter((o) => o.imagen_id === img);
    if (delaImagen.length < 2) continue;
    const conjuntos = delaImagen.map((o) => [...new Set(o.observacion.accesorios_visibles.map(compactar))].sort().join("|"));
    if (new Set(conjuntos).size > 1) {
      hallazgos.push({
        tipo: "advertencia",
        atributo: "accesorios_visibles",
        valores: ordenarProcedencias(delaImagen.map((o) => procedencia(o, o.observacion.accesorios_visibles.join(", ")))),
      });
    }
  }

  // 3. Candidatos: observaciones con los atributos mínimos, fusionadas si son compatibles.
  const minimos = cfg.candidato_minimo;
  const borradores: { atributos: AtributosCandidato; fuentes: Procedencia[] }[] = [];
  for (const o of utiles) {
    if (!minimos.every((a) => o.observacion[a] !== null)) continue;
    const propio: AtributosCandidato = {
      fabricante: o.observacion.fabricante,
      familia: o.observacion.familia,
      modelo_comercial: o.observacion.modelo_comercial,
      variante_fisica: o.observacion.variante_fisica,
      sku: o.observacion.sku,
      revision_hardware: o.observacion.revision_hardware,
    };
    const compatible = borradores.find((b) =>
      ATRIBUTOS_CANDIDATO.filter((a) => !clasificacion.includes(a)).every((a) => {
        const x = b.atributos[a];
        const y = propio[a];
        return x === null || y === null || claveValor(a, x) === claveValor(a, y);
      }),
    );
    const fuente = procedencia(o, o.observacion.modelo_comercial ?? "");
    if (compatible) {
      for (const a of ATRIBUTOS_CANDIDATO) compatible.atributos[a] ??= propio[a];
      // Se muestra la grafía del modelo calificada por fabricante; ambas grafías siguen en `fuentes`.
      if (compatible.atributos.modelo_comercial !== null && propio.modelo_comercial !== null) {
        compatible.atributos.modelo_comercial = grafiaMasCompleta(compatible.atributos.modelo_comercial, propio.modelo_comercial);
      }
      compatible.fuentes.push(fuente);
    } else {
      borradores.push({ atributos: propio, fuentes: [fuente] });
    }
  }
  const clave = (a: AtributosCandidato) => JSON.stringify(ATRIBUTOS_CANDIDATO.map((k) => (a[k] === null ? null : compactar(a[k]!))));
  const candidatos: Candidato[] = borradores
    .sort((x, y) => (clave(x.atributos) < clave(y.atributos) ? -1 : 1))
    .map((b, i) => ({ id: `c${i + 1}`, atributos: b.atributos, origen: "afirmada_por_modelo" as const, fuentes: ordenarProcedencias(b.fuentes) }));

  const resultadoBase = { ...base, candidatos, hallazgos, contradicciones };

  const conflictosIdentidad = contradicciones.filter(
    (c) => c.nivel === "identidad" && (c.tipo === "entre_modelos" || c.tipo === "entre_imagenes"),
  );
  const entreImagenes = conflictosIdentidad.filter((c) => c.tipo === "entre_imagenes");
  const entreModelos = conflictosIdentidad.filter((c) => c.tipo === "entre_modelos");
  const posibleCambio = entreImagenes.length > 0;

  if (candidatos.length === 0) {
    return {
      ...resultadoBase,
      estado: "placa_desconocida",
      evidencia_solicitada: { codigo: "serigrafia_modelo_fabricante", atributo: null },
    };
  }

  // 4. Estado (§6.4 paso 3), una vez calculados todos los hallazgos.
  if (conflictosIdentidad.length > 0) {
    const atributo = atributosConConflicto.find((a) => nivelDe(cfg, a) === "identidad") ?? null;
    // Arbitraje (Gemini Decision) solo si hay EXACTAMENTE dos candidatos, la contradicción es entre
    // modelos y ambos fueron propuestos sobre una misma fotografía, y no hay indicios de placas distintas.
    // Un solo candidato (el otro modelo no pudo identificar) o identidades de fotografías distintas
    // no se arbitran.
    let imagenesConflicto: string[] = [];
    if (entreModelos.length > 0 && !posibleCambio && candidatos.length === 2) {
      const enPrimero = new Set(candidatos[0]!.fuentes.map((f) => f.imagen_id));
      imagenesConflicto = [...new Set(candidatos[1]!.fuentes.map((f) => f.imagen_id).filter((i) => enPrimero.has(i)))].sort();
    }
    return {
      ...resultadoBase,
      estado: "ambigua",
      identidad: null,
      conflicto_identidad: imagenesConflicto.length > 0,
      imagenes_conflicto: imagenesConflicto,
      posible_cambio_de_placa: posibleCambio,
      // Ante un posible cambio de placa no se piden más fotos: se ofrece analizar la nueva por separado.
      evidencia_solicitada: posibleCambio ? null : { codigo: "zona_atributo", atributo },
    };
  }

  const identidad: AtributosCandidato = {
    fabricante: consenso.fabricante ?? null,
    familia: consenso.familia ?? null,
    modelo_comercial: consenso.modelo_comercial ?? null,
    variante_fisica: consenso.variante_fisica ?? null,
    sku: consenso.sku ?? null,
    revision_hardware: consenso.revision_hardware ?? null,
  };
  const datos_pendientes = ATRIBUTOS_CANDIDATO.filter((a) => identidad[a] === null);

  const dudaIdentidad = utiles
    .flatMap((o) => o.observacion.datos_dudosos)
    .find((d) => nivelDe(cfg, d.atributo) === "identidad" && !clasificacion.includes(d.atributo ?? ""));
  const declaradaRelevante = contradicciones.find(
    (c) => c.tipo === "declarada_por_modelo" && (c.nivel === "identidad" || c.nivel === "refinamiento"),
  );
  const conflictoRefinamiento = atributosConConflicto.find((a) => nivelDe(cfg, a) === "refinamiento");
  const equivalenciaIdentidad = atributosConEquivalencia.find((a) => nivelDe(cfg, a) === "identidad");
  const contradiccionPresencia = contradicciones.some((c) => c.nivel === "presencia");
  const unSoloModelo = apoyosModeloComercial < 2;
  const hayFallo = entrada.fallos.length > 0;

  const motivoProvisional: AtributoContrato | "ninguno" | null =
    equivalenciaIdentidad ?? conflictoRefinamiento ?? (dudaIdentidad ? dudaIdentidad.atributo : null) ??
    (declaradaRelevante ? declaradaRelevante.atributo : null) ??
    (unSoloModelo ? "modelo_comercial" : null) ??
    (hayFallo || contradiccionPresencia ? "ninguno" : null);

  if (motivoProvisional !== null) {
    return {
      ...resultadoBase,
      estado: "provisional",
      identidad,
      datos_pendientes,
      evidencia_solicitada:
        motivoProvisional === "ninguno"
          ? { codigo: "foto_completa_cenital", atributo: null }
          : { codigo: "zona_atributo", atributo: motivoProvisional },
    };
  }

  return { ...resultadoBase, estado: "candidata_consistente", identidad, datos_pendientes, evidencia_solicitada: null };
}
