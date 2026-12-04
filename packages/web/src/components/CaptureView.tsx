import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LimitesImagen } from "@btc/shared";
import { decodificarConNavegador, validarImagenLocal, type Decodificador } from "../validacion";
import { Icon } from "./Icons";
import { MensajeError } from "./MensajeError";

export type CodigoCamara = "contexto_inseguro" | "no_soportada" | "permiso_denegado" | "sin_camara" | "error";

export interface CaptureViewProps {
  limites: LimitesImagen;
  deshabilitado?: boolean;
  onImagen: (bytes: Uint8Array, mime: string) => void;
  decodificar?: Decodificador;
  /** Inyectables para pruebas; por defecto, los del navegador. */
  medios?: Pick<MediaDevices, "getUserMedia" | "enumerateDevices"> | undefined;
  seguro?: boolean;
}

function codigoDeError(e: unknown): CodigoCamara {
  const nombre = (e as { name?: string })?.name;
  if (nombre === "NotAllowedError" || nombre === "SecurityError") return "permiso_denegado";
  if (nombre === "NotFoundError" || nombre === "OverconstrainedError" || nombre === "DevicesNotFoundError") return "sin_camara";
  return "error";
}

/**
 * Entrada de imágenes (Requisito 1): cámara trasera preferida, con cambio de cámara, y carga de
 * archivos siempre disponible. Valida localmente antes de enviar nada al backend.
 */
export function CaptureView({
  limites,
  deshabilitado = false,
  onImagen,
  decodificar = decodificarConNavegador,
  medios = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined,
  seguro = typeof window !== "undefined" ? window.isSecureContext : false,
}: CaptureViewProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [camara, setCamara] = useState<"inactiva" | "iniciando" | "activa">("inactiva");
  const [errorCamara, setErrorCamara] = useState<CodigoCamara | null>(null);
  const [errorImagen, setErrorImagen] = useState<string | null>(null);
  const [dispositivos, setDispositivos] = useState<MediaDeviceInfo[]>([]);
  const [indice, setIndice] = useState(0);

  const detener = () => {
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    setCamara("inactiva");
  };

  useEffect(() => () => streamRef.current?.getTracks().forEach((tr) => tr.stop()), []);

  async function iniciar(deviceId?: string) {
    setErrorCamara(null);
    if (!seguro) return setErrorCamara("contexto_inseguro");
    if (!medios || typeof medios.getUserMedia !== "function") return setErrorCamara("no_soportada");
    setCamara("iniciando");
    try {
      streamRef.current?.getTracks().forEach((tr) => tr.stop());
      const stream = await medios.getUserMedia({
        video: deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "environment" } },
        audio: false,
      });
      streamRef.current = stream;
      const video = videoRef.current;
      if (video) {
        try {
          video.srcObject = stream;
          const reproduccion: unknown = video.play?.();
          if (reproduccion instanceof Promise) reproduccion.catch(() => undefined);
        } catch {
          // Algunos navegadores rechazan play() sin interacción; la vista previa sigue disponible.
        }
      }
      try {
        const lista = (await medios.enumerateDevices()).filter((d) => d.kind === "videoinput");
        setDispositivos(lista);
      } catch {
        setDispositivos([]);
      }
      setCamara("activa");
    } catch (e) {
      setCamara("inactiva");
      setErrorCamara(codigoDeError(e));
    }
  }

  async function procesar(blob: Blob) {
    setErrorImagen(null);
    const v = await validarImagenLocal(blob, limites, decodificar);
    if (!v.ok) return setErrorImagen(v.codigo);
    onImagen(v.bytes, v.formato);
  }

  function capturar() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return setErrorCamara("error");
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return setErrorCamara("error");
    ctx.drawImage(video, 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) return setErrorCamara("error");
      detener();
      void procesar(blob);
    }, "image/jpeg", 0.92);
  }

  function cambiarCamara() {
    if (dispositivos.length < 2) return;
    const siguiente = (indice + 1) % dispositivos.length;
    setIndice(siguiente);
    void iniciar(dispositivos[siguiente]!.deviceId);
  }

  const formatos = limites.formatos.map((f) => f.replace("image/", "").toUpperCase()).join(", ");
  const mb = Math.round((limites.maxBytes / (1024 * 1024)) * 10) / 10;

  return (
    <section aria-labelledby="titulo-captura" className="capture-panel">
      <h2 id="titulo-captura">{t("captura.titulo")}</h2>
      <p className="ayuda">{t("captura.recomendacion")}</p>

      <div className="capture-actions">
        {camara !== "activa" && (
          <button type="button" className="home-action camera-action" onClick={() => void iniciar()} disabled={deshabilitado || camara === "iniciando"}>
            <span className="action-icon"><Icon name="camera" /></span>
            <span><b>{t("captura.usar_camara")}</b></span>
            <Icon name="arrow" />
          </button>
        )}
        <label className={`boton-archivo home-action library-action${deshabilitado ? " deshabilitado" : ""}`}>
          <span className="action-icon"><Icon name="plus" /></span>
          <span><b>{t("captura.cargar_archivo")}</b></span>
          <Icon name="arrow" />
          <input
            type="file"
            accept={limites.formatos.join(",")}
            disabled={deshabilitado}
            data-testid="entrada-archivo"
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              e.currentTarget.value = "";
              if (f) void procesar(f);
            }}
          />
        </label>
      </div>
      <p className="ayuda">{t("captura.formatos", { formatos, mb })}</p>

      <div hidden={camara !== "activa"} className="camara">
        <video ref={videoRef} playsInline muted aria-label={t("captura.video")} />
        <div className="acciones">
          <button type="button" className="capture-shutter" onClick={capturar} disabled={deshabilitado}>
            {t("captura.capturar")}
          </button>
          {dispositivos.length > 1 && (
            <button type="button" className="camera-secondary" onClick={cambiarCamara}>
              {t("captura.cambiar_camara")}
            </button>
          )}
          <button type="button" className="camera-secondary" onClick={detener}>
            {t("captura.cancelar")}
          </button>
        </div>
      </div>

      {errorCamara && <MensajeError texto={t(`camara.${errorCamara}`)} />}
      {errorImagen && (
        <MensajeError texto={t(`errores.${errorImagen}`, { formatos, mb, menor: limites.minLadoMenor, mayor: limites.minLadoMayor })} />
      )}
    </section>
  );
}
