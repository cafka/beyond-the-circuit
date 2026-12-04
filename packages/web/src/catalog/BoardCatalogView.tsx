import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type {
  BoardFace,
  CatalogEntryResponse,
  CatalogEvidenceResponse,
  CatalogViewerResponse,
  EducationalCardLocale,
} from "@btc/shared";
import { CatalogClientError, createCatalogApiClient, type CatalogApiClient } from "./api";
import { CatalogProgress } from "./CatalogProgress";
import { Icon } from "../components/Icons";
import { CoverageNotice } from "./CoverageNotice";
import { EducationalCardView } from "./EducationalCardView";
import { EvidencePanel } from "./EvidencePanel";
import { ThreeJSViewer } from "./ThreeJSViewer";
import { compatibleBook, libraryHref, loadLibrary, type LibraryInfo } from "../library/library";

export type CatalogPanelState =
  | { readonly kind: "closed" }
  | { readonly kind: "card"; readonly cardId: string | null }
  | { readonly kind: "evidence" };

export interface BoardCatalogState {
  readonly catalogEntryId: string;
  readonly requestedVersionId: string | null;
  readonly selectedVersionId: string | null;
  readonly face: BoardFace;
  readonly selectedComponentId: string | null;
  readonly locale: EducationalCardLocale;
  readonly catalog: CatalogEntryResponse | null;
  readonly viewer: CatalogViewerResponse | null;
  readonly evidence: CatalogEvidenceResponse | null;
  readonly loading: boolean;
  readonly progress: { readonly completed: number; readonly total: number };
  readonly error: {
    readonly kind: "blocked" | "error";
    readonly code: string;
    readonly message: string;
  } | null;
  readonly warnings: readonly string[];
  readonly partialCoverage: boolean;
  readonly geometryUnavailable: boolean;
  readonly panel: CatalogPanelState;
  readonly refreshSequence: number;
}

export type BoardCatalogAction =
  | { readonly type: "catalogChanged"; readonly catalogEntryId: string }
  | { readonly type: "loadStarted" }
  | { readonly type: "catalogLoaded"; readonly catalog: CatalogEntryResponse }
  | {
      readonly type: "detailsLoaded";
      readonly viewer: CatalogViewerResponse;
      readonly evidence: CatalogEvidenceResponse;
    }
  | { readonly type: "loadFailed"; readonly code: string; readonly message: string }
  | { readonly type: "selectVersion"; readonly versionId: string | null }
  | { readonly type: "selectFace"; readonly face: BoardFace }
  | { readonly type: "selectComponent"; readonly componentId: string | null }
  | { readonly type: "selectLocale"; readonly locale: EducationalCardLocale }
  | { readonly type: "openEvidence" }
  | { readonly type: "closePanel" }
  | { readonly type: "refresh" };

function presentationFlags(
  viewerResponse: CatalogViewerResponse | null,
  face: BoardFace,
  selectedComponentId: string | null,
): Pick<BoardCatalogState, "warnings" | "partialCoverage" | "geometryUnavailable"> {
  if (viewerResponse === null) {
    return { warnings: [], partialCoverage: false, geometryUnavailable: true };
  }

  const projection = viewerResponse.viewer;
  const faceCoverage = projection.coverage.faces[face];
  const componentCoverage = projection.coverage.components;
  const partialCoverage = faceCoverage.state === "partial"
    || componentCoverage.omitted_component_ids.length > 0
    || componentCoverage.unknown_component_ids.length > 0;
  const faceUnavailable = projection.glb_artifact === null || !projection.available_faces.includes(face);
  const selectedComponent = selectedComponentId === null
    ? null
    : projection.components.find((component) => component.component_id === selectedComponentId) ?? null;
  const componentUnavailable = selectedComponentId !== null
    && (selectedComponent === null || !selectedComponent.faces[face].available);
  const geometryUnavailable = faceUnavailable || componentUnavailable;
  const warnings: string[] = [];
  if (faceCoverage.state === "partial") warnings.push("partial_face_coverage");
  if (componentCoverage.omitted_component_ids.length > 0 || componentCoverage.unknown_component_ids.length > 0) {
    warnings.push("partial_component_coverage");
  }
  if (geometryUnavailable) warnings.push("geometry_unavailable");
  return { warnings, partialCoverage, geometryUnavailable };
}

