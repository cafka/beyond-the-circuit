import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { imageSize } from "image-size";
import { IDIOMAS, identificacionApta, validarImagenBasica, type ConfigPublica, type ErrorApi, type IdentificationResult, type Idioma } from "@btc/shared";
import type { Config } from "./config";
import { Orquestador } from "./orquestador";
import { crearSesion, type ImagenSesion, type Sesion } from "./sesion";
import { SessionStore } from "./sessionStore";
import type { CatalogRuntime } from "./catalog/startup";
import { registerLibraryRoutes } from "./library";

export interface DependenciasApp {
  config: Config;
  orquestador: Orquestador;
  modo: "simulado" | "real";
  escenarios?: string[];
  /** Runtime C–G ya migrado; su ausencia conserva el servidor de identificación existente. */
  catalog?: CatalogRuntime;
  /** Carpeta con el frontend compilado (opcional). */
  webDist?: string;
  ahora?: () => number;
  logger?: boolean;
  /** Raíz del repositorio (config/library.json y .local/library). Por defecto, el directorio actual. */
  libraryRoot?: string;
}

const TIPOS_IMAGEN = ["image/jpeg", "image/png", "image/webp", "application/octet-stream"];

interface RespuestaGuardada {
  status: number;
  body: unknown;
}

function error(codigo: string, extra: Partial<ErrorApi> = {}): ErrorApi {
  return { error: { codigo }, ...extra };
}

function leerDimensiones(bytes: Uint8Array): { ancho: number; alto: number } | null {
  try {
    const d = imageSize(bytes);
    if (!d.width || !d.height) return null;
    // Orientación EXIF 5 a 8: ancho y alto intercambiados.
    return d.orientation && d.orientation >= 5 ? { ancho: d.height, alto: d.width } : { ancho: d.width, alto: d.height };
  } catch {
    return null;
  }
}

