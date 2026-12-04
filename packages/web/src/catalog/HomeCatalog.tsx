import { useEffect, useRef, useState } from "react";
import { nombreComercial, type CatalogEntryListItem, type Idioma, type ProcessingJobState } from "@btc/shared";
import { Icon } from "../components/Icons";
import { fetchAnalysisStatus, fetchCatalogEntries, startCatalogFromIdentification } from "./api";

const TEXT = {
  es: {
    title: "Placas del catálogo",
    loading: "Cargando catálogo…",
    empty: "Todavía no hay placas publicadas.",
    error: "No se pudo cargar el catálogo. Intentá de nuevo más tarde.",
    components: "componentes",
    cards: "fichas",
    generate: "Identificar y generar modelo",
    starting: "Enviando foto…",
    identified: "Placa identificada",
    unknownName: "Placa sin nombre comercial confirmado",
    open: "Ver en el catálogo",
    disabled: "La generación automática no está habilitada en este servidor.",
    unusable: "No se pudo identificar la placa con suficiente certeza. Probá con otra foto.",
    failed: "No se pudo generar el modelo de esta placa.",
    failedAt: "Falló en la etapa",
    noOfficialCad: "No se encontró una fuente oficial 3D/CAD.",
    searched: "Se buscó en las páginas oficiales del fabricante y en los documentos enlazados (CAD/STEP, esquemas, pinout, hojas de datos). Podés reintentar.",
    retry: "Reintentar",
    noCad: "No se encontró un modelo CAD para esta placa. Se publicó solo la información disponible, sin modelo 3D.",
    network: "No se pudo conectar con el servidor.",
    stages: {
      queued: "En cola",
      matching_catalog: "Buscando en el catálogo",
      discovering_sources: "Buscando documentación oficial",
      retrieving_sources: "Descargando documentación",
      normalizing_evidence: "Ordenando la evidencia",
      verifying_identity: "Verificando la identidad",
      discovering_cad: "Buscando el modelo CAD",
      retrieving_cad: "Descargando el modelo CAD",
      converting_cad: "Convirtiendo a 3D",
      building_fallback: "Construyendo una representación parcial",
      validating_geometry: "Validando la geometría",
      compiling_cards: "Preparando las fichas",
      publishing: "Publicando",
    },
  },
  en: {
    title: "Catalog boards",
    loading: "Loading catalog…",
    empty: "No boards have been published yet.",
    error: "The catalog could not be loaded. Please try again later.",
    components: "components",
    cards: "cards",
    generate: "Identify and generate model",
    starting: "Sending photo…",
    identified: "Board identified",
    unknownName: "Board without a confirmed commercial name",
    open: "View in catalog",
    disabled: "Automatic generation is not enabled on this server.",
    unusable: "The board could not be identified with enough certainty. Try another photo.",
    failed: "The model for this board could not be generated.",
    failedAt: "Failed at stage",
    noOfficialCad: "No official 3D/CAD source found.",
    searched: "Searched the manufacturer's official pages and linked documents (CAD/STEP, schematics, pinout, datasheets). You can retry.",
    retry: "Retry",
    noCad: "No CAD model was found for this board. Only the available information was published, without a 3D model.",
    network: "Could not reach the server.",
    stages: {
      queued: "Queued",
      matching_catalog: "Searching the catalog",
      discovering_sources: "Looking for official documentation",
      retrieving_sources: "Downloading documentation",
      normalizing_evidence: "Organizing evidence",
      verifying_identity: "Verifying identity",
      discovering_cad: "Looking for the CAD model",
      retrieving_cad: "Downloading the CAD model",
      converting_cad: "Converting to 3D",
      building_fallback: "Building a partial representation",
      validating_geometry: "Validating geometry",
      compiling_cards: "Preparing cards",
      publishing: "Publishing",
    },
  },
} as const;

