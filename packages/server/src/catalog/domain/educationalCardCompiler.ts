import {
  EducationalCardProjectionSchema,
  type ApplicabilityScope,
  type ContradictionRecord,
  type EducationalCardLocale,
  type EducationalCardProjection,
  type EducationalEvidenceLink,
  type EvidenceRecord,
  type SourceRecord,
  type TechnicalAttribute,
  type TechnicalAttributePath,
  type TechnicalAttributeValue,
} from "@btc/shared";

const LABELS = {
  "identity.manufacturer": { es: "Fabricante", en: "Manufacturer" },
  "identity.family": { es: "Familia", en: "Family" },
  "identity.commercial_model": { es: "Modelo comercial", en: "Commercial model" },
  "identity.physical_variant": { es: "Variante física", en: "Physical variant" },
  "identity.sku": { es: "SKU", en: "SKU" },
  "identity.pcb_revision": { es: "Revisión de PCB", en: "PCB revision" },
  "identity.software_identifier": { es: "Identificador de software", en: "Software identifier" },
  "accessory.name": { es: "Accesorio", en: "Accessory" },
  "dimensions.width": { es: "Ancho", en: "Width" },
  "dimensions.height": { es: "Altura", en: "Height" },
  "dimensions.length": { es: "Longitud", en: "Length" },
  "dimensions.thickness": { es: "Espesor", en: "Thickness" },
  "position.x": { es: "Posición X", en: "X position" },
  "position.y": { es: "Posición Y", en: "Y position" },
  "position.z": { es: "Posición Z", en: "Z position" },
  "orientation.rotation_x": { es: "Rotación X", en: "X rotation" },
  "orientation.rotation_y": { es: "Rotación Y", en: "Y rotation" },
  "orientation.rotation_z": { es: "Rotación Z", en: "Z rotation" },
  "material.name": { es: "Material", en: "Material" },
  "face.name": { es: "Cara", en: "Face" },
  "connector.type": { es: "Tipo de conector", en: "Connector type" },
  "connector.pin_count": { es: "Cantidad de pines", en: "Pin count" },
  "connector.pitch": { es: "Paso", en: "Pitch" },
  "component.name": { es: "Nombre", en: "Name" },
  "component.part_number": { es: "Número de pieza", en: "Part number" },
  "component.function": { es: "Función documentada", en: "Documented function" },
  "component.onboard": { es: "Integrado en la placa", en: "Onboard" },
  "label.text": { es: "Etiqueta", en: "Label" },
  "file.kind": { es: "Tipo de archivo", en: "File kind" },
  "file.media_type": { es: "Tipo de medio", en: "Media type" },
  "file.checksum": { es: "Suma de comprobación", en: "Checksum" },
} as const satisfies Record<TechnicalAttributePath, Record<EducationalCardLocale, string>>;

export const EDUCATIONAL_CARD_COMPILER_RULES_VERSION = "educational-card-compiler/1.0" as const;

export interface EducationalCardCompilationInput {
  readonly schemaVersion: TechnicalAttribute["schema_version"];
  readonly cardId: string;
  readonly componentId: string;
  readonly componentName: string;
  readonly locale: EducationalCardLocale;
  readonly activeAttributes: readonly TechnicalAttribute[];
  readonly claimAttributes?: readonly TechnicalAttribute[];
  readonly evidenceRecords: readonly EvidenceRecord[];
  readonly sources: readonly SourceRecord[];
  readonly contradictions: readonly ContradictionRecord[];
  readonly coverageIsPartial?: boolean;
}

export class EducationalCardCompilationError extends Error {
  constructor(
    readonly code:
      | "duplicate_evidence"
      | "duplicate_source"
      | "missing_evidence"
      | "missing_source"
      | "missing_contradiction",
    message: string,
  ) {
    super(message);
    this.name = "EducationalCardCompilationError";
  }
}

function compareByPathAndId(left: TechnicalAttribute, right: TechnicalAttribute): number {
  return left.path.localeCompare(right.path) || left.id.localeCompare(right.id);
}

function equalScope(left: ApplicabilityScope, right: ApplicabilityScope): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function formatValue(value: Exclude<TechnicalAttributeValue, null>, unit: TechnicalAttribute["unit"]): string {
  const protectedValue = Array.isArray(value) ? value.join("; ") : String(value);
  return unit === null ? protectedValue : `${protectedValue} ${unit}`;
}

