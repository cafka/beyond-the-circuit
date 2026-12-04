import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { identificacionApta as esApta, LIMITES_IMAGEN_POR_DEFECTO, type ConfigPublica, type IdentificationResult, type Idioma, type LimitesImagen } from "@btc/shared";
import { crearClienteApi, type ClienteApi } from "./api";
import { CatalogEntryList, PhotoCatalogFlow } from "./catalog/HomeCatalog";
import { CaptureView, type CaptureViewProps } from "./components/CaptureView";
import { CircuitArt, Icon } from "./components/Icons";
import { LanguageSelector } from "./components/LanguageSelector";
import { MensajeError } from "./components/MensajeError";
import { ResultView } from "./components/ResultView";
import type { Decodificador } from "./validacion";

export interface AppProps {
  api?: ClienteApi;
  decodificar?: Decodificador;
  medios?: CaptureViewProps["medios"];
  seguro?: boolean;
}

const CODIGOS_REINTENTABLES = new Set(["identificacion_fallida", "error_red", "ronda_en_curso", "demasiadas_sesiones", "memoria_agotada"]);

export function App({ api: apiProp, decodificar, medios, seguro }: AppProps) {
  const { t, i18n } = useTranslation();
  const api = useMemo(() => apiProp ?? crearClienteApi(), [apiProp]);
  const [config, setConfig] = useState<ConfigPublica | null>(null);
  const [sesionId, setSesionId] = useState<string | null>(null);
  const [resultado, setResultado] = useState<IdentificationResult | null>(null);
  const [alternativa, setAlternativa] = useState<IdentificationResult | null>(null);
  const [vista, setVista] = useState<"captura" | "resultado">("captura");
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setFoto] = useState<{ bytes: Uint8Array; mime: string } | null>(null);
  const ultimaImagen = useRef<{ bytes: Uint8Array; mime: string } | null>(null);
  const tituloResultado = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    void api.config().then((c) => {
      setConfig(c);
    });
  }, [api]);

  useEffect(() => {
    if (vista === "resultado") tituloResultado.current?.focus();
  }, [vista, resultado]);

  const limites: LimitesImagen = config?.imagen ?? LIMITES_IMAGEN_POR_DEFECTO;
  const idioma = (i18n.language === "en" ? "en" : "es") as Idioma;

  async function enviar(bytes: Uint8Array, mime: string) {
    ultimaImagen.current = { bytes, mime };
    setFoto({ bytes, mime });
    setCargando(true);
    setError(null);
    const r = sesionId ? await api.agregar(sesionId, bytes, mime, idioma) : await api.crear(bytes, mime, idioma);
    setCargando(false);
    if (r.ok) {
      ultimaImagen.current = null;
      setResultado(r.resultado);
      setSesionId(r.resultado.id);
      setVista("resultado");
      return;
    }
    if (r.codigo === "sesion_inexistente") {
      setSesionId(null);
      setResultado(null);
    } else if (r.id) {
      setSesionId(r.id);
    }
    setError(r.codigo);
  }

  async function separar() {
    if (!sesionId) return;
    setCargando(true);
    setError(null);
    const r = await api.separar(sesionId);
    setCargando(false);
    if (!r.ok) {
      setError(r.codigo);
      return;
    }
    setAlternativa(r.anterior);
    setResultado(r.nueva);
    setSesionId(r.nueva.id);
  }

  function verOtra() {
    if (!alternativa || !resultado) return;
    const actual = resultado;
    setResultado(alternativa);
    setSesionId(alternativa.id);
    setAlternativa(actual);
  }

  function nueva() {
    // Cada identificación nueva es una sesión independiente: no conserva observaciones previas.
    setAlternativa(null);
    setSesionId(null);
    setResultado(null);
    setError(null);
    ultimaImagen.current = null;
    setFoto(null);
    setVista("captura");
  }

  const formatos = limites.formatos.map((f) => f.replace("image/", "").toUpperCase()).join(", ");
  const mb = Math.round((limites.maxBytes / (1024 * 1024)) * 10) / 10;

  return (
    <div className="btc-page">
      <header className="app-bar">
        <h1 className="brand">
          <span className="brand-mark"><Icon name="chip" /></span>
          <span>{t("app.titulo")}</span>
        </h1>
        <nav className="app-nav" aria-label={t("app.catalogo")}>
          <a className="tonal" href="/catalog"><Icon name="grid" /><span>{t("app.catalogo")}</span></a>
          <a className="tonal" href="/library"><Icon name="book" /><span>{t("app.biblioteca", { defaultValue: idioma === "en" ? "Library" : "Biblioteca" })}</span></a>
          <LanguageSelector />
        </nav>
      </header>

      <main className="home-main">
        {vista === "resultado" && resultado ? <p className="ayuda">{t("app.subtitulo")}</p> : null}
        {vista === "resultado" && resultado && esApta(resultado) && <PhotoCatalogFlow key={resultado.id} identificationId={resultado.id} locale={idioma} />}
        {vista === "resultado" && resultado ? (
          <ResultView
            ref={tituloResultado}
            resultado={resultado}
            recomendado={{ mayor: limites.recomendadoLadoMayor, menor: limites.recomendadoLadoMenor }}
            puedeAgregar
            deshabilitado={cargando}
            onOtraFoto={() => {
              setError(null);
              setVista("captura");
            }}
            onNueva={nueva}
            {...(resultado.posible_cambio_de_placa ? { onSeparar: () => void separar() } : {})}
            {...(alternativa ? { onVerOtra: verOtra } : {})}
          />
        ) : (
          <section className="home-composition">
            <div className="circuit-art" aria-hidden="true"><CircuitArt /></div>
            <div className="home-copy">
              <p className="eyebrow">{t("app.eyebrow")}</p>
              <p className="home-title" aria-hidden="true">
                <span>{t("app.lema_1")}</span>
                <br />
                <span>{t("app.lema_2")}</span>
              </p>
              <p className="home-lead">{t("app.subtitulo")}</p>
            </div>
            <div className="home-actions">
              <CaptureView
                limites={limites}
                deshabilitado={cargando}
                onImagen={(b, m) => void enviar(b, m)}
                {...(decodificar ? { decodificar } : {})}
                {...(medios !== undefined ? { medios } : {})}
                {...(seguro !== undefined ? { seguro } : {})}
              />
              {resultado && (
                <button type="button" className="tonal secundario" onClick={() => setVista("resultado")}>
                  {t("resultado.titulo")}
                </button>
              )}
            </div>
          </section>
        )}

        <div aria-live="polite" className="vivo">
          {cargando && (
            <div className="preparation-status">
              <span className="spinner" aria-hidden="true" />
              <p>{t("captura.analizando")}</p>
            </div>
          )}
        </div>

        {vista === "captura" && !cargando && (
          <CatalogEntryList locale={idioma} />
        )}
        {error && (
          <MensajeError
            texto={t(`errores.${error}`, { defaultValue: t("errores.desconocido"), formatos, mb, menor: limites.minLadoMenor, mayor: limites.minLadoMayor })}
            {...(CODIGOS_REINTENTABLES.has(error) && ultimaImagen.current
              ? { accion: { etiqueta: t("resultado.reintentar"), onClick: () => void enviar(ultimaImagen.current!.bytes, ultimaImagen.current!.mime) } }
              : {})}
          />
        )}
      </main>
    </div>
  );
}
