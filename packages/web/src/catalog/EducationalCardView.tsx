import type {
  EducationalCardLocale,
  EducationalCardProjection,
  EducationalSourceLink,
} from "@btc/shared";
import { ApplicabilityView, isSafeHttpsSourceLocator } from "./presentation";

export interface EducationalCardViewProps {
  readonly projection: EducationalCardProjection;
  readonly locale: EducationalCardLocale;
}

const LABELS = {
  es: {
    official: "Información verificada oficialmente",
    nonOfficial: "Información respaldada por fuentes no oficiales",
    inferred: "Inferencias",
    contradicted: "Contradicciones",
    unknown: "Datos desconocidos",
    sources: "Fuentes",
    empty: "No hay información en esta sección.",
    noHttpsSources: "No hay enlaces HTTPS disponibles para mostrar.",
    source: "Fuente",
  },
  en: {
    official: "Officially verified information",
    nonOfficial: "Non-officially supported information",
    inferred: "Inferences",
    contradicted: "Contradictions",
    unknown: "Unknown data",
    sources: "Sources",
    empty: "No information is available in this section.",
    noHttpsSources: "No HTTPS links are available to display.",
    source: "Source",
  },
} as const;

function SourceLink({ source, locale }: {
  readonly source: EducationalSourceLink;
  readonly locale: EducationalCardLocale;
}) {
  const labels = LABELS[locale];
  if (!isSafeHttpsSourceLocator(source.locator)) return null;
  return (
    <li>
      <a href={source.locator} target="_blank" rel="noreferrer">
        {labels.source}: {source.label}
      </a>
      <ApplicabilityView scope={source.applicability} locale={locale} compact />
    </li>
  );
}

export function EducationalCardView({ projection, locale }: EducationalCardViewProps) {
  const labels = LABELS[locale];
  const sourceById = new Map(projection.source_links.map((source) => [source.source_id, source]));
  const safeSources = projection.source_links.filter((source) => isSafeHttpsSourceLocator(source.locator));
  const claimSections = [
    ["official", labels.official, projection.sections.officially_verified],
    ["non-official", labels.nonOfficial, projection.sections.nonofficially_supported],
    ["inferred", labels.inferred, projection.sections.inferred],
  ] as const;

  return (
    <article aria-labelledby={`educational-card-${projection.card.id}`}>
      <h3 id={`educational-card-${projection.card.id}`}>{projection.card.title}</h3>
      <p>{projection.card.summary}</p>

      {claimSections.map(([key, heading, claims]) => (
        <section key={key} aria-labelledby={`${projection.card.id}-${key}`}>
          <h4 id={`${projection.card.id}-${key}`}>{heading}</h4>
          {claims.length === 0 ? <p>{labels.empty}</p> : (
            <ul>
              {claims.map((claim) => (
                <li key={claim.id}>
                  <p>{claim.text}</p>
                  <ApplicabilityView scope={claim.applicability} locale={locale} />
                  <ul>
                    {claim.source_ids.map((sourceId) => {
                      const source = sourceById.get(sourceId);
                      return source === undefined ? null : (
                        <SourceLink key={sourceId} source={source} locale={locale} />
                      );
                    })}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}

      <section aria-labelledby={`${projection.card.id}-contradictions`}>
        <h4 id={`${projection.card.id}-contradictions`}>{labels.contradicted}</h4>
        {projection.sections.contradictions.length === 0 ? <p>{labels.empty}</p> : (
          <ul>
            {projection.sections.contradictions.map((contradiction) => (
              <li key={contradiction.contradiction_id}>
                <p>{contradiction.description}</p>
                <ApplicabilityView scope={contradiction.applicability} locale={locale} />
                <ul>
                  {contradiction.source_ids.map((sourceId) => {
                    const source = sourceById.get(sourceId);
                    return source === undefined ? null : (
                      <SourceLink key={sourceId} source={source} locale={locale} />
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby={`${projection.card.id}-unknowns`}>
        <h4 id={`${projection.card.id}-unknowns`}>{labels.unknown}</h4>
        {projection.sections.unknowns.length === 0 ? <p>{labels.empty}</p> : (
          <ul>
            {projection.sections.unknowns.map((unknown) => (
              <li key={unknown.attribute_id}>
                <p>{unknown.description}</p>
                <ApplicabilityView scope={unknown.applicability} locale={locale} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby={`${projection.card.id}-sources`}>
        <h4 id={`${projection.card.id}-sources`}>{labels.sources}</h4>
        {safeSources.length === 0 ? <p>{labels.noHttpsSources}</p> : (
          <ul>{safeSources.map((source) => <SourceLink key={source.source_id} source={source} locale={locale} />)}</ul>
        )}
      </section>
    </article>
  );
}