function labelFor(path: TechnicalAttributePath, locale: EducationalCardLocale): string {
  return LABELS[path][locale];
}

function claimText(attribute: TechnicalAttribute, locale: EducationalCardLocale): string {
  if (attribute.value === null) throw new Error("A projected educational claim requires a value");
  const text = `${labelFor(attribute.path, locale)}: ${formatValue(attribute.value, attribute.unit)}.`;
  if (attribute.state !== "inferred") return text;
  return locale === "es" ? `Inferido: ${text}` : `Inferred: ${text}`;
}

function unknownDescription(attribute: TechnicalAttribute, locale: EducationalCardLocale): string {
  const label = labelFor(attribute.path, locale);
  return locale === "es"
    ? `Sin datos documentados: ${label}.`
    : `No documented data: ${label}.`;
}

function contradictionDescription(attribute: TechnicalAttribute, locale: EducationalCardLocale): string {
  const label = labelFor(attribute.path, locale);
  return locale === "es"
    ? `Hay afirmaciones contradictorias sin resolver para ${label}.`
    : `There are unresolved contradictory claims for ${label}.`;
}

function summaryFor(
  locale: EducationalCardLocale,
  claimCount: number,
  unknownCount: number,
  contradictionCount: number,
  partial: boolean,
): string {
  if (claimCount === 0 && unknownCount === 0 && contradictionCount === 0) {
    return locale === "es"
      ? "Cobertura parcial: no hay afirmaciones técnicas activas respaldadas para este componente."
      : "Partial coverage: no supported active technical claims are available for this component.";
  }

  if (partial || unknownCount > 0 || contradictionCount > 0) {
    return locale === "es"
      ? `Cobertura parcial: ${claimCount} afirmaciones respaldadas; ${unknownCount} datos desconocidos; ${contradictionCount} contradicciones sin resolver.`
      : `Partial coverage: ${claimCount} supported claims; ${unknownCount} unknown items; ${contradictionCount} unresolved contradictions.`;
  }

  return locale === "es"
    ? `${claimCount} afirmaciones técnicas respaldadas.`
    : `${claimCount} supported technical claims.`;
}

function uniqueMap<T extends { readonly id: string }>(
  values: readonly T[],
  duplicateCode: "duplicate_evidence" | "duplicate_source",
): ReadonlyMap<string, T> {
  const result = new Map<string, T>();
  for (const value of values) {
    if (result.has(value.id)) {
      throw new EducationalCardCompilationError(duplicateCode, `Duplicate record ${value.id}`);
    }
    result.set(value.id, value);
  }
  return result;
}

