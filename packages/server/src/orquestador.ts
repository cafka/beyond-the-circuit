import {
  SCHEMA_VERSION,
  type Candidato,
  type IdentificationResult,
  type ObservacionModelo,
  type RegistroConsulta,
} from "@btc/shared";
import { comparar, type ResultadoComparacion } from "./comparador/comparador";
import { costoUsd, estimarDecision, estimarIdentificacion, tarifaVigente, type Config } from "./config";
import type { BudgetGuard, Desenlace, Reserva } from "./presupuesto/budgetGuard";
import { construirPreguntaDecision, normalizarDecision, PREGUNTA_ID, usoDesdeNativa } from "./proveedores/decisionAdapter";
import { construirPromptIdentificacion } from "./proveedores/prompt";
import { ErrorProveedor, type DecisionPort, type ModelProvider, type UsoTokens } from "./proveedores/tipos";
import { validarRespuesta } from "./proveedores/validador";
import { RegistroNulo, type Registro } from "./registro/registro";
import type { ImagenSesion, Sesion } from "./sesion";

export interface DependenciasOrquestador {
  config: Config;
  proveedores: readonly ModelProvider[];
  decision: DecisionPort;
  presupuesto: BudgetGuard;
  /** Registro estructurado; sin él no se registra nada. */
  registro?: Registro;
  ahora?: () => Date;
  esperar?: (ms: number) => Promise<void>;
}

export type ResultadoRonda = { tipo: "ok" } | { tipo: "fallo_total" };

type ResultadoConsulta =
  | { tipo: "ok"; observacion: ObservacionModelo }
  | { tipo: "fallo"; motivo: "error" | "tiempo_agotado" | "presupuesto" };

type ResultadoIntento =
  | { tipo: "ok"; observacion: ObservacionModelo }
  | { tipo: "fallo"; reintentable: boolean; motivo: "error" | "tiempo_agotado" };

/**
 * Orquestador (design.md §1, §7, §8, §9): ejecuta una ronda por fotografía nueva.
 * Toda inferencia pasa antes por el control presupuestario.
 */
export class Orquestador {
  private readonly ahora: () => Date;
  private readonly esperar: (ms: number) => Promise<void>;
  readonly registro: Registro;

  constructor(private readonly d: DependenciasOrquestador) {
    this.ahora = d.ahora ?? (() => new Date());
    this.esperar = d.esperar ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.registro = d.registro ?? new RegistroNulo();
  }

  /** Resumen del resultado del comparador para el registro (sin textos libres extensos). */
  private registrarComparador(sesion: Sesion, cmp: ResultadoComparacion) {
    this.registro.info(
      "comparador",
      {
        estado: cmp.estado,
        candidatos: cmp.candidatos.length,
        conflicto_identidad: cmp.conflicto_identidad,
        identidad: cmp.identidad,
        datos_pendientes: cmp.datos_pendientes,
        contradicciones: cmp.contradicciones.map((c) => ({
          atributo: c.atributo,
          tipo: c.tipo,
          nivel: c.nivel,
          estado: c.estado,
          valores: c.valores.map((v) => `${v.valor} [${v.modelo}, ${v.imagen_id}]`).join("; "),
        })),
        hallazgos: cmp.hallazgos.map((h) => ({ tipo: h.tipo, atributo: h.atributo })),
        advertencias_imagen: cmp.advertencias_imagen.map((a) => a.tipo),
      },
      sesion.id,
    );
  }

  private registrarEstadoFinal(sesion: Sesion, r: IdentificationResult, motivo: string) {
    this.registro.info(
      "estado_final",
      {
        estado: r.estado,
        motivo,
        identidad: r.identidad,
        motivos_parciales: r.motivos_parciales,
        arbitraje: r.arbitraje,
        contradicciones: r.contradicciones.length,
        ronda: r.ronda,
      },
      sesion.id,
    );
  }