function cardPanelFor(
  viewer: CatalogViewerResponse | null,
  componentId: string,
): CatalogPanelState {
  const card = viewer?.viewer.cards.find((item) => item.card.component_id === componentId);
  return { kind: "card", cardId: card?.card.id ?? null };
}

const BLOCKED_CATALOG_ERRORS = new Set([
  "catalog_version_unavailable",
  "analysis_version_not_immutable",
  "viewer_projection_unavailable",
  "projection_conflict",
]);

export function createInitialBoardCatalogState(
  catalogEntryId: string,
  locale: EducationalCardLocale = "es",
  requestedVersionId: string | null = null,
): BoardCatalogState {
  return {
    catalogEntryId,
    requestedVersionId,
    selectedVersionId: null,
    face: "front",
    selectedComponentId: null,
    locale,
    catalog: null,
    viewer: null,
    evidence: null,
    loading: false,
    progress: { completed: 0, total: 3 },
    error: null,
    warnings: [],
    partialCoverage: false,
    geometryUnavailable: true,
    panel: { kind: "closed" },
    refreshSequence: 0,
  };
}

export function boardCatalogReducer(
  state: BoardCatalogState,
  action: BoardCatalogAction,
): BoardCatalogState {
  switch (action.type) {
    case "catalogChanged":
      return createInitialBoardCatalogState(action.catalogEntryId, state.locale);
    case "loadStarted":
      return { ...state, loading: true, progress: { completed: 0, total: 3 }, error: null };
    case "catalogLoaded":
      return {
        ...state,
        catalog: action.catalog,
        selectedVersionId: action.catalog.analysis_version.id,
        progress: { completed: 1, total: 3 },
      };
    case "detailsLoaded": {
      const componentStillExists = state.selectedComponentId !== null
        && action.viewer.viewer.components.some((component) => component.component_id === state.selectedComponentId);
      const selectedComponentId = componentStillExists ? state.selectedComponentId : null;
      const panel = state.panel.kind === "card"
        ? selectedComponentId === null
          ? { kind: "closed" } as const
          : cardPanelFor(action.viewer, selectedComponentId)
        : state.panel;
      return {
        ...state,
        viewer: action.viewer,
        evidence: action.evidence,
        selectedComponentId,
        panel,
        loading: false,
        progress: { completed: 3, total: 3 },
        error: null,
        ...presentationFlags(action.viewer, state.face, selectedComponentId),
      };
    }
    case "loadFailed":
      return {
        ...state,
        viewer: null,
        evidence: null,
        loading: false,
        error: {
          kind: BLOCKED_CATALOG_ERRORS.has(action.code) ? "blocked" : "error",
          code: action.code,
          message: action.message,
        },
        warnings: [],
        partialCoverage: false,
        geometryUnavailable: true,
      };
    case "selectVersion":
      return { ...state, requestedVersionId: action.versionId, error: null };
    case "selectFace":
      return {
        ...state,
        face: action.face,
        ...presentationFlags(state.viewer, action.face, state.selectedComponentId),
      };
    case "selectComponent":
      return {
        ...state,
        selectedComponentId: action.componentId,
        panel: action.componentId === null ? { kind: "closed" } : cardPanelFor(state.viewer, action.componentId),
        ...presentationFlags(state.viewer, state.face, action.componentId),
      };
    case "selectLocale":
      return { ...state, locale: action.locale };
    case "openEvidence":
      return { ...state, panel: { kind: "evidence" } };
    case "closePanel":
      return { ...state, panel: { kind: "closed" } };
    case "refresh":
      return { ...state, refreshSequence: state.refreshSequence + 1, error: null };
  }
}

/** Raw CAD parts ("official-cad-part-*", "OBJ1001") are geometry, not user-facing components. */
export function isUserFacingComponent(component: { readonly component_id: string; readonly label: string }): boolean {
  const label = component.label.trim();
  return label.length > 0
    && !/^official[-_]cad[-_]part/i.test(component.component_id)
    && !/^(?:Parte CAD oficial|Official CAD part)\b/i.test(label)
    && !/^OBJ\d+/i.test(label)
    && !/(?:^|:\s*)OBJ\d+\s*$/i.test(label);
}