/** Pure deterministic compiler. It formats active resolved data and never creates technical facts. */
export class EducationalCardCompiler {
  compile(input: EducationalCardCompilationInput): EducationalCardProjection {
    const evidenceById = uniqueMap(input.evidenceRecords, "duplicate_evidence");
    const sourceById = uniqueMap(input.sources, "duplicate_source");
    const attributes = input.activeAttributes
      .filter((attribute) => attribute.entity_id === input.componentId)
      .slice()
      .sort(compareByPathAndId);
    const attributesById = new Map([
      ...(input.claimAttributes ?? []),
      ...attributes,
    ].map((attribute) => [attribute.id, attribute]));

    const officiallyVerified: Array<Record<string, unknown>> = [];
    const nonofficiallySupported: Array<Record<string, unknown>> = [];
    const inferred: Array<Record<string, unknown>> = [];
    const unknowns: Array<Record<string, unknown>> = [];
    const contradictionItems: Array<Record<string, unknown>> = [];
    const usedSourceIds = new Set<string>();
    let omittedActiveCount = 0;

    const evidenceLinks = (ids: readonly string[]): EducationalEvidenceLink[] => ids
      .slice()
      .sort()
      .map((id) => {
        const evidence = evidenceById.get(id);
        if (evidence === undefined) {
          throw new EducationalCardCompilationError("missing_evidence", `Evidence ${id} was not provided`);
        }
        if (evidence.source_id !== null && !sourceById.has(evidence.source_id)) {
          throw new EducationalCardCompilationError("missing_source", `Source ${evidence.source_id} was not provided`);
        }
        if (evidence.source_id !== null) usedSourceIds.add(evidence.source_id);
        return {
          evidence_id: evidence.id,
          source_id: evidence.source_id,
          artifact_id: evidence.artifact_id,
          source_pointer: evidence.source_pointer,
          applicability: evidence.applicability,
        };
      });

    for (const attribute of attributes) {
      if (attribute.state === "unknown") {
        unknowns.push({
          attribute_id: attribute.id,
          label: labelFor(attribute.path, input.locale),
          description: unknownDescription(attribute, input.locale),
          applicability: attribute.applicability,
        });
        continue;
      }

      if (attribute.state === "contradicted") {
        const matching = input.contradictions
          .filter((contradiction) => contradiction.status === "unresolved"
            && contradiction.affected_path === attribute.path
            && equalScope(contradiction.applicability, attribute.applicability)
            && contradiction.affected_attribute_ids.some((id) => {
              const affected = attributesById.get(id);
              return affected?.entity_id === input.componentId
                || input.evidenceRecords.some((evidence) => evidence.attribute_id === id);
            }))
          .slice()
          .sort((left, right) => left.id.localeCompare(right.id));
        if (matching.length === 0) {
          throw new EducationalCardCompilationError(
            "missing_contradiction",
            `Contradicted attribute ${attribute.id} has no unresolved contradiction record`,
          );
        }
        for (const contradiction of matching) {
          const links = evidenceLinks(contradiction.claim_evidence_ids);
          contradictionItems.push({
            contradiction_id: contradiction.id,
            attribute_id: attribute.id,
            description: contradictionDescription(attribute, input.locale),
            applicability: contradiction.applicability,
            evidence_ids: links.map((link) => link.evidence_id),
            source_ids: [...new Set(links.flatMap((link) => link.source_id === null ? [] : [link.source_id]))].sort(),
            evidence_links: links,
          });
        }
        continue;
      }

      if (attribute.state === "model_asserted") {
        omittedActiveCount += 1;
        continue;
      }

      const links = evidenceLinks(attribute.evidence_ids);
      const sourceIds = [...new Set(links.flatMap((link) => link.source_id === null ? [] : [link.source_id]))].sort();
      if (sourceIds.length === 0) {
        throw new EducationalCardCompilationError(
          "missing_source",
          `Educational claim ${attribute.id} has no documentation source`,
        );
      }
      const claim = {
        id: attribute.id,
        attribute_id: attribute.id,
        evidence_state: attribute.state,
        text: claimText(attribute, input.locale),
        applicability: attribute.applicability,
        evidence_ids: links.map((link) => link.evidence_id),
        source_ids: sourceIds,
        evidence_links: links,
      };
      if (attribute.state === "officially_verified") officiallyVerified.push(claim);
      if (attribute.state === "nonofficially_supported") nonofficiallySupported.push(claim);
      if (attribute.state === "inferred") inferred.push(claim);
    }

    const claimIds = [...officiallyVerified, ...nonofficiallySupported, ...inferred]
      .map((claim) => String(claim.id));
    const sourceLinks = [...usedSourceIds]
      .sort()
      .map((sourceId) => {
        const source = sourceById.get(sourceId)!;
        return {
          source_id: source.id,
          label: source.publisher,
          locator: source.locator,
          applicability: source.applicability,
        };
      });
    const partial = input.coverageIsPartial === true
      || omittedActiveCount > 0
      || unknowns.length > 0
      || contradictionItems.length > 0
      || claimIds.length === 0;

    return EducationalCardProjectionSchema.parse({
      schema_version: input.schemaVersion,
      card: {
        schema_version: input.schemaVersion,
        id: input.cardId,
        component_id: input.componentId,
        locale: input.locale,
        title: input.componentName,
        summary: summaryFor(
          input.locale,
          claimIds.length,
          unknowns.length,
          contradictionItems.length,
          partial,
        ),
        claim_ids: claimIds,
        unknown_attribute_ids: unknowns.map((unknown) => String(unknown.attribute_id)),
        contradiction_ids: contradictionItems.map((item) => String(item.contradiction_id)),
        source_ids: sourceLinks.map((source) => source.source_id),
      },
      sections: {
        officially_verified: officiallyVerified,
        nonofficially_supported: nonofficiallySupported,
        inferred,
        contradictions: contradictionItems,
        unknowns,
      },
      source_links: sourceLinks,
    });
  }
}