  private motivoDe(r: IdentificationResult): string {
    const partes: string[] = [];
    if (r.arbitraje) partes.push(r.arbitraje.seleccion === "ninguna" ? "el arbitraje no eligió ningún candidato" : `el arbitraje eligió ${r.arbitraje.seleccion}`);
    const relevantes = r.contradicciones.filter((c) => c.nivel !== "otro");
    if (relevantes.length) partes.push(`${relevantes.length} contradicción(es) relevante(s): ${[...new Set(relevantes.map((c) => c.atributo))].join(", ")}`);
    const equivalencias = r.hallazgos.filter((h) => h.tipo === "equivalencia_no_demostrada");
    if (equivalencias.length) partes.push(`equivalencia no demostrada en ${equivalencias.map((h) => h.atributo).join(", ")}`);
    if (r.motivos_parciales.length) partes.push(`motivos parciales: ${r.motivos_parciales.join(", ")}`);
    if (!partes.length) partes.push("sin contradicciones relevantes entre las observaciones");
    return partes.join("; ");
  }

  /** Prompt usado para cada fotografía: no depende de la sesión ni de identidades previas. */
  prompt(sesion: Sesion): string {
    return construirPromptIdentificacion(sesion.idioma, this.d.config.contrato);
  }

  async ejecutarRonda(sesion: Sesion, imagen: ImagenSesion): Promise<ResultadoRonda> {
    const cfg = this.d.config;
    const ahora = this.ahora();
    const inicioRonda = ahora.getTime();
    this.registro.info(
      "ronda_inicio",
      { ronda: imagen.ronda, imagen_id: imagen.id, idioma: sesion.idioma, modelos: this.d.proveedores.map((p) => p.modelo) },
      sesion.id,
    );
    const items = this.d.proveedores.map((p) => ({ modelo: p.modelo, usd: estimarIdentificacion(cfg, p.modelo, ahora) }));
    const reserva = this.d.presupuesto.reservar(sesion.cuenta, items);

    if (!reserva.ok) {
      this.registro.warn("presupuesto_rechazado", { tipo: "identificacion", motivo: reserva.motivo, estimado_usd: items }, sesion.id);
      sesion.motivos.add("presupuesto_agotado");
      for (const it of items) this.registrarOmitida(sesion, it.modelo, "identificacion", [imagen.id], it.usd);
      this.quitarImagen(sesion, imagen);
      sesion.resultado = this.construirResultado(sesion);
      this.registrarEstadoFinal(sesion, sesion.resultado, `presupuesto insuficiente (${reserva.motivo}): no se ejecutó ninguna consulta`);
      return { tipo: "ok" };
    }
    this.registro.info(
      "presupuesto_reservado",
      { tipo: "identificacion", reservas: reserva.reservas.map((r) => ({ modelo: r.modelo, estimado_usd: r.estimado_usd })), restante: sesion.cuenta.restante() },
      sesion.id,
    );

    const resultados = await Promise.all(
      this.d.proveedores.map((p, i) => this.consultarConReintentos(sesion, p, imagen, reserva.reservas[i]!)),
    );

    let validas = 0;
    resultados.forEach((r, i) => {
      const modelo = this.d.proveedores[i]!.modelo;
      if (r.tipo === "ok") {
        validas++;
        sesion.observaciones.push({ imagen_id: imagen.id, modelo, ronda: imagen.ronda, observacion: r.observacion });
      } else {
        sesion.fallos.push({ imagen_id: imagen.id, modelo });
        sesion.motivos.add(r.motivo === "tiempo_agotado" ? "tiempo_agotado" : r.motivo === "presupuesto" ? "presupuesto_agotado" : "proveedor_fallido");
      }
    });

    if (validas === 0) {
      // Ninguna respuesta válida para esta foto: se descarta la ronda para poder reintentar.
      // Las consultas quedan registradas (y cobradas) en el historial de costos.
      sesion.fallos = sesion.fallos.filter((f) => f.imagen_id !== imagen.id);
      this.quitarImagen(sesion, imagen);
      sesion.resultado = this.construirResultado(sesion);
      this.registro.error(
        "ronda_fallida",
        {
          motivo: "ningún modelo devolvió una respuesta válida",
          resultados: resultados.map((r, i) => ({ modelo: this.d.proveedores[i]!.modelo, motivo: r.tipo === "fallo" ? r.motivo : "ok" })),
          duracion_total_ms: this.ahora().getTime() - inicioRonda,
        },
        sesion.id,
      );
      this.registrarEstadoFinal(sesion, sesion.resultado, "ningún modelo devolvió una respuesta válida; la ronda se descartó para poder reintentar");
      return { tipo: "fallo_total" };
    }

    sesion.resultado = await this.evaluar(sesion);
    this.registrarEstadoFinal(sesion, sesion.resultado, this.motivoDe(sesion.resultado));
    this.registro.info("ronda_fin", { ronda: imagen.ronda, duracion_total_ms: this.ahora().getTime() - inicioRonda }, sesion.id);
    return { tipo: "ok" };
  }

