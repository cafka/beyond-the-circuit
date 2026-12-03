import type { ApplicabilityScope, EducationalCardLocale, TechnicalAttributeValue } from "@btc/shared";

const SCOPE_LABELS = {
  es: {
    title: "Aplicabilidad",
    empty: "La fuente no especifica un alcance más preciso.",
    manufacturer: "Fabricante",
    family: "Familia",
    commercial_model: "Modelo comercial",
    physical_variant: "Variante física",
    sku: "SKU",
    pcb_revision: "Revisión de PCB",
    software_identifier: "Identificador de software",
    valid_from: "Válido desde",
    valid_to: "Válido hasta",
  },
  en: {
    title: "Applicability",
    empty: "The source does not specify a narrower scope.",
    manufacturer: "Manufacturer",
    family: "Family",
    commercial_model: "Commercial model",
    physical_variant: "Physical variant",
    sku: "SKU",
    pcb_revision: "PCB revision",
    software_identifier: "Software identifier",
    valid_from: "Valid from",
    valid_to: "Valid until",
  },
} as const;

export function isSafeHttpsSourceLocator(locator: string | null): locator is string {
  if (locator === null) return false;
  try {
    const url = new URL(locator);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

export function formatTechnicalValue(value: TechnicalAttributeValue, unit: string | null): string | null {
  if (value === null) return null;
  const formatted = Array.isArray(value) ? value.join(", ") : String(value);
  return unit === null ? formatted : `${formatted} ${unit}`;
}

export interface ApplicabilityViewProps {
  readonly scope: ApplicabilityScope;
  readonly locale: EducationalCardLocale;
  readonly compact?: boolean;
}

export function ApplicabilityView({ scope, locale, compact = false }: ApplicabilityViewProps) {
  const labels = SCOPE_LABELS[locale];
  const entries = (Object.entries(scope) as Array<[keyof ApplicabilityScope, string | null]>)
    .filter((entry): entry is [keyof ApplicabilityScope, string] => entry[1] !== null);

  return (
    <div>
      {!compact && <h5>{labels.title}</h5>}
      {entries.length === 0 ? (
        <p>{labels.empty}</p>
      ) : (
        <dl>
          {entries.map(([name, value]) => (
            <div key={name}>
              <dt>{labels[name]}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