export async function crearApp(d: DependenciasApp): Promise<FastifyInstance> {
  const cfg = d.config;
  const ahora = d.ahora ?? Date.now;
  const store = new SessionStore(cfg.sesiones, ahora);
  const idempotencia = new Map<string, { respuesta: Promise<RespuestaGuardada>; expira: number }>();
  const catalogoIniciado = new Map<string, { analysisId: string; jobId: string }>();

  const registro = d.orquestador.registro;

  const app = Fastify({
    logger: d.logger ? { redact: ["req.headers.authorization", "req.headers.x-goog-api-key"] } : false,
    // Límite de tamaño de cuerpo antes de leerlo completo (§9.7). Margen para cabeceras de archivo.
    bodyLimit: cfg.imagen.maxBytes,
  });

  // Solo se aceptan cuerpos de imagen: cualquier otro tipo de contenido recibe 415.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(TIPOS_IMAGEN, { parseAs: "buffer", bodyLimit: cfg.imagen.maxBytes }, (_req, body, done) => done(null, body));

  app.setErrorHandler((err: { code?: string; statusCode?: number }, _req, reply) => {
    if (err.code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send(error("imagen_demasiado_grande"));
    if (err.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send(error("formato_no_admitido"));
    if (err.code === "FST_ERR_CTP_EMPTY_BODY") return reply.code(400).send(error("imagen_vacia"));
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    return reply.code(status).send(error(status === 500 ? "error_interno" : "solicitud_invalida"));
  });

  function idiomaDe(req: FastifyRequest): Idioma {
    const v = String(req.headers["x-idioma"] ?? "");
    return (IDIOMAS as readonly string[]).includes(v) ? (v as Idioma) : cfg.idioma_por_defecto;
  }

  function purgarIdempotencia() {
    const t = ahora();
    for (const [k, v] of idempotencia) if (v.expira < t) idempotencia.delete(k);
  }

  async function conIdempotencia(req: FastifyRequest, reply: FastifyReply, ambito: string, fn: () => Promise<RespuestaGuardada>) {
    const clave = req.headers["idempotency-key"];
    if (typeof clave !== "string" || clave.length === 0 || clave.length > 200) {
      const r = await fn();
      return reply.code(r.status).send(r.body);
    }
    purgarIdempotencia();
    const k = `${ambito}:${clave}`;
    let entrada = idempotencia.get(k);
    if (!entrada) {
      entrada = { respuesta: fn(), expira: ahora() + cfg.sesiones.idempotencia_ms };
      idempotencia.set(k, entrada);
    }
    const r = await entrada.respuesta;
    return reply.code(r.status).header("idempotent-replayed", "true").send(r.body);
  }

  /** Revalidación en el servidor: no se confía en la validación del cliente (§3.2). */
  type CuerpoValido = { ok: true; bytes: Uint8Array; mime: string; ancho: number; alto: number; bajo_recomendado: boolean };
  function validarCuerpo(body: unknown, sesionId: string, contentType: string | undefined): CuerpoValido | { ok: false; r: RespuestaGuardada } {
    if (!(body instanceof Buffer) || body.length === 0) {
      registro.warn("validacion_imagen", { ok: false, codigo: "imagen_vacia", content_type: contentType ?? null }, sesionId);
      return { ok: false, r: { status: 400, body: error("imagen_vacia") } };
    }
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    registro.info(
      "imagen_recibida",
      { bytes: bytes.byteLength, content_type: contentType ?? null, sha256: createHash("sha256").update(bytes).digest("hex") },
      sesionId,
    );
    const dims = leerDimensiones(bytes);
    const v = validarImagenBasica(bytes, dims, cfg.imagen);
    if (!v.ok) {
      registro.warn("validacion_imagen", { ok: false, codigo: v.codigo, ancho: dims?.ancho ?? null, alto: dims?.alto ?? null, limites: cfg.imagen }, sesionId);
      return { ok: false, r: { status: 400, body: error(v.codigo) } };
    }
    registro.log(
      v.bajo_recomendado ? "WARN" : "INFO",
      "validacion_imagen",
      { ok: true, formato: v.formato, ancho: v.ancho, alto: v.alto, bajo_recomendado: v.bajo_recomendado },
      sesionId,
    );
    // Se envían los bytes originales: la imagen nunca se reescala.
    return { ok: true, bytes: new Uint8Array(bytes), mime: v.formato, ancho: v.ancho, alto: v.alto, bajo_recomendado: v.bajo_recomendado };
  }

  /** Registra la respuesta HTTP y escribe el diagnóstico legible de la identificación. */
  async function cerrar(sesionId: string, fn: () => Promise<RespuestaGuardada>): Promise<RespuestaGuardada> {
    const inicio = ahora();
    let r: RespuestaGuardada;
    try {
      r = await fn();
    } catch (e) {
      registro.error("error_interno", { mensaje: e instanceof Error ? e.message : String(e) }, sesionId);
      registro.escribirDiagnostico(sesionId);
      throw e;
    }
    const codigo = (r.body as { error?: { codigo?: string } } | null)?.error?.codigo ?? null;
    registro.log(r.status >= 500 ? "ERROR" : r.status >= 400 ? "WARN" : "INFO", "respuesta_http", { status: r.status, codigo, duracion_total_ms: ahora() - inicio }, sesionId);
    registro.escribirDiagnostico(sesionId);
    return r;
  }

  async function procesar(sesion: Sesion, cuerpo: CuerpoValido, nueva: boolean): Promise<RespuestaGuardada> {
    const { bytes, mime } = cuerpo;
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (sesion.en_curso) return { status: 409, body: error("ronda_en_curso", { id: sesion.id }) };
    if (sesion.ronda >= cfg.rondas_maximas) return { status: 409, body: error("rondas_agotadas", { id: sesion.id }) };
    if (sesion.imagenes.some((i) => i.hash === hash)) return { status: 409, body: error("imagen_duplicada", { id: sesion.id }) };
    if (!store.admiteBytes(bytes.length)) return { status: 429, body: error("memoria_agotada") };

    sesion.ronda += 1;
    const imagen: ImagenSesion = {
      id: `img${sesion.ronda}_${hash.slice(0, 8)}`,
      bytes,
      mime,
      hash,
      ronda: sesion.ronda,
      ancho: cuerpo.ancho,
      alto: cuerpo.alto,
      bajo_recomendado: cuerpo.bajo_recomendado,
    };
    sesion.imagenes.push(imagen);
    sesion.bytes += bytes.length;
    sesion.en_curso = true;
    if (nueva) store.agregar(sesion);
    try {
      const r = await d.orquestador.ejecutarRonda(sesion, imagen);
      if (r.tipo === "fallo_total") {
        return { status: 502, body: error("identificacion_fallida", { id: sesion.id }) };
      }
      return { status: nueva ? 201 : 200, body: sesion.resultado };
    } finally {
      sesion.en_curso = false;
      sesion.ultimo_acceso_ms = ahora();
    }
  }

  app.get("/api/config", async (): Promise<ConfigPublica> => ({
    modo: d.modo,
    imagen: { ...cfg.imagen, formatos: [...cfg.imagen.formatos] },
    rondas_maximas: cfg.rondas_maximas,
    escenarios_simulados: d.modo === "simulado" ? (d.escenarios ?? []) : [],
  }));

  app.post("/api/identifications", async (req, reply) =>
    conIdempotencia(req, reply, "nueva", async () => {
      // El identificador se asigna antes de validar para correlacionar también los rechazos.
      const id = randomUUID();
      return cerrar(id, async () => {
        registro.info("solicitud", { ruta: "POST /api/identifications", modo: d.modo, idioma: idiomaDe(req) }, id);
        const v = validarCuerpo(req.body, id, req.headers["content-type"]);
        if (!v.ok) return v.r;
        if (!store.hayLugar()) return { status: 429, body: error("demasiadas_sesiones") };
        const escenario = d.modo === "simulado" ? String(req.headers["x-escenario"] ?? "") || undefined : undefined;
        const sesion = crearSesion({
          id,
          idioma: idiomaDe(req),
          ...(escenario ? { escenario } : {}),
          ahora_ms: ahora(),
          max_usd: cfg.presupuesto_por_identificacion.max_usd,
          max_inferencias: cfg.presupuesto_por_identificacion.max_inferencias,
        });
        return procesar(sesion, v, true);
      });
    }),
  );

  app.post<{ Params: { id: string } }>("/api/identifications/:id/images", async (req, reply) =>
    conIdempotencia(req, reply, `img:${req.params.id}`, async () =>
      cerrar(req.params.id, async () => {
        registro.info("solicitud", { ruta: "POST /api/identifications/:id/images", modo: d.modo, idioma: idiomaDe(req) }, req.params.id);
        const sesion = store.get(req.params.id);
        if (!sesion) return { status: 404, body: error("sesion_inexistente") };
        const v = validarCuerpo(req.body, sesion.id, req.headers["content-type"]);
        if (!v.ok) return v.r;
        // El idioma vigente se aplica a la nueva consulta; las rondas previas conservan el suyo.
        sesion.idioma = idiomaDe(req);
        return procesar(sesion, v, false);
      }),
    ),
  );

  // Separa la última foto en una identificación nueva reutilizando las respuestas ya obtenidas (sin consultas).
  app.post<{ Params: { id: string } }>("/api/identifications/:id/separar", async (req, reply) => {
    const id = req.params.id;
    const r = await cerrar(id, async () => {
      registro.info("solicitud", { ruta: "POST /api/identifications/:id/separar", modo: d.modo }, id);
      const sesion = store.get(id);
      if (!sesion || !sesion.resultado) return { status: 404, body: error("sesion_inexistente") };
      if (sesion.en_curso) return { status: 409, body: error("ronda_en_curso", { id }) };
      if (!sesion.resultado.posible_cambio_de_placa || sesion.imagenes.length < 2) {
        return { status: 409, body: error("separacion_no_aplicable", { id }) };
      }
      if (!store.hayLugar()) return { status: 429, body: error("demasiadas_sesiones") };
      const nueva = d.orquestador.separarUltimaImagen(sesion, randomUUID(), ahora());
      if (!nueva || !nueva.resultado) return { status: 409, body: error("separacion_no_aplicable", { id }) };
      store.agregar(nueva);
      sesion.ultimo_acceso_ms = ahora();
      return { status: 201, body: { nueva: nueva.resultado, anterior: sesion.resultado } };
    });
    return reply.code(r.status).send(r.body);
  });

  app.get<{ Params: { id: string } }>("/api/identifications/:id", async (req, reply) => {
    const sesion = store.get(req.params.id);
    if (!sesion || !sesion.resultado) return reply.code(404).send(error("sesion_inexistente"));
    return sesion.resultado;
  });

  // Foto → identificación → pipeline de catálogo: una sola llamada de orquestación; el progreso se consulta en GET /api/catalog/analyses/:id.
  app.post("/api/catalog/photo-analyses", async (req, reply) =>
    conIdempotencia(req, reply, "foto-catalogo", async () => {
      const id = randomUUID();
      return cerrar(id, async () => {
        registro.info("solicitud", { ruta: "POST /api/catalog/photo-analyses", modo: d.modo, idioma: idiomaDe(req) }, id);
        const pipeline = d.catalog?.pipeline ?? null;
        if (pipeline === null) return { status: 503, body: error("pipeline_catalogo_no_habilitado") };
        const v = validarCuerpo(req.body, id, req.headers["content-type"]);
        if (!v.ok) return v.r;
        if (!store.hayLugar()) return { status: 429, body: error("demasiadas_sesiones") };
        const sesion = crearSesion({
          id,
          idioma: idiomaDe(req),
          ahora_ms: ahora(),
          max_usd: cfg.presupuesto_por_identificacion.max_usd,
          max_inferencias: cfg.presupuesto_por_identificacion.max_inferencias,
        });
        const identificacion = await procesar(sesion, v, true);
        if (identificacion.status !== 201 || sesion.resultado === null) return identificacion;
        return iniciarCatalogo(sesion.id, sesion.resultado, id);
      });
    }),
  );

  /** Gate + arranque del pipeline de catálogo con un resultado de identificación ya obtenido (sin nuevas consultas). */
  function iniciarCatalogo(sesionId: string, resultado: IdentificationResult, correlacion: string): { status: number; body: unknown } {
    const pipeline = d.catalog?.pipeline ?? null;
    if (pipeline === null) return { status: 503, body: error("pipeline_catalogo_no_habilitado") };
    if (!identificacionApta(resultado)) {
      return { status: 422, body: { ...error("identificacion_no_apta_para_catalogo", { id: sesionId }), identification: resultado } };
    }
    const cuerpo = (analysisId: string) => ({
      status: 202,
      body: {
        identification_id: sesionId,
        identification: resultado,
        analysis_id: analysisId,
        status_url: `/api/catalog/analyses/${analysisId}`,
      },
    });
    try {
      // Reintento: una identificación ya ingerida reanuda su trabajo si falló de forma recuperable; nunca se re-ingiere.
      const previo = catalogoIniciado.get(sesionId);
      if (previo) {
        const estado = d.catalog?.repositories.jobs.getById(previo.jobId)?.state;
        if (estado === "retryable_failure" || estado === "blocked_authorization") void pipeline.runJob(previo.jobId, correlacion);
        return cuerpo(previo.analysisId);
      }
      const started = pipeline.start(resultado, correlacion);
      catalogoIniciado.set(sesionId, { analysisId: started.analysisId, jobId: started.jobId });
      return cuerpo(started.analysisId);
    } catch (e) {
      registro.error("pipeline_catalogo_rechazado", { mensaje: e instanceof Error ? e.message : String(e) }, correlacion);
      return { status: 422, body: { ...error("identificacion_no_apta_para_catalogo", { id: sesionId }), identification: resultado } };
    }
  }

  // Continuación automática: la web la invoca con la identificación ya mostrada; no repite las consultas a los modelos.
  app.post<{ Params: { id: string } }>("/api/identifications/:id/catalog", async (req, reply) =>
    conIdempotencia(req, reply, `catalogo:${req.params.id}`, async () =>
      cerrar(req.params.id, async () => {
        const sesion = store.get(req.params.id);
        if (!sesion || !sesion.resultado) return { status: 404, body: error("sesion_inexistente") };
        registro.info("solicitud", { ruta: "POST /api/identifications/:id/catalog", modo: d.modo }, req.params.id);
        return iniciarCatalogo(sesion.id, sesion.resultado, req.params.id);
      }),
    ),
  );

  app.decorate("catalog", d.catalog ?? null);
  if (d.catalog) {
    app.addHook("onClose", async () => d.catalog!.close());
    try {
      await d.catalog.registerRoutes(app);
    } catch (catalogError) {
      await app.close().catch(() => undefined);
      throw catalogError;
    }
  }

  // Biblioteca interactiva de libros 3D (descarga local fijada por commit; ver config/library.json).
  await registerLibraryRoutes(app, d.libraryRoot ?? process.cwd());

  if (d.webDist && existsSync(d.webDist)) {
    await app.register(fastifyStatic, { root: d.webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/")) return reply.sendFile("index.html");
      return reply.code(404).send(error("no_encontrado"));
    });
  }

  app.decorate("sesiones", store);
  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    sesiones: SessionStore;
    catalog: CatalogRuntime | null;
  }
}