  private quitarImagen(sesion: Sesion, imagen: ImagenSesion) {
    sesion.imagenes = sesion.imagenes.filter((x) => x.id !== imagen.id);
    sesion.bytes -= imagen.bytes.length;
    sesion.ronda -= 1;
  }

  private comparar(sesion: Sesion): ResultadoComparacion {
    return comparar({
      observaciones: sesion.observaciones,
      fallos: sesion.fallos,
      modelos: this.d.proveedores.map((p) => p.modelo),
      config: this.d.config.comparacion,
    });
  }

  private async evaluar(sesion: Sesion): Promise<IdentificationResult> {
    const cmp = this.comparar(sesion);
    this.registrarComparador(sesion, cmp);
    if (!cmp.conflicto_identidad) return this.construirResultado(sesion, cmp);
    return this.arbitrar(sesion, cmp);
  }

  /** Gemini Decision: solo con conflicto de identidad entre al menos dos candidatos (§8.1). */
  private async arbitrar(sesion: Sesion, cmp: ResultadoComparacion): Promise<IdentificationResult> {
    const cfg = this.d.config;
    this.registro.info("decision_invocada", { motivo: "conflicto de identidad entre candidatos", candidatos: cmp.candidatos.length }, sesion.id);
    const idsImagenes = new Set(cmp.candidatos.flatMap((c) => c.fuentes.map((f) => f.imagen_id)));
    const imagenes = sesion.imagenes.filter((i) => idsImagenes.has(i.id));
    const pregunta = construirPreguntaDecision(cmp.candidatos);
    const modelo = this.d.decision.modelo;

    for (let intento = 0; intento <= cfg.reintentos.max_por_modelo; intento++) {
      if (intento > 0) {
        if (sesion.reintentos_usados >= cfg.reintentos.max_por_identificacion) break;
        sesion.reintentos_usados++;
        const espera = cfg.reintentos.espera_base_ms * 2 ** (intento - 1);
        this.registro.warn("reintento", { modelo: this.d.decision.modelo, intento, motivo: "decision_no_utilizable_o_transitoria", espera_ms: espera }, sesion.id);
        await this.esperar(espera);
      }
      const estimado = estimarDecision(cfg, imagenes.length, this.ahora());
      const r = this.d.presupuesto.reservar(sesion.cuenta, [{ modelo, usd: estimado }]);
      if (!r.ok) {
        this.registro.warn("presupuesto_rechazado", { tipo: "decision", modelo, motivo: r.motivo, estimado_usd: estimado }, sesion.id);
        sesion.motivos.add("presupuesto_agotado");
        this.registrarOmitida(sesion, modelo, "decision", imagenes.map((i) => i.id), estimado);
        return this.construirResultado(sesion, cmp);
      }
      const reserva = r.reservas[0]!;
      const inicio = this.ahora();
      const controlador = new AbortController();
      const temporizador = setTimeout(() => controlador.abort(), cfg.tiempos.consulta_ms);
      const solicitud = {
        imagenes,
        instrucciones: pregunta.instrucciones,
        criterios: pregunta.criterios,
        pregunta_id: PREGUNTA_ID,
        signal: controlador.signal,
        ...(sesion.escenario ? { escenario: sesion.escenario } : {}),
      };
      const desc = this.d.decision.describir?.(solicitud);
      this.registro.info(
        "inferencia_inicio",
        {
          tipo: "decision",
          modelo,
          api_version: desc?.api_version ?? "simulado",
          intento,
          imagen_ids: imagenes.map((i) => i.id),
          candidatos: Object.entries(pregunta.mapa).map(([clave, id]) => `${clave}→${id}`),
          parametros: desc?.parametros ?? null,
        },
        sesion.id,
      );
      this.registro.diag("inferencia_prompt", { modelo, intento, prompt: pregunta.instrucciones, criterios: pregunta.criterios }, sesion.id);
      try {
        const nativa = await this.d.decision.decidir(solicitud);
        this.registro.diag("respuesta_original", { modelo, intento, contenido: nativa }, sesion.id);
        const normalizada = normalizarDecision(nativa, pregunta);
        this.registro.info(
          "decision_resultado",
          normalizada.utilizable
            ? { modelo, intento, utilizable: true, seleccion: normalizada.seleccion }
            : { modelo, intento, utilizable: false, motivo: normalizada.motivo },
          sesion.id,
        );
        const uso = normalizada.uso ?? usoDesdeNativa(nativa);
        const costo = this.costoConUso(modelo, uso);
        this.liquidarYRegistrar(sesion, reserva, "decision", imagenes.map((i) => i.id), inicio, uso, intento,
          normalizada.utilizable ? { tipo: "exito", costo_con_usage_usd: costo } : { tipo: "respuesta_invalida", costo_con_usage_usd: costo },
          normalizada.utilizable ? "ok" : "esquema_invalido");
        if (!normalizada.utilizable) continue;
        return this.aplicarArbitraje(sesion, cmp, normalizada.seleccion);
      } catch (e) {
        const abortada = controlador.signal.aborted;
        const clase = e instanceof ErrorProveedor ? e.clase : "no_reintentable";
        const uso = e instanceof ErrorProveedor ? e.uso : null;
        const http_status = e instanceof ErrorProveedor ? e.http_status : null;
        const mensaje = e instanceof ErrorProveedor ? (e.detalle ?? e.message) : e instanceof Error ? e.message : String(e);
        this.registro.error(
          "inferencia_error",
          { tipo: "decision", modelo, intento, http_status, clase, abortada, mensaje, duracion_ms: this.ahora().getTime() - inicio.getTime() },
          sesion.id,
        );
        const desenlace: Desenlace = abortada
          ? { tipo: "tiempo_agotado" }
          : clase === "rechazo_previo" && !uso
            ? { tipo: "rechazo_previo_confirmado" }
            : { tipo: "error_procesamiento" };
        this.liquidarYRegistrar(sesion, reserva, "decision", imagenes.map((i) => i.id), inicio, uso, intento, desenlace,
          abortada ? "tiempo_agotado" : "error", http_status);
        if (!abortada && clase !== "transitorio") break;
      } finally {
        clearTimeout(temporizador);
      }
    }
    sesion.motivos.add("arbitraje_no_disponible");
    return this.construirResultado(sesion, cmp);
  }

