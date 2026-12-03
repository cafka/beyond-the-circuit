import type { BoardFace, CoverageSummary, EducationalCardLocale } from "@btc/shared";

export interface CoverageNoticeProps {
  readonly coverage: CoverageSummary;
  readonly face: BoardFace;
  readonly geometryUnavailable: boolean;
  readonly locale: EducationalCardLocale;
}

const LABELS = {
  es: {
    title: "Cobertura disponible",
    face: "Cobertura de la cara",
    complete: "completa",
    partial: "parcial",
    unavailable: "no disponible",
    geometryUnavailable: "La geometría no está disponible para la selección actual.",
    supported: "Componentes respaldados",
    total: "total del manifiesto",
    noManifest: "No hay un total de manifiesto disponible.",
    omitted: "Componentes omitidos",
    unknown: "Componentes con cobertura desconocida",
    unknownRegions: "Regiones desconocidas",
    none: "ninguno",
  },
  en: {
    title: "Available coverage",
    face: "Face coverage",
    complete: "complete",
    partial: "partial",
    unavailable: "unavailable",
    geometryUnavailable: "Geometry is unavailable for the current selection.",
    supported: "Supported components",
    total: "manifest total",
    noManifest: "No manifest total is available.",
    omitted: "Omitted components",
    unknown: "Components with unknown coverage",
    unknownRegions: "Unknown regions",
    none: "none",
  },
} as const;

function identifiers(values: readonly string[], empty: string): string {
  return values.length === 0 ? empty : values.join(", ");
}

export function CoverageNotice({ coverage, face, geometryUnavailable, locale }: CoverageNoticeProps) {
  const labels = LABELS[locale];
  const faceCoverage = coverage.faces[face];
  const componentCoverage = coverage.components;

  return (
    <aside aria-labelledby="catalog-coverage-title" role="status">
      <h3 id="catalog-coverage-title">{labels.title}</h3>
      <p>{labels.face}: {labels[faceCoverage.state]}</p>
      {geometryUnavailable && <p>{labels.geometryUnavailable}</p>}
      {faceCoverage.unknown_region_ids.length > 0 && (
        <p>{labels.unknownRegions}: {faceCoverage.unknown_region_ids.join(", ")}</p>
      )}
      <p>
        {labels.supported}: {componentCoverage.supported_component_ids.length}
        {componentCoverage.manifest_component_count === null
          ? `. ${labels.noManifest}`
          : ` / ${componentCoverage.manifest_component_count} (${labels.total})`}
      </p>
      <p>{labels.omitted}: {identifiers(componentCoverage.omitted_component_ids, labels.none)}</p>
      <p>{labels.unknown}: {identifiers(componentCoverage.unknown_component_ids, labels.none)}</p>
    </aside>
  );
}
