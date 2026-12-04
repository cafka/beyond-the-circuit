import { forwardRef } from "react";
import { useTranslation } from "react-i18next";
import { nombreComercial, type AtributosCandidato, type IdentificationResult, type Procedencia, type ProcedenciaModelo } from "@btc/shared";

const ATRIBUTOS: (keyof AtributosCandidato)[] = ["fabricante", "familia", "modelo_comercial", "variante_fisica", "sku", "revision_hardware"];

/** Indicador textual (no solo color) de cada estado. */
const ICONO: Record<IdentificationResult["estado"], string> = {
  imagen_invalida: "✕",
  sin_placa: "∅",
  presencia_indeterminada: "?",
  placa_desconocida: "?",
  ambigua: "≠",
  provisional: "~",
  candidata_consistente: "≈",
};

export interface ResultViewProps {
  resultado: IdentificationResult;
  /** Resolución recomendada (lado mayor × lado menor), para el texto de advertencia. */
  recomendado?: { mayor: number; menor: number };
  puedeAgregar: boolean;
  deshabilitado?: boolean;
  onOtraFoto: () => void;
  onNueva: () => void;
  /** Disponible solo cuando hay posible cambio de placa: analiza la última foto por separado. */
  onSeparar?: () => void;
  /** Disponible tras separar: vuelve a mostrar la otra identificación. */
  onVerOtra?: () => void;
}

/**
 * Presentación del resultado (Requisito 6). Ningún estado se presenta como confirmado:
 * el aviso de «no confirmado documentalmente» aparece siempre.
 */