  private aplicarArbitraje(sesion: Sesion, cmp: ResultadoComparacion, seleccion: string): IdentificationResult {
    if (seleccion === "ninguna") {
      // El arbitraje no resolvió: se mantiene `ambigua` y se pide evidencia adicional.
      return this.construirResultado(sesion, cmp, { seleccion: "ninguna" });
    }
    const elegido = cmp.candidatos.find((c) => c.id === seleccion)!;
    const descartados = cmp.candidatos
      .filter((c) => c.id !== seleccion)
      .map((candidato) => ({ candidato, motivo: "no_seleccionado_en_arbitraje" }));
    const contradicciones = cmp.contradicciones.map((c) =>
      c.nivel === "identidad" && (c.tipo === "entre_modelos" || c.tipo === "entre_imagenes") ? { ...c, estado: "arbitrada" as const } : c,
    );
    const identidad = elegido.atributos;
    const datos_pendientes = (Object.keys(identidad) as (keyof typeof identidad)[]).filter((k) => identidad[k] === null);
    return this.construirResultado(
      sesion,
      { ...cmp, estado: "provisional", identidad, contradicciones, datos_pendientes, conflicto_identidad: true },
      { seleccion },
      descartados,
    );
  }

  private async consultarConReintentos(sesion: Sesion, p: ModelProvider, imagen: ImagenSesion, primera: Reserva): Promise<ResultadoConsulta> {
    const cfg = this.d.config;
    let reserva = primera;
    for (let intento = 0; ; intento++) {
      const r = await this.consultarUna(sesion, p, imagen, reserva, intento);
      if (r.tipo === "ok") return r;
      if (!r.reintentable || intento >= cfg.reintentos.max_por_modelo || sesion.reintentos_usados >= cfg.reintentos.max_por_identificacion) {
        return { tipo: "fallo", motivo: r.motivo };
      }
      sesion.reintentos_usados++;
      const espera = cfg.reintentos.espera_base_ms * 2 ** intento;
      this.registro.warn("reintento", { modelo: p.modelo, intento: intento + 1, motivo: r.motivo, espera_ms: espera, reintentos_usados: sesion.reintentos_usados }, sesion.id);
      await this.esperar(espera);
      const estimado = estimarIdentificacion(cfg, p.modelo, this.ahora());
      const nueva = this.d.presupuesto.reservar(sesion.cuenta, [{ modelo: p.modelo, usd: estimado }]);
      if (!nueva.ok) {
        this.registro.warn("presupuesto_rechazado", { tipo: "reintento", modelo: p.modelo, motivo: nueva.motivo, estimado_usd: estimado }, sesion.id);
        this.registrarOmitida(sesion, p.modelo, "identificacion", [imagen.id], estimado);
        return { tipo: "fallo", motivo: "presupuesto" };
      }
      reserva = nueva.reservas[0]!;
    }
  }

