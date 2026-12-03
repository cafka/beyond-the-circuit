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
import { CoverageNotice } from "./CoverageNotice";
import { EducationalCardView } from "./EducationalCardView";
import { EvidencePanel } from "./EvidencePanel";
import { ThreeJSViewer } from "./ThreeJSViewer";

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

export interface BoardCatalogViewProps {
  readonly catalogEntryId: string;
  readonly initialVersionId?: string;
  readonly api?: CatalogApiClient;
  readonly initialLocale?: EducationalCardLocale;
}

const LABELS = {
  es: {
    title: "Catálogo de la placa",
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
    loading: "Cargando catálogo",
    retry: "Reintentar",
    blocked: "Visualización bloqueada",
    loadError: "No se pudo cargar el catálogo",
    errorCode: "Código",
    warnings: "Avisos",
    partial_face_coverage: "La cara seleccionada tiene cobertura parcial.",
    partial_component_coverage: "Algunos componentes se omitieron o permanecen desconocidos.",
    geometry_unavailable: "La geometría no está disponible para la selección actual.",
    ready: "La geometría verificada está disponible.",
    card: "Ficha",
    evidence: "Evidencia",
    close: "Cerrar panel",
    noCard: "No hay ficha disponible para este componente.",
  },
  en: {
    title: "Board catalog",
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
    loading: "Loading catalog",
    retry: "Retry",
    blocked: "Viewing blocked",
    loadError: "The catalog could not be loaded",
    errorCode: "Code",
    warnings: "Warnings",
    partial_face_coverage: "The selected face has partial coverage.",
    partial_component_coverage: "Some components are omitted or remain unknown.",
    geometry_unavailable: "Geometry is unavailable for the current selection.",
    ready: "Verified geometry is available.",
    card: "Card",
    evidence: "Evidence",
    close: "Close panel",
    noCard: "No card is available for this component.",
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

  useEffect(() => {
    const components = state.viewer?.viewer.components ?? [];
    if (focusedComponentId !== null && !components.some((component) => component.component_id === focusedComponentId)) {
      setFocusedComponentId(null);
    }
  }, [focusedComponentId, state.viewer]);

  useEffect(() => {
    if (state.panel.kind !== "closed") panelRef.current?.focus();
  }, [state.panel]);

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

  const components = state.viewer?.viewer.components ?? [];
  const selectedComponent = state.selectedComponentId === null
    ? null
    : components.find((component) => component.component_id === state.selectedComponentId) ?? null;
  const effectiveFocusedComponentId = focusedComponentId !== null
    && components.some((component) => component.component_id === focusedComponentId)
    ? focusedComponentId
    : state.selectedComponentId ?? components[0]?.component_id ?? null;
  const selectedCard = state.panel.kind === "card" && state.panel.cardId !== null
    ? state.viewer?.viewer.cards.find((card) => card.card.id === state.panel.cardId) ?? null
    : null;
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
    <section aria-labelledby="board-catalog-title">
      <h2 id="board-catalog-title">{labels.title}</h2>

      <div>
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

        <fieldset>
          <legend>{labels.face}</legend>
          {(["front", "rear"] as const).map((face) => (
            <label key={face}>
              <input
                type="radio"
                name="board-face"
                value={face}
                checked={state.face === face}
                onChange={() => dispatch({ type: "selectFace", face })}
              />
              {labels[face]}
            </label>
          ))}
        </fieldset>

        <label>
          {labels.locale}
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

        <button type="button" onClick={() => dispatch({ type: "refresh" })}>{labels.refresh}</button>
      </div>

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
            <p>{state.error.message}</p>
            <p>{labels.errorCode}: <code>{state.error.code}</code></p>
          </div>
          <button type="button" onClick={() => dispatch({ type: "refresh" })}>{labels.retry}</button>
        </div>
      )}

      {state.warnings.length > 0 && (
        <aside aria-label={labels.warnings}>
          <ul>
            {state.warnings.map((warning) => (
              <li key={warning}>{labels[warning as keyof typeof labels] ?? warning}</li>
            ))}
          </ul>
        </aside>
      )}

      {state.viewer !== null && (
        <CoverageNotice
          coverage={state.viewer.viewer.coverage}
          face={state.face}
          geometryUnavailable={state.geometryUnavailable}
          locale={state.locale}
        />
      )}

      <p role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </p>

      <section aria-labelledby="catalog-component-list-title">
        <h3 id="catalog-component-list-title">{labels.components}</h3>
        {components.length === 0 ? <p>{labels.noComponents}</p> : (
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
                    {component.label}
                    {selected ? ` (${labels.currentSelection})` : ""}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {state.viewer !== null && (
        <ThreeJSViewer
          projection={state.viewer.viewer}
          face={state.face}
          selectedComponentId={state.selectedComponentId}
          onSelectComponent={(componentId) => dispatch({ type: "selectComponent", componentId })}
          locale={state.locale}
        />
      )}

      <div>
        <button
          type="button"
          disabled={state.selectedComponentId === null}
          onClick={() => state.selectedComponentId !== null && dispatch({
            type: "selectComponent",
            componentId: state.selectedComponentId,
          })}
        >
          {labels.card}
        </button>
        <button
          ref={evidenceButtonRef}
          type="button"
          onClick={() => dispatch({ type: "openEvidence" })}
        >
          {labels.evidence}
        </button>
      </div>

      {state.panel.kind !== "closed" && (
        <aside
          ref={panelRef}
          aria-label={state.panel.kind === "card" ? labels.card : labels.evidence}
          aria-live="polite"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              closePanel();
            }
          }}
        >
          {state.panel.kind === "card" && (
            selectedCard === null
              ? <p>{labels.noCard}</p>
              : <EducationalCardView projection={selectedCard} locale={state.locale} />
          )}
          {state.panel.kind === "evidence" && (
            state.evidence === null
              ? <p>{labels.loading}</p>
              : <EvidencePanel evidence={state.evidence} locale={state.locale} />
          )}
          <button type="button" onClick={closePanel}>{labels.close}</button>
        </aside>
      )}
    </section>
  );
}