/** A card is worth showing only if it carries claims, contradictions or source links. */
export function educationalCardHasContent(card: CatalogViewerResponse["viewer"]["cards"][number] | null): boolean {
  if (card === null) return false;
  const sections = card.sections;
  return sections.officially_verified.length > 0
    || sections.nonofficially_supported.length > 0
    || sections.inferred.length > 0
    || sections.contradictions.length > 0
    || card.source_links.length > 0;
}

/** Board title from published catalog data, without technical suffixes. */
export function boardTitleFrom(catalog: CatalogEntryResponse | null): string | null {
  const applicability = catalog?.catalog_entry.applicability;
  const raw = applicability?.commercial_model ?? applicability?.family ?? null;
  if (raw === null || raw === undefined) return null;
  const cleaned = raw
    .replace(/[\s_-]*(?:real[\s_-]*)?(?:catalog|cat[aá]logo)$/iu, "")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function debugEnabled(): boolean {
  try {
    return new URLSearchParams(globalThis.location?.search ?? "").has("debug");
  } catch {
    return false;
  }
}

export interface BoardCatalogViewProps {
  readonly catalogEntryId: string;
  readonly initialVersionId?: string;
  readonly api?: CatalogApiClient;
  readonly initialLocale?: EducationalCardLocale;
}

const LABELS = {
  es: {
    title: "Catálogo de la placa",
    explorer: "Explorador 3D",
    exploreBoard: "Explorá la placa",
    active: "Versión activa",
    version: "Versión",
    face: "Cara",
    front: "Frontal",
    rear: "Posterior",
    locale: "Idioma",
    component: "Componente",
    components: "Componentes",
    currentSelection: "selección actual",
    noComponents: "No hay componentes documentados disponibles.",
    selectComponent: "Seleccione un componente de la lista.",
    componentSelected: "Componente seleccionado",
    faceSelected: "Cara seleccionada",
    geometryAvailableOnFace: "La geometría verificada está disponible en esta cara.",
    geometryUnavailableOnFace: "La geometría no está disponible en esta cara.",
    refresh: "Actualizar",
    loading: "Cargando…",
    retry: "Reintentar",
    blocked: "Visualización bloqueada",
    loadError: "No se pudo cargar la placa",
    errorCode: "Código",
    warnings: "Avisos",
    partial_face_coverage: "La cara seleccionada tiene cobertura parcial.",
    partial_component_coverage: "Algunos componentes se omitieron o permanecen desconocidos.",
    geometry_unavailable: "La geometría no está disponible para la selección actual.",
    ready: "La geometría verificada está disponible.",
    card: "Ficha",
    evidence: "Evidencia",
    close: "Cerrar panel",
    noCard: "No hay ficha educativa disponible para este componente.",
    back: "Volver",
    loadErrorHelp: "Revisá tu conexión e intentá de nuevo.",
    blockedHelp: "Este catálogo todavía no está disponible para visualizar.",
    openBook: "Abrir el libro interactivo",
    chapters: "capítulos",
  },
  en: {
    title: "Board catalog",
    explorer: "3D explorer",
    exploreBoard: "Explore the board",
    active: "Active version",
    version: "Version",
    face: "Face",
    front: "Front",
    rear: "Rear",
    locale: "Language",
    component: "Component",
    components: "Components",
    currentSelection: "current selection",
    noComponents: "No documented components are available.",
    selectComponent: "Select a component from the list.",
    componentSelected: "Selected component",
    faceSelected: "Selected face",
    geometryAvailableOnFace: "Verified geometry is available on this face.",
    geometryUnavailableOnFace: "Geometry is unavailable on this face.",
    refresh: "Refresh",
    loading: "Loading…",
    retry: "Retry",
    blocked: "Viewing blocked",
    loadError: "The board could not be loaded",
    errorCode: "Code",
    warnings: "Warnings",
    partial_face_coverage: "The selected face has partial coverage.",
    partial_component_coverage: "Some components are omitted or remain unknown.",
    geometry_unavailable: "Geometry is unavailable for the current selection.",
    ready: "Verified geometry is available.",
    card: "Card",
    evidence: "Evidence",
    close: "Close panel",
    noCard: "No educational card is available for this component.",
    back: "Back",
    loadErrorHelp: "Check your connection and try again.",
    blockedHelp: "This catalog is not available to view yet.",
    openBook: "Open the interactive book",
    chapters: "chapters",
  },
} as const;

export function BoardCatalogView({
  catalogEntryId,
  initialVersionId,
  api: apiProp,
  initialLocale = "es",
}: BoardCatalogViewProps) {
  const api = useMemo(() => apiProp ?? createCatalogApiClient(), [apiProp]);
  const [state, dispatch] = useReducer(
    boardCatalogReducer,
    undefined,
    () => createInitialBoardCatalogState(catalogEntryId, initialLocale, initialVersionId ?? null),
  );
  const panelRef = useRef<HTMLElement>(null);
  const componentButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const evidenceButtonRef = useRef<HTMLButtonElement>(null);
  const [focusedComponentId, setFocusedComponentId] = useState<string | null>(null);
  const labels = LABELS[state.locale];
  const debug = useMemo(debugEnabled, []);
  const [library, setLibrary] = useState<LibraryInfo | null>(null);
  useEffect(() => { void loadLibrary().then(setLibrary); }, []);
  // Interactive book for this exact board (compatibility registry of config/library.json).
  const book = useMemo(() => {
    const applicability = state.catalog?.catalog_entry.applicability;
    if (library === null || !library.available || applicability === undefined) return null;
    return compatibleBook(library.books, { manufacturer: applicability.manufacturer ?? null, commercial_model: applicability.commercial_model ?? null });
  }, [library, state.catalog]);

  useEffect(() => {
    const components = state.viewer?.viewer.components ?? [];
    if (focusedComponentId !== null && !components.some((component) => component.component_id === focusedComponentId)) {
      setFocusedComponentId(null);
    }
  }, [focusedComponentId, state.viewer]);

  useEffect(() => {
    if (state.panel.kind !== "closed") panelRef.current?.focus();
  }, [state.panel, state.selectedComponentId]);

  useEffect(() => {
    if (state.catalogEntryId !== catalogEntryId) dispatch({ type: "catalogChanged", catalogEntryId });
  }, [catalogEntryId, state.catalogEntryId]);

  useEffect(() => {
    const controller = new AbortController();
    const requestedVersion = state.catalogEntryId === catalogEntryId
      ? state.requestedVersionId ?? undefined
      : undefined;
    dispatch({ type: "loadStarted" });

    void api.getCatalogEntry(catalogEntryId, requestedVersion, { signal: controller.signal })
      .then(async (catalog) => {
        if (controller.signal.aborted) return;
        dispatch({ type: "catalogLoaded", catalog });
        const version = catalog.analysis_version.id;
        const [viewer, evidence] = await Promise.all([
          api.getViewer(catalogEntryId, { version, face: state.face, locale: state.locale }, { signal: controller.signal }),
          api.getEvidence(catalogEntryId, version, { signal: controller.signal }),
        ]);
        if (!controller.signal.aborted) dispatch({ type: "detailsLoaded", viewer, evidence });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
        const code = error instanceof CatalogClientError ? error.code : "catalog_load_failed";
        const message = error instanceof Error ? error.message : "Catalog data could not be loaded";
        dispatch({ type: "loadFailed", code, message });
      });

    return () => controller.abort();
  }, [
    api,
    catalogEntryId,
    state.catalogEntryId,
    state.requestedVersionId,
    state.face,
    state.locale,
    state.refreshSequence,
  ]);

  const userComponents = useMemo(
    () => (state.viewer?.viewer.components ?? []).filter(isUserFacingComponent),
    [state.viewer],
  );
  // Only components with a real educational card are listed.
  const components = useMemo(
    () => userComponents.filter((component) => educationalCardHasContent(
      state.viewer?.viewer.cards.find((card) => card.card.component_id === component.component_id) ?? null,
    )),
    [userComponents, state.viewer],
  );
  const boardTitle = boardTitleFrom(state.catalog) ?? labels.title;
  const selectedComponent = state.selectedComponentId === null
    ? null
    : components.find((component) => component.component_id === state.selectedComponentId) ?? null;
  const effectiveFocusedComponentId = focusedComponentId !== null
    && components.some((component) => component.component_id === focusedComponentId)
    ? focusedComponentId
    : components.find((component) => component.component_id === state.selectedComponentId)?.component_id
      ?? components[0]?.component_id ?? null;
  const panelCardId = state.panel.kind === "card" ? state.panel.cardId : null;
  const selectedCardCandidate = panelCardId !== null
    ? state.viewer?.viewer.cards.find((card) => card.card.id === panelCardId) ?? null
    : null;
  const selectedCard = educationalCardHasContent(selectedCardCandidate) ? selectedCardCandidate : null;
  const showCardPanel = state.panel.kind === "card" && selectedCard !== null;
  const showEvidencePanel = debug && state.panel.kind === "evidence";
  const panelOpen = showCardPanel || showEvidencePanel;

  useEffect(() => {
    if (!panelOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") dispatch({ type: "closePanel" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panelOpen]);

  useEffect(() => {
    document.body.classList.add("bc-catalog-active");
    return () => document.body.classList.remove("bc-catalog-active");
  }, []);

  const goBack = () => globalThis.location.assign("/");
  const liveAnnouncement = selectedComponent === null
    ? `${labels.faceSelected}: ${labels[state.face]}. ${labels.selectComponent} ${state.geometryUnavailable ? labels.geometryUnavailableOnFace : labels.geometryAvailableOnFace}`
    : `${labels.componentSelected}: ${selectedComponent.accessible_label}. ${labels.faceSelected}: ${labels[state.face]}. ${state.geometryUnavailable ? labels.geometryUnavailableOnFace : labels.geometryAvailableOnFace}`;

  const closePanel = () => {
    const focusTarget = state.selectedComponentId === null
      ? evidenceButtonRef.current
      : componentButtonsRef.current.get(state.selectedComponentId) ?? evidenceButtonRef.current;
    focusTarget?.focus();
    dispatch({ type: "closePanel" });
  };

  return (
    <section className="bc-catalog" aria-labelledby="board-catalog-title">
      <header className="app-bar bc-header">
        <div className="explorer-brand">
          <button type="button" className="icon-button" aria-label={labels.back} title={labels.back} onClick={goBack}>
            <Icon name="back" />
          </button>
          <span className="brand">
            <span className="brand-mark"><Icon name="chip" /></span>
            <span>Beyond the Circuit</span>
          </span>
        </div>
        <div className="bc-header-controls">
        {book !== null && (
          <a
            className="icon-button bc-book-link"
            href={libraryHref(book.id, catalogEntryId)}
            aria-label={`${labels.openBook}: ${book.model} (${book.chapters} ${labels.chapters})`}
            title={`${labels.openBook}: ${book.model}`}
          >
            <Icon name="flask" />
          </a>
        )}
        {debug && (
        <label>
          {labels.version}
          <select
            value={state.requestedVersionId ?? ""}
            onChange={(event) => dispatch({
              type: "selectVersion",
              versionId: event.currentTarget.value || null,
            })}
          >
            <option value="">{labels.active}</option>
            {state.catalog?.immutable_versions.map((version) => (
              <option key={version.id} value={version.id}>{version.id}</option>
            ))}
          </select>
        </label>
        )}

        <label className="language-switch">
          <span className="sr-only">{labels.locale}</span>
          <select
            value={state.locale}
            onChange={(event) => dispatch({
              type: "selectLocale",
              locale: event.currentTarget.value as EducationalCardLocale,
            })}
          >
            <option value="es">Español</option>
            <option value="en">English</option>
          </select>
        </label>

        {debug && <button type="button" className="text-button" onClick={() => dispatch({ type: "refresh" })}>{labels.refresh}</button>}
        </div>
      </header>

      <CatalogProgress
        loading={state.loading}
        completed={state.progress.completed}
        total={state.progress.total}
        label={labels.loading}
      />

      {state.error !== null && (
        <div role="alert" className={state.error.kind === "blocked" ? "aviso" : "error"}>
          <div>
            <strong>{state.error.kind === "blocked" ? labels.blocked : labels.loadError}</strong>
            <p>{state.error.kind === "blocked" ? labels.blockedHelp : labels.loadErrorHelp}</p>
            {debug && <p>{state.error.message} · {labels.errorCode}: <code>{state.error.code}</code></p>}
          </div>
          <button type="button" onClick={() => dispatch({ type: "refresh" })}>{labels.retry}</button>
        </div>
      )}

      {debug && state.warnings.length > 0 && (
        <aside aria-label={labels.warnings}>
          <ul>
            {state.warnings.map((warning) => (
              <li key={warning}>{labels[warning as keyof typeof labels] ?? warning}</li>
            ))}
          </ul>
        </aside>
      )}

      {debug && state.viewer !== null && (
        <CoverageNotice
          coverage={state.viewer.viewer.coverage}
          face={state.face}
          geometryUnavailable={state.geometryUnavailable}
          locale={state.locale}
        />
      )}

      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </p>

      <div className="board-heading">
        <p className="eyebrow">{labels.explorer}</p>
        <h2 id="board-catalog-title">{boardTitle}</h2>
      </div>

      <div className="catalog-layout">
      {components.length > 0 && (
      <section className="catalog-side" aria-labelledby="catalog-component-list-title">
        <p className="eyebrow">{labels.exploreBoard}</p>
        <h3 id="catalog-component-list-title" className="bc-list-title">{labels.components}</h3>
        {(
          <ul aria-labelledby="catalog-component-list-title">
            {components.map((component, index) => {
              const selected = state.selectedComponentId === component.component_id;
              return (
                <li key={component.component_id}>
                  <button
                    ref={(element) => {
                      if (element === null) componentButtonsRef.current.delete(component.component_id);
                      else componentButtonsRef.current.set(component.component_id, element);
                    }}
                    type="button"
                    aria-label={component.accessible_label}
                    aria-current={selected ? "true" : undefined}
                    aria-pressed={selected}
                    tabIndex={effectiveFocusedComponentId === component.component_id ? 0 : -1}
                    onFocus={() => setFocusedComponentId(component.component_id)}
                    onClick={() => dispatch({ type: "selectComponent", componentId: component.component_id })}
                    onKeyDown={(event) => {
                      let nextIndex: number | null = null;
                      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
                        nextIndex = (index + 1) % components.length;
                      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
                        nextIndex = (index - 1 + components.length) % components.length;
                      } else if (event.key === "Home") {
                        nextIndex = 0;
                      } else if (event.key === "End") {
                        nextIndex = components.length - 1;
                      }
                      if (nextIndex === null) return;
                      event.preventDefault();
                      const nextId = components[nextIndex]!.component_id;
                      setFocusedComponentId(nextId);
                      componentButtonsRef.current.get(nextId)?.focus();
                    }}
                  >
                    <span>
                      {component.label}
                      {selected ? ` (${labels.currentSelection})` : ""}
                    </span>
                    <Icon name="arrow" small />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      )}

      {state.viewer !== null && (
        <div className="catalog-viewer">
          <ThreeJSViewer
            projection={state.viewer.viewer}
            face={state.face}
            selectedComponentId={state.selectedComponentId}
            onSelectComponent={(componentId) => dispatch({ type: "selectComponent", componentId })}
            locale={state.locale}
            debug={debug}
          />
        </div>
      )}
      </div>

      {debug && (
        <div className="bc-debug-actions">
          <button
            ref={evidenceButtonRef}
            type="button"
            className="text-button"
            onClick={() => dispatch({ type: "openEvidence" })}
          >
            {labels.evidence}
          </button>
        </div>
      )}

      {panelOpen && (
        <aside
          className="bc-side-panel"
          ref={panelRef}
          aria-label={showCardPanel ? labels.card : labels.evidence}
          aria-live="polite"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              closePanel();
            }
          }}
        >
          <button type="button" className="icon-button bc-close" aria-label={labels.close} title={labels.close} onClick={closePanel}>
            <Icon name="close" />
          </button>
          {showCardPanel && selectedCard !== null && (
            <EducationalCardView projection={selectedCard} locale={state.locale} />
          )}
          {showEvidencePanel && (
            state.evidence === null
              ? <p>{labels.loading}</p>
              : <EvidencePanel evidence={state.evidence} locale={state.locale} />
          )}
        </aside>
      )}
    </section>
  );
}