  private async consultarUna(
    sesion: Sesion,
    p: ModelProvider,
    imagen: ImagenSesion,
    reserva: Reserva,
    intento: number,
  ): Promise<ResultadoIntento> {
    const cfg = this.d.config;
    const inicio = this.ahora();
    const controlador = new AbortController();
    const temporizador = setTimeout(() => controlador.abort(), cfg.tiempos.consulta_ms);
    const solicitud = {
      imagen,
      idioma: sesion.idioma,
      signal: controlador.signal,
      ronda: imagen.ronda,
      ...(sesion.escenario ? { escenario: sesion.escenario } : {}),
    };
    const desc = p.describir?.(solicitud);
    this.registro.info(
      "inferencia_inicio",
      {
        tipo: "identificacion",
        modelo: p.modelo,
        api_version: desc?.api_version ?? "simulado",
        intento,
        imagen_id: imagen.id,
        timeout_ms: cfg.tiempos.consulta_ms,
        parametros: desc?.parametros ?? null,
      },
      sesion.id,
    );
    this.registro.diag("inferencia_prompt", { modelo: p.modelo, intento, prompt: desc?.prompt ?? this.prompt(sesion), parametros_completos: desc?.parametros_completos ?? null }, sesion.id);
    try {
      const resp = await p.identificar(solicitud);
      this.registro.diag("respuesta_original", { modelo: p.modelo, intento, contenido: resp.contenido, metadatos: resp.metadatos ?? null }, sesion.id);
      const costo = this.costoConUso(p.modelo, resp.uso);
      const v = validarRespuesta(resp.contenido, cfg.contrato);
      if (!v.ok) {
        this.registro.warn(
          "contrato_invalido",
          {
            modelo: p.modelo,
            intento,
            motivo: v.motivo,
            errores: v.errores ?? [],
            metadatos: resp.metadatos ?? null,
            longitud_respuesta: typeof resp.contenido === "string" ? resp.contenido.length : null,
          },
          sesion.id,
        );
        this.liquidarYRegistrar(sesion, reserva, "identificacion", [imagen.id], inicio, resp.uso, intento, { tipo: "respuesta_invalida", costo_con_usage_usd: costo }, "esquema_invalido");
        return { tipo: "fallo", reintentable: true, motivo: "error" };
      }
      this.liquidarYRegistrar(sesion, reserva, "identificacion", [imagen.id], inicio, resp.uso, intento, { tipo: "exito", costo_con_usage_usd: costo }, "ok");
      this.registro.info(
        "observacion_modelo",
        {
          modelo: p.modelo,
          presencia_de_placa: v.observacion.presencia_de_placa,
          fabricante: v.observacion.fabricante,
          familia: v.observacion.familia,
          modelo_comercial: v.observacion.modelo_comercial,
          variante_fisica: v.observacion.variante_fisica,
          sku: v.observacion.sku,
          revision_hardware: v.observacion.revision_hardware,
          evidencias: v.observacion.evidencia_visual.length,
          datos_dudosos: v.observacion.datos_dudosos.length,
          contradicciones_declaradas: v.observacion.contradicciones.length,
          advertencias_imagen: v.observacion.advertencias_imagen.map((a) => a.tipo),
        },
        sesion.id,
      );
      return { tipo: "ok", observacion: v.observacion };
    } catch (e) {
      const abortada = controlador.signal.aborted;
      const clase = e instanceof ErrorProveedor ? e.clase : "no_reintentable";
      const uso = e instanceof ErrorProveedor ? e.uso : null;
      const http_status = e instanceof ErrorProveedor ? e.http_status : null;
      const mensaje = e instanceof ErrorProveedor ? (e.detalle ?? e.message) : e instanceof Error ? e.message : String(e);
      this.registro.error(
        "inferencia_error",
        { tipo: "identificacion", modelo: p.modelo, intento, http_status, clase, abortada, mensaje, duracion_ms: this.ahora().getTime() - inicio.getTime() },
        sesion.id,
      );
      const desenlace: Desenlace = abortada
        ? { tipo: "tiempo_agotado" }
        : clase === "rechazo_previo" && !uso
          ? { tipo: "rechazo_previo_confirmado" }
          : { tipo: "error_procesamiento" };
      this.liquidarYRegistrar(sesion, reserva, "identificacion", [imagen.id], inicio, uso, intento, desenlace, abortada ? "tiempo_agotado" : "error", http_status);
      return { tipo: "fallo", reintentable: abortada || clase === "transitorio", motivo: abortada ? "tiempo_agotado" : "error" };
    } finally {
      clearTimeout(temporizador);
    }
  }

