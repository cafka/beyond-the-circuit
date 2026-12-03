import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LIMITES_IMAGEN_POR_DEFECTO, type ConfigPublica, type IdentificationResult, type Idioma, type LimitesImagen } from "@btc/shared";
import { crearClienteApi, type ClienteApi } from "./api";
import { CaptureView, type CaptureViewProps } from "./components/CaptureView";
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
  const [escenario, setEscenario] = useState<string>("");
  const [sesionId, setSesionId] = useState<string | null>(null);
  const [resultado, setResultado] = useState<IdentificationResult | null>(null);
  const [alternativa, setAlternativa] = useState<IdentificationResult | null>(null);
  const [vista, setVista] = useState<"captura" | "resultado">("captura");
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ultimaImagen = useRef<{ bytes: Uint8Array; mime: string } | null>(null);
  const tituloResultado = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    void api.config().then((c) => {
      setConfig(c);
      if (c?.escenarios_simulados.length) setEscenario(c.escenarios_simulados[0]!);
    });
  }, [api]);

  useEffect(() => {
    if (vista === "resultado") tituloResultado.current?.focus();
  }, [vista, resultado]);

  const limites: LimitesImagen = config?.imagen ?? LIMITES_IMAGEN_POR_DEFECTO;
  const idioma = (i18n.language === "en" ? "en" : "es") as Idioma;

  async function enviar(bytes: Uint8Array, mime: string) {
    ultimaImagen.current = { bytes, mime };
    setCargando(true);
    setError(null);
    const r = sesionId ? await api.agregar(sesionId, bytes, mime, idioma) : await api.crear(bytes, mime, idioma, escenario || undefined);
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
    setVista("captura");
  }

  const formatos = limites.formatos.map((f) => f.replace("image/", "").toUpperCase()).join(", ");
  const mb = Math.round((limites.maxBytes / (1024 * 1024)) * 10) / 10;

  return (
    <div className="app">
      <header>
        <div>
          <h1>{t("app.titulo")}</h1>
          <p className="ayuda">{t("app.subtitulo")}</p>
        </div>
        <nav className="app-nav" aria-label={t("app.catalogo")}>
          <a href="/catalog">{t("app.catalogo")}</a>
          <LanguageSelector />
        </nav>
      </header>

      <main>
        {config?.modo === "simulado" && (
          <div className="simulado" role="status">
            <p>{t("app.modo_simulado")}</p>
            {config.escenarios_simulados.length > 0 && !sesionId && (
              <label>
                {t("app.escenario")}{" "}
                <select value={escenario} onChange={(e) => setEscenario(e.currentTarget.value)}>
                  {config.escenarios_simulados.map((e) => (
                    <option key={e} value={e}>
                      {e}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}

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
          <>
            <CaptureView
              limites={limites}
              deshabilitado={cargando}
              onImagen={(b, m) => void enviar(b, m)}
              {...(decodificar ? { decodificar } : {})}
              {...(medios !== undefined ? { medios } : {})}
              {...(seguro !== undefined ? { seguro } : {})}
            />
            {resultado && (
              <button type="button" className="secundario" onClick={() => setVista("resultado")}>
                {t("resultado.titulo")}
              </button>
            )}
          </>
        )}

        <div aria-live="polite" className="vivo">
          {cargando && <p>{t("captura.analizando")}</p>}
        </div>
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