export const ResultView = forwardRef<HTMLHeadingElement, ResultViewProps>(function ResultView(
  { resultado: r, recomendado = { mayor: 640, menor: 480 }, puedeAgregar, deshabilitado = false, onOtraFoto, onNueva, onSeparar, onVerOtra },
  ref,
) {
  const { t, i18n } = useTranslation();
  const nombreAtributo = (a: string | null) => t(`resultado.atributos.${a ?? "otro"}`);
  const procedencia = (p: Procedencia) => t("resultado.procedencia", { modelo: p.modelo, ronda: p.ronda });
  const describirCandidato = (a: AtributosCandidato) =>
    [nombreComercial(a.fabricante, a.modelo_comercial), a.variante_fisica].filter(Boolean).join(" · ") || t("resultado.sin_determinar");
  const usd = (n: number | null) => (n === null ? t("resultado.desconocido") : n.toFixed(6));
  const rondaDe = new Map(r.observaciones.map((o) => [o.imagen_id, o.ronda]));
  /** Agrupa las procedencias por modelo: «modelo A (fotos 1, 2); modelo B (foto 1)». */
  const origenes = (ps: ProcedenciaModelo[]) => {
    const porModelo = new Map<string, number[]>();
    for (const p of ps) {
      const n = rondaDe.get(p.imagen_id) ?? Number(/^img(\d+)/.exec(p.imagen_id)?.[1] ?? 0);
      porModelo.set(p.modelo, [...(porModelo.get(p.modelo) ?? []), n]);
    }
    return [...porModelo].map(([m, ns]) => t("resultado.origen_modelo", { modelo: m, fotos: [...new Set(ns)].sort((a, b) => a - b).join(", ") })).join("; ");
  };
  const elegido = r.arbitraje ? r.candidatos.find((c) => c.id === r.arbitraje!.seleccion) : null;
  const hallazgosVisibles = r.hallazgos.filter((h) => h.tipo !== "complemento");

  return (
    <section aria-labelledby="titulo-resultado" className="menu-panel resultado">
      <h2 id="titulo-resultado" ref={ref} tabIndex={-1}>
        {t("resultado.titulo")}
      </h2>

      <p role="note" className="aviso" data-testid="aviso-no-confirmado">
        <span aria-hidden="true">ⓘ </span>
        {t("resultado.aviso")}
      </p>

      <div className={`estado estado-${r.estado}`} data-testid="estado" data-estado={r.estado}>
        <span className="icono" aria-hidden="true">{ICONO[r.estado]}</span>
        <div>
          <strong>
            {t("resultado.estado")}: {t(`resultado.estados.${r.estado}.titulo`)}
          </strong>
          <p>{t(`resultado.estados.${r.estado}.descripcion`)}</p>
        </div>
      </div>

      <p className="ayuda">{t("resultado.ronda", { n: r.ronda, m: r.rondas_maximas })}</p>
      {r.idioma !== i18n.language && <p className="ayuda">{t("resultado.idioma_textos", { idioma: t(`idioma.${r.idioma}`) })}</p>}

      {r.motivos_parciales.length > 0 && (
        <ul className="motivos">
          {r.motivos_parciales.map((m) => (
            <li key={m}>{t(`resultado.motivos.${m}`)}</li>
          ))}
        </ul>
      )}

      {r.identidad && (
        <>
          <h3>{t("resultado.identidad")}</h3>
          <dl className="identidad">
            {ATRIBUTOS.map((a) => (
              <div key={a}>
                <dt>{nombreAtributo(a)}</dt>
                <dd className={r.identidad![a] === null ? "nulo" : undefined}>{r.identidad![a] ?? t("resultado.sin_determinar")}</dd>
              </div>
            ))}
          </dl>
          {r.datos_pendientes.length > 0 && (
            <p>
              {t("resultado.pendientes")}: {r.datos_pendientes.map((d) => nombreAtributo(d)).join(", ")}
            </p>
          )}
        </>
      )}

      {r.arbitraje && (
        <>
          <h3>{t("resultado.arbitraje")}</h3>
          <p>{elegido ? t("resultado.arbitraje_eligio", { candidato: describirCandidato(elegido.atributos) }) : t("resultado.arbitraje_sin_candidato")}</p>
        </>
      )}

      {(r.candidatos.length > 1 || (r.estado === "ambigua" && r.candidatos.length > 0)) && (
        <>
          <h3>{t("resultado.candidatos")}</h3>
          <ul>
            {r.candidatos.map((c) => (
              <li key={c.id}>
                {describirCandidato(c.atributos)} <span className="ayuda">({c.fuentes.map(procedencia).join("; ")})</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {r.candidatos_descartados.length > 0 && (
        <>
          <h3>{t("resultado.descartados")}</h3>
          <ul>
            {r.candidatos_descartados.map((d) => (
              <li key={d.candidato.id}>
                {describirCandidato(d.candidato.atributos)}: {t(`resultado.motivo_descarte.${d.motivo}`, { defaultValue: d.motivo })}
              </li>
            ))}
          </ul>
        </>
      )}

      {r.contradicciones.length > 0 && (
        <>
          <h3>{t("resultado.contradicciones")}</h3>
          <ul data-testid="contradicciones">
            {r.contradicciones.map((c) => (
              <li key={c.id}>
                <strong>{nombreAtributo(c.atributo)}</strong> ({t(`resultado.tipo_contradiccion.${c.tipo}`)}, {t(`resultado.estado_contradiccion.${c.estado}`)}):{" "}
                {c.valores.map((v) => `«${v.valor}» — ${procedencia(v)}`).join("; ")}
              </li>
            ))}
          </ul>
        </>
      )}

      {hallazgosVisibles.length > 0 && (
        <>
          <h3>{t("resultado.hallazgos")}</h3>
          <ul>
            {hallazgosVisibles.map((h, i) => (
              <li key={i}>
                {t(`resultado.hallazgo.${h.tipo}`)} — {nombreAtributo(h.atributo)}: {h.valores.map((v) => `«${v.valor}» (${procedencia(v)})`).join("; ")}
              </li>
            ))}
          </ul>
        </>
      )}

      {(r.advertencias_imagen.length > 0 || r.advertencias_validacion.length > 0) && (
        <>
          <h3>{t("resultado.advertencias")}</h3>
          <ul data-testid="advertencias">
            {r.advertencias_validacion.map((a) => (
              <li key={a.imagen_id} data-testid="advertencia-resolucion">
                {t("resultado.resolucion_baja", {
                  n: Number(/^img(\d+)/.exec(a.imagen_id)?.[1] ?? 0),
                  ancho: a.ancho,
                  alto: a.alto,
                  rmayor: recomendado.mayor,
                  rmenor: recomendado.menor,
                })}
              </li>
            ))}
            {r.advertencias_imagen.map((a, i) => (
              <li key={i}>
                <strong>{t(`resultado.advertencia.${a.tipo}`)}</strong>: {a.descripcion} — {t(`resultado.sugerencia.${a.tipo}`)}
              </li>
            ))}
          </ul>
        </>
      )}

      {r.evidencias.length > 0 && (
        <>
          <h3>{t("resultado.evidencias")}</h3>
          <ul>
            {r.evidencias.map((e, i) => (
              <li key={i}>
                {e.rasgo}
                {e.ubicacion ? ` (${e.ubicacion})` : ""} <span className="ayuda">— {t("resultado.afirmada", { origenes: origenes(e.procedencias) })}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {r.accesorios.length > 0 && (
        <>
          <h3>{t("resultado.accesorios")}</h3>
          <p className="ayuda">{t("resultado.accesorios_nota")}</p>
          <ul data-testid="accesorios">
            {r.accesorios.map((a, i) => (
              <li key={i}>
                {a.nombre} <span className="ayuda">— {t("resultado.afirmada", { origenes: origenes(a.procedencias) })}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {r.evidencia_solicitada && !r.rondas_agotadas && (
        <div className="solicitud">
          <h3>{t("resultado.solicitud")}</h3>
          <p>{t(`resultado.evidencia_solicitada.${r.evidencia_solicitada.codigo}`, { atributo: nombreAtributo(r.evidencia_solicitada.atributo) })}</p>
        </div>
      )}

      {r.rondas_agotadas && <p className="ayuda">{t("resultado.rondas_agotadas")}</p>}

      {r.posible_cambio_de_placa && (
        <div className="solicitud" role="alert" data-testid="cambio-placa">
          <h3>{t("resultado.cambio_placa.titulo")}</h3>
          <p>{t("resultado.cambio_placa.texto")}</p>
          {onSeparar && (
            <button type="button" onClick={onSeparar} disabled={deshabilitado}>
              {t("resultado.cambio_placa.analizar")}
            </button>
          )}
          <p className="ayuda">{t("resultado.cambio_placa.nota")}</p>
        </div>
      )}

      {onVerOtra && (
        <p>
          <button type="button" className="secundario" onClick={onVerOtra}>
            {t("resultado.ver_otra")}
          </button>
        </p>
      )}

      <div className="acciones">
        {puedeAgregar && !r.rondas_agotadas && (
          <button type="button" onClick={onOtraFoto} disabled={deshabilitado}>
            {t("resultado.otra_foto")}
          </button>
        )}
        <button type="button" className="secundario" onClick={onNueva} disabled={deshabilitado}>
          {t("resultado.nueva")}
        </button>
      </div>

      {r.consultas.length > 0 && (
        <details>
          <summary>{t("resultado.consultas")}</summary>
          <div className="tabla">
            <table>
              <thead>
                <tr>
                  <th scope="col">{t("resultado.col.modelo")}</th>
                  <th scope="col">{t("resultado.col.tipo")}</th>
                  <th scope="col">{t("resultado.col.resultado")}</th>
                  <th scope="col">{t("resultado.col.tokens")}</th>
                  <th scope="col">{t("resultado.col.estimado")}</th>
                  <th scope="col">{t("resultado.col.calculado")}</th>
                  <th scope="col">{t("resultado.col.informado")}</th>
                </tr>
              </thead>
              <tbody>
                {r.consultas.map((c, i) => (
                  <tr key={i}>
                    <td>{c.modelo}</td>
                    <td>{c.tipo}</td>
                    <td>{c.resultado}</td>
                    <td>
                      {c.tokens_entrada ?? t("resultado.desconocido")} / {c.tokens_salida ?? t("resultado.desconocido")}
                    </td>
                    <td>{usd(c.costo_estimado_usd)}</td>
                    <td>{usd(c.costo_calculado_con_usage_usd)}</td>
                    <td>{usd(c.costo_informado_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
});