  private costoConUso(modelo: string, uso: UsoTokens | null): number | null {
    if (!uso || uso.tokens_entrada === null || uso.tokens_salida === null) return null;
    return costoUsd(tarifaVigente(this.d.config, modelo, this.ahora()), uso.tokens_entrada, uso.tokens_salida);
  }

  private liquidarYRegistrar(
    sesion: Sesion,
    reserva: Reserva,
    tipo: RegistroConsulta["tipo"],
    imagen_ids: string[],
    inicio: Date,
    uso: UsoTokens | null,
    reintento: number,
    desenlace: Desenlace,
    resultado: RegistroConsulta["resultado"],
    http_status: number | null = null,
  ) {
    const cargado = this.d.presupuesto.liquidar(sesion.cuenta, reserva, desenlace);
    const conUsage = desenlace.tipo === "exito" || desenlace.tipo === "respuesta_invalida" ? desenlace.costo_con_usage_usd : null;
    const registro: RegistroConsulta = {
      modelo: reserva.modelo,
      tipo,
      imagen_ids,
      ronda: sesion.ronda,
      reintento,
      inicio: inicio.toISOString(),
      duracion_ms: Math.max(0, this.ahora().getTime() - inicio.getTime()),
      tokens_entrada: uso?.tokens_entrada ?? null,
      tokens_salida: uso?.tokens_salida ?? null,
      tokens_razonamiento: uso?.tokens_razonamiento ?? null,
      tokens_por_modalidad: uso?.por_modalidad ?? null,
      costo_estimado_usd: reserva.estimado_usd,
      costo_calculado_con_usage_usd: conUsage,
      costo_informado_usd: uso?.costo_informado_usd ?? null,
      resultado: desenlace.tipo === "rechazo_previo_confirmado" ? "error" : resultado,
    };
    sesion.consultas.push(registro);
    this.registro.log(
      registro.resultado === "ok" ? "INFO" : "WARN",
      "inferencia_fin",
      {
        tipo,
        modelo: reserva.modelo,
        intento: reintento,
        resultado: registro.resultado,
        desenlace: desenlace.tipo,
        http_status,
        duracion_ms: registro.duracion_ms,
        tokens_entrada: registro.tokens_entrada,
        tokens_salida: registro.tokens_salida,
        tokens_razonamiento: registro.tokens_razonamiento,
        costo_estimado_usd: registro.costo_estimado_usd,
        costo_calculado_usd: registro.costo_calculado_con_usage_usd,
        costo_informado_usd: registro.costo_informado_usd,
        costo_cargado_usd: cargado,
      },
      sesion.id,
    );
  }