export function CatalogEntryList({ locale = "es" }: { locale?: Idioma }) {
  const text = TEXT[locale];
  const [entries, setEntries] = useState<CatalogEntryListItem[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchCatalogEntries({ signal: controller.signal })
      .then(setEntries)
      .catch((error: unknown) => {
        if (!controller.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) setFailed(true);
      });
    return () => controller.abort();
  }, []);

  return (
    <section className="library-section" aria-label={text.title}>
      <h2>{text.title}</h2>
      {failed ? (
        <p role="alert" className="subtle">{text.error}</p>
      ) : entries === null ? (
        <p role="status" className="subtle">{text.loading}</p>
      ) : entries.length === 0 ? (
        <p className="subtle">{text.empty}</p>
      ) : (
        <ul className="catalog-grid">
          {entries.map((entry) => (
            <li key={entry.catalog_entry_id}>
              <a className="catalog-item" href={`/catalog/${encodeURIComponent(entry.catalog_entry_id)}`}>
                <span className="catalog-symbol"><Icon name="chip" /></span>
                <span className="catalog-copy">
                  <strong>{entry.title}</strong>
                  <span>
                    {entry.component_count} {text.components} · {entry.card_count} {text.cards}
                  </span>
                </span>
                <span className="catalog-arrow" aria-hidden="true">›</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | { readonly kind: "running"; readonly name: string | null; readonly state: ProcessingJobState | null }
  | { readonly kind: "published"; readonly name: string | null; readonly entryId: string; readonly noGeometry: boolean }
  | { readonly kind: "error"; readonly name: string | null; readonly message: string; readonly retryable: boolean };

const POLL_MS = 2000;
const MAX_POLLS = 450;

export interface PhotoCatalogFlowProps {
  /** Identification session already shown to the user; the pipeline continues from it without new model calls. */
  readonly identificationId: string;
  readonly locale?: Idioma;
  /** Navigation hook (defaults to a full page load); injectable for tests. */
  readonly navigate?: (path: string) => void;
}

export function PhotoCatalogFlow({ identificationId, locale = "es", navigate = (path) => window.location.assign(path) }: PhotoCatalogFlowProps) {
  const text = TEXT[locale];
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => controllerRef.current?.abort(), []);
  // Automatic continuation: starts as soon as a reasonable identification is available.
  useEffect(() => {
    void run();
    return () => controllerRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identificationId]);

  async function run() {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setPhase({ kind: "starting" });
    const started = await startCatalogFromIdentification(identificationId);
    if (controller.signal.aborted) return;
    if (!started.ok) {
      const message = started.code === "pipeline_disabled" ? text.disabled
        : started.code === "unusable_identity" ? text.unusable
        : started.code === "network_error" ? text.network : text.failed;
      setPhase({ kind: "error", name: null, message, retryable: started.code === "network_error" || started.code === "failed" });
      return;
    }
    const name = nombreComercial(started.identification.identidad?.fabricante, started.identification.identidad?.modelo_comercial);
    setPhase({ kind: "running", name, state: null });
    for (let i = 0; i < MAX_POLLS; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (controller.signal.aborted) return;
      try {
        const status = await fetchAnalysisStatus(started.statusUrl, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if ((status.state === "ready" || status.state === "partial") && status.catalog_entry_id) {
          const noGeometry = status.warning_codes.includes("no_geometry_available");
          setPhase({ kind: "published", name, entryId: status.catalog_entry_id, noGeometry });
          // Without geometry the user sees the clear "no CAD" result instead of an empty 3D explorer.
          if (!noGeometry) navigate(`/catalog/${encodeURIComponent(status.catalog_entry_id)}`);
          return;
        }
        if (status.state === "failed" || status.state === "retryable_failure" || status.state === "blocked_authorization" || status.state === "partial") {
          const noOfficialCad = status.failure?.code === "no_geometry_available"
            || status.transitions.at(-1)?.reason_code === "no_geometry_available";
          if (noOfficialCad) {
            setPhase({ kind: "error", name, message: `${text.noOfficialCad} ${text.searched}`, retryable: true });
            return;
          }
          const failedStage = status.current_step ?? status.transitions.at(-1)?.from_state ?? null;
          const label = failedStage === null ? null : (text.stages as Record<string, string>)[failedStage] ?? failedStage;
          const message = label === null ? text.failed : `${text.failed} ${text.failedAt}: ${label}.`;
          setPhase({ kind: "error", name, message, retryable: status.state !== "partial" });
          return;
        }
        setPhase({ kind: "running", name, state: status.state });
      } catch (error) {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
        // Transient polling errors: keep trying until the poll budget ends.
      }
    }
    if (!controller.signal.aborted) setPhase({ kind: "error", name, message: text.failed, retryable: true });
  }

  const name = phase.kind === "running" || phase.kind === "published" || phase.kind === "error" ? phase.name : null;
  const busy = phase.kind === "starting" || phase.kind === "running";
  const stage = phase.kind === "running" && phase.state !== null
    ? (text.stages as Record<string, string>)[phase.state] ?? null
    : null;

  return (
    <section className="menu-panel photo-flow" aria-label={text.generate}>
      {phase.kind === "error" && phase.retryable ? (
        <button type="button" className="home-action camera-action" onClick={() => void run()}>
          <span className="action-icon"><Icon name="chip" /></span>
          <span><b>{text.retry}</b></span>
          <Icon name="arrow" />
        </button>
      ) : null}
      {name !== null ? <p><strong>{text.identified}:</strong> {name}</p> : null}
      <div aria-live="polite">
        {phase.kind === "starting" ? (
          <div className="preparation-status"><span className="spinner" aria-hidden="true" /><p>{text.starting}</p></div>
        ) : null}
        {busy && phase.kind === "running" ? (
          <div className="preparation-status"><span className="spinner" aria-hidden="true" /><p>{stage ?? text.stages.queued}…</p></div>
        ) : null}
        {phase.kind === "published" && phase.noGeometry ? <p role="status">{text.noCad}</p> : null}
        {phase.kind === "published" ? (
          <a className="home-action library-action" href={`/catalog/${encodeURIComponent(phase.entryId)}`}>
            <span className="action-icon"><Icon name="book" /></span>
            <span><b>{text.open}</b></span>
            <Icon name="arrow" />
          </a>
        ) : null}
        {phase.kind === "error" ? <p role="alert" className="error">{phase.message}</p> : null}
      </div>
    </section>
  );
}
