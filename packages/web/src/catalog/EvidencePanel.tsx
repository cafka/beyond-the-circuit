import type {
  CatalogEvidenceResponse,
  CatalogSourceLink,
  EducationalCardLocale,
  EvidenceState,
  TechnicalAttribute,
} from "@btc/shared";
import {
  ApplicabilityView,
  formatTechnicalValue,
  isSafeHttpsSourceLocator,
} from "./presentation";

export interface EvidencePanelProps {
  readonly evidence: CatalogEvidenceResponse;
  readonly locale: EducationalCardLocale;
}

const SECTION_STATES: readonly EvidenceState[] = [
  "officially_verified",
  "nonofficially_supported",
  "inferred",
  "contradicted",
  "unknown",
  "model_asserted",
];

const LABELS = {
  es: {
    title: "Panel de evidencia",
    sections: {
      officially_verified: "Verificada oficialmente",
      nonofficially_supported: "Respaldada por fuente no oficial",
      inferred: "Inferida",
      contradicted: "Contradicha",
      unknown: "Desconocida",
      model_asserted: "Afirmada por un modelo, sin verificación documental",
    },
    empty: "No hay atributos en esta sección.",
    unavailable: "Valor no disponible",
    quality: "Calidad",
    source: "Fuente",
    official: "oficial",
    nonOfficial: "no oficial",
    linkUnavailable: "enlace HTTPS no disponible",
  },
  en: {
    title: "Evidence panel",
    sections: {
      officially_verified: "Officially verified",
      nonofficially_supported: "Supported by a non-official source",
      inferred: "Inferred",
      contradicted: "Contradicted",
      unknown: "Unknown",
      model_asserted: "Model asserted, without documentary verification",
    },
    empty: "No attributes are available in this section.",
    unavailable: "Value unavailable",
    quality: "Quality",
    source: "Source",
    official: "official",
    nonOfficial: "non-official",
    linkUnavailable: "HTTPS link unavailable",
  },
} as const;

function SourceReference({ source, locale }: {
  readonly source: CatalogSourceLink;
  readonly locale: EducationalCardLocale;
}) {
  const labels = LABELS[locale];
  const status = source.official ? labels.official : labels.nonOfficial;
  return (
    <li>
      {isSafeHttpsSourceLocator(source.locator) ? (
        <a href={source.locator} target="_blank" rel="noreferrer">
          {labels.source}: {source.publisher} ({status})
        </a>
      ) : (
        <span>{labels.source}: {source.publisher} ({status}, {labels.linkUnavailable})</span>
      )}
      <ApplicabilityView scope={source.applicability} locale={locale} compact />
    </li>
  );
}

function AttributeEvidence({
  attribute,
  response,
  locale,
}: {
  readonly attribute: TechnicalAttribute;
  readonly response: CatalogEvidenceResponse;
  readonly locale: EducationalCardLocale;
}) {
  const labels = LABELS[locale];
  const value = formatTechnicalValue(attribute.value, attribute.unit);
  const sourceIds = new Set(
    response.evidence_records
      .filter((record) => record.attribute_id === attribute.id && attribute.evidence_ids.includes(record.id))
      .flatMap((record) => record.source_id === null ? [] : [record.source_id]),
  );
  const sources = response.sources.filter((source) => sourceIds.has(source.source_id));

  return (
    <li>
      <h4>{attribute.path}</h4>
      <p>{value ?? labels.unavailable}</p>
      <p>{labels.quality}: {attribute.quality}</p>
      <ApplicabilityView scope={attribute.applicability} locale={locale} />
      {sources.length > 0 && (
        <ul>{sources.map((source) => <SourceReference key={source.source_id} source={source} locale={locale} />)}</ul>
      )}
    </li>
  );
}

export function EvidencePanel({ evidence, locale }: EvidencePanelProps) {
  const labels = LABELS[locale];
  return (
    <article aria-labelledby="catalog-evidence-panel-title">
      <h3 id="catalog-evidence-panel-title">{labels.title}</h3>
      <ApplicabilityView scope={evidence.applicability} locale={locale} />
      {SECTION_STATES.map((state) => {
        const attributes = evidence.attributes.filter((attribute) => attribute.state === state);
        return (
          <section key={state} aria-labelledby={`evidence-state-${state}`}>
            <h4 id={`evidence-state-${state}`}>{labels.sections[state]}</h4>
            {attributes.length === 0 ? <p>{labels.empty}</p> : (
              <ul>
                {attributes.map((attribute) => (
                  <AttributeEvidence
                    key={attribute.id}
                    attribute={attribute}
                    response={evidence}
                    locale={locale}
                  />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </article>
  );
}