  private registrarOmitida(sesion: Sesion, modelo: string, tipo: RegistroConsulta["tipo"], imagen_ids: string[], estimado: number) {
    sesion.consultas.push({
      modelo,
      tipo,
      imagen_ids,
      ronda: sesion.ronda,
      reintento: 0,
      inicio: this.ahora().toISOString(),
      duracion_ms: 0,
      tokens_entrada: null,
      tokens_salida: null,
      tokens_por_modalidad: null,
      costo_estimado_usd: estimado,
      costo_calculado_con_usage_usd: null,
      costo_informado_usd: null,
      resultado: "omitida_por_presupuesto",
    });
  }

  /** Arma el contrato versionado de salida (Requisito 6.4). */
  construirResultado(
    sesion: Sesion,
    cmp: ResultadoComparacion = this.comparar(sesion),
    arbitraje: { seleccion: string } | null = null,
    descartados: { candidato: Candidato; motivo: string }[] = [],
  ): IdentificationResult {
    const sinDatos = sesion.observaciones.length === 0;
    return {
      schema_version: SCHEMA_VERSION,
      id: sesion.id,
      ronda: sesion.ronda,
      rondas_maximas: this.d.config.rondas_maximas,
      rondas_agotadas: sesion.ronda >= this.d.config.rondas_maximas,
      idioma: sesion.idioma,
      estado: sinDatos ? "presencia_indeterminada" : cmp.estado,
      motivos_parciales: [...sesion.motivos].sort(),
      identidad: cmp.identidad,
      candidatos: cmp.candidatos,
      candidatos_descartados: descartados,
      observaciones: sesion.observaciones,
      evidencias: cmp.evidencias,
      datos_pendientes: cmp.datos_pendientes,
      hallazgos: cmp.hallazgos,
      contradicciones: cmp.contradicciones,
      arbitraje,
      advertencias_imagen: cmp.advertencias_imagen,
      advertencias_validacion: sesion.imagenes
        .filter((i) => i.bajo_recomendado && i.ancho !== undefined && i.alto !== undefined)
        .map((i) => ({ imagen_id: i.id, codigo: "resolucion_bajo_recomendada" as const, ancho: i.ancho!, alto: i.alto! })),
      evidencia_solicitada: sinDatos ? { codigo: "foto_completa_cenital", atributo: null } : cmp.evidencia_solicitada,
      consultas: sesion.consultas,
    };
  }
}
