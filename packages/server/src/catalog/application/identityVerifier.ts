import {
  CATALOG_SCHEMA_VERSION,
  IDENTITY_DIMENSIONS,
  type ApplicabilityScope,
  type EvidenceState,
  type IdentityDimension,
  type IdentityDimensions,
  type QualityClass,
} from "@btc/shared";
import type { AnalysisIngestionResult } from "./analysisIngestor";

export const IDENTITY_VERIFICATION_RULES_VERSION = "identity-verification/1.0" as const;

const IDENTITY_PATHS = {
  manufacturer: "identity.manufacturer",
  family: "identity.family",
  commercial_model: "identity.commercial_model",
  physical_variant: "identity.physical_variant",
  sku: "identity.sku",
  pcb_revision: "identity.pcb_revision",
  software_identifier: "identity.software_identifier",
} as const satisfies Record<IdentityDimension, `identity.${string}`>;

const DIMENSION_BY_PATH = Object.fromEntries(
  Object.entries(IDENTITY_PATHS).map(([dimension, path]) => [path, dimension]),
) as Record<string, IdentityDimension>;

const INPUT_ATTRIBUTE_TO_DIMENSION = {
  fabricante: "manufacturer",
  familia: "family",
  modelo_comercial: "commercial_model",
  variante_fisica: "physical_variant",
  sku: "sku",
  revision_hardware: "pcb_revision",
} as const satisfies Partial<Record<string, IdentityDimension>>;

/** These dimensions identify a different physical board when their applicable values conflict. */
export const DECISIVE_IDENTITY_DIMENSIONS: ReadonlySet<IdentityDimension> = new Set([
  "manufacturer",
  "commercial_model",
  "physical_variant",
  "sku",
  "pcb_revision",
]);

export interface IdentityComparisonOptions {
  /** Separators treated like spaces during comparison. Source values are never rewritten. */
  readonly separatorCharacters?: readonly string[];
}

export interface IdentitySourceAssertion {
  readonly id: string;
  readonly source_id: string;
  readonly official: boolean;
  readonly entity_kind: "board" | "accessory";
  /** Only explicitly stated dimensions belong here. Omitted and null dimensions stay unknown. */
  readonly dimensions: Partial<IdentityDimensions>;
  readonly applicability: ApplicabilityScope;
}

export type IdentitySupportOrigin =
  | "model_assertion"
  | "official_source"
  | "nonofficial_source"
  | "identification_contradiction";

export interface IdentityValueSupport {
  readonly origin: IdentitySupportOrigin;
  readonly assertion_id: string;
  readonly source_id: string | null;
  readonly source_spelling: string;
  readonly comparison_value: string;
  readonly official: boolean;
  readonly applicability: ApplicabilityScope;
}

export interface VerifiedIdentityDimension {
  readonly dimension: IdentityDimension;
  readonly path: (typeof IDENTITY_PATHS)[IdentityDimension];
  readonly value: string | null;
  readonly comparison_value: string | null;
  readonly state: EvidenceState;
  readonly quality: QualityClass;
  readonly applicability: ApplicabilityScope;
  readonly supports: readonly IdentityValueSupport[];
}

export interface IdentityContradiction {
  readonly id: string;
  readonly dimension: IdentityDimension | null;
  readonly decisive: boolean;
  readonly kind: "incompatible_values" | "reported_by_identification" | "possible_board_change";
  readonly values: readonly IdentityValueSupport[];
}

export interface PlannerIdentityScope {
  readonly schema_version: typeof CATALOG_SCHEMA_VERSION;
  readonly rules_version: typeof IDENTITY_VERIFICATION_RULES_VERSION;
  readonly analysis_version_id: string;
  readonly board_entity_id: string;
  readonly verification: "verified" | "provisional";
  readonly applicability: ApplicabilityScope;
  readonly dimensions: readonly VerifiedIdentityDimension[];
  readonly verified_dimensions: readonly IdentityDimension[];
  readonly provisional_dimensions: readonly IdentityDimension[];
  readonly unknown_dimensions: readonly IdentityDimension[];
  readonly contradictions: readonly IdentityContradiction[];
  readonly decisive_contradictions: readonly IdentityContradiction[];
  readonly accessories: ReadonlyArray<{ readonly entity_id: string; readonly label: string | null }>;
  readonly excluded_accessory_assertion_ids: readonly string[];
  readonly inapplicable_source_assertion_ids: readonly string[];
}

interface ComparableClaim extends IdentityValueSupport {
  readonly dimension: IdentityDimension;
  readonly state: Exclude<EvidenceState, "unknown" | "contradicted" | "inferred">;
  readonly quality: QualityClass;
}

const EMPTY_SCOPE: ApplicabilityScope = {
  manufacturer: null,
  family: null,
  commercial_model: null,
  physical_variant: null,
  sku: null,
  pcb_revision: null,
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

function nonEmpty(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function comparisonRank(claim: ComparableClaim): number {
  switch (claim.state) {
    case "officially_verified": return 3;
    case "nonofficially_supported": return 2;
    case "model_asserted": return 1;
  }
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/**
 * Produces a comparison key without changing or stripping identity semantics.
 * Numeric suffixes, revision tokens, and variant terms remain part of the key.
 */
export function normalizeIdentityForComparison(
  value: string,
  options: IdentityComparisonOptions = {},
): string {
  const separators = options.separatorCharacters ?? ["-", "_"];
  let normalized = value.normalize("NFKC").trim().toLowerCase();
  for (const separator of separators) {
    if (separator.length > 0) normalized = normalized.split(separator).join(" ");
  }
  return normalized.replace(/\s+/gu, " ");
}

/**
 * Comparison key per dimension. A commercial model is equivalent with or without a leading manufacturer
 * name (or known publisher alias); revision and variant tokens are never dropped and the prefix is only
 * removed when something remains after it.
 */
export function identityComparisonKey(
  dimension: IdentityDimension,
  value: string,
  options: IdentityComparisonOptions,
  manufacturers: readonly string[],
): string {
  const normalized = normalizeIdentityForComparison(value, options);
  if (dimension !== "commercial_model") return normalized;
  const tokens = normalized.split(" ");
  let strip = 0;
  for (const name of manufacturers) {
    const prefix = normalizeIdentityForComparison(name, options).split(" ").filter((token) => token !== "");
    if (prefix.length > strip && prefix.length < tokens.length && prefix.every((token, index) => tokens[index] === token)) {
      strip = prefix.length;
    }
  }
  return tokens.slice(strip).join(" ");
}

function scopesAreCompatible(
  requested: ApplicabilityScope,
  asserted: ApplicabilityScope,
  options: IdentityComparisonOptions,
  manufacturers: readonly string[],
): boolean {
  return IDENTITY_DIMENSIONS.every((dimension) => {
    const requestedValue = requested[dimension];
    const assertedValue = asserted[dimension];
    return requestedValue === null
      || assertedValue === null
      || identityComparisonKey(dimension, requestedValue, options, manufacturers)
        === identityComparisonKey(dimension, assertedValue, options, manufacturers);
  });
}

function scopeFromDimensions(dimensions: readonly VerifiedIdentityDimension[]): ApplicabilityScope {
  const scope: ApplicabilityScope = { ...EMPTY_SCOPE };
  for (const dimension of dimensions) scope[dimension.dimension] = dimension.value;
  return scope;
}

function modelClaims(
  ingested: AnalysisIngestionResult,
  boardEntityId: string,
  options: IdentityComparisonOptions,
): ComparableClaim[] {
  const claims: ComparableClaim[] = [];
  for (const claim of ingested.claims) {
    const attribute = claim.attribute;
    if (attribute.entity_id !== boardEntityId || typeof attribute.value !== "string") continue;
    const dimension = DIMENSION_BY_PATH[attribute.path];
    if (dimension === undefined || !nonEmpty(attribute.value)) continue;
    claims.push({
      dimension,
      origin: "model_assertion",
      assertion_id: attribute.id,
      source_id: null,
      source_spelling: attribute.value,
      comparison_value: normalizeIdentityForComparison(attribute.value, options),
      official: false,
      applicability: attribute.applicability,
      state: "model_asserted",
      quality: attribute.quality,
    });
  }
  return claims;
}

function reportedContradictions(
  ingested: AnalysisIngestionResult,
  options: IdentityComparisonOptions,
): IdentityContradiction[] {
  const payload = ingested.analysis.identificationInput.payload;
  if (typeof payload !== "object" || payload === null || !("contradicciones" in payload)) return [];
  const reported = payload.contradicciones;
  if (!Array.isArray(reported)) return [];

  const contradictions: IdentityContradiction[] = [];
  for (const item of reported) {
    if (typeof item !== "object" || item === null) continue;
    const contradiction = item as {
      id?: unknown;
      atributo?: unknown;
      estado?: unknown;
      valores?: unknown;
    };
    if (contradiction.estado !== "pendiente" || typeof contradiction.atributo !== "string") continue;
    const dimension = INPUT_ATTRIBUTE_TO_DIMENSION[
      contradiction.atributo as keyof typeof INPUT_ATTRIBUTE_TO_DIMENSION
    ];
    if (dimension === undefined) continue;
    const values: IdentityValueSupport[] = [];
    if (Array.isArray(contradiction.valores)) {
      for (const [index, raw] of contradiction.valores.entries()) {
        if (typeof raw !== "object" || raw === null) continue;
        const value = (raw as { valor?: unknown }).valor;
        if (typeof value !== "string" || !nonEmpty(value)) continue;
        values.push({
          origin: "identification_contradiction",
          assertion_id: `${String(contradiction.id ?? "reported")}:${index}`,
          source_id: null,
          source_spelling: value,
          comparison_value: normalizeIdentityForComparison(value, options),
          official: false,
          applicability: { ...EMPTY_SCOPE },
        });
      }
    }
    contradictions.push({
      id: `reported:${String(contradiction.id ?? contradictions.length + 1)}`,
      dimension,
      decisive: DECISIVE_IDENTITY_DIMENSIONS.has(dimension),
      kind: "reported_by_identification",
      values,
    });
  }
  return contradictions;
}

/**
 * Verifies only explicit identity claims. It does not mutate ingestion output,
 * infer omitted dimensions, or allow accessory assertions into board scope.
 */
export class IdentityVerifier {
  constructor(private readonly options: IdentityComparisonOptions = {}) {}

  verify(
    ingested: AnalysisIngestionResult,
    sourceAssertions: readonly IdentitySourceAssertion[] = [],
    /** Publisher names and aliases (registry/descriptors) that may prefix a commercial model. */
    knownManufacturers: readonly string[] = [],
  ): PlannerIdentityScope {
    const boards = ingested.analysis.entities.filter((entity) => entity.kind === "board");
    if (boards.length !== 1) {
      throw new Error(`IdentityVerifier requires exactly one board entity; received ${boards.length}`);
    }
    const board = boards[0]!;
    const baseClaims = modelClaims(ingested, board.id, this.options);
    const requestedScope: ApplicabilityScope = { ...EMPTY_SCOPE };
    for (const claim of baseClaims) requestedScope[claim.dimension] = claim.source_spelling;
    const manufacturers = [
      ...knownManufacturers,
      ...baseClaims.filter((claim) => claim.dimension === "manufacturer").map((claim) => claim.source_spelling),
    ];

    const excludedAccessoryAssertionIds: string[] = [];
    const inapplicableSourceAssertionIds: string[] = [];
    const claims = [...baseClaims];

    for (const assertion of sourceAssertions) {
      if (assertion.entity_kind === "accessory") {
        excludedAccessoryAssertionIds.push(assertion.id);
        continue;
      }
      if (!scopesAreCompatible(requestedScope, assertion.applicability, this.options, manufacturers)) {
        inapplicableSourceAssertionIds.push(assertion.id);
        continue;
      }
      for (const dimension of IDENTITY_DIMENSIONS) {
        const value = assertion.dimensions[dimension];
        if (!nonEmpty(value)) continue;
        claims.push({
          dimension,
          origin: assertion.official ? "official_source" : "nonofficial_source",
          assertion_id: assertion.id,
          source_id: assertion.source_id,
          source_spelling: value,
          comparison_value: normalizeIdentityForComparison(value, this.options),
          official: assertion.official,
          applicability: assertion.applicability,
          state: assertion.official ? "officially_verified" : "nonofficially_supported",
          quality: "direct_exact",
        });
      }
    }

    const contradictions = reportedContradictions(ingested, this.options);
    const payload = ingested.analysis.identificationInput.payload;
    if (
      typeof payload === "object"
      && payload !== null
      && "posible_cambio_de_placa" in payload
      && payload.posible_cambio_de_placa === true
    ) {
      contradictions.push({
        id: "reported:possible-board-change",
        dimension: null,
        decisive: true,
        kind: "possible_board_change",
        values: [],
      });
    }

    const dimensions: VerifiedIdentityDimension[] = [];
    for (const dimension of IDENTITY_DIMENSIONS) {
      const dimensionClaims = claims.filter((claim) => claim.dimension === dimension);
      // Equivalence key: a model with or without a leading manufacturer/publisher name is the same model.
      const comparisonValues = unique(dimensionClaims.map((claim) =>
        identityComparisonKey(dimension, claim.source_spelling, this.options, manufacturers)));
      const reportedForDimension = contradictions.some((item) => item.dimension === dimension);

      if (comparisonValues.length > 1) {
        contradictions.push({
          id: `identity-conflict:${dimension}`,
          dimension,
          decisive: DECISIVE_IDENTITY_DIMENSIONS.has(dimension),
          kind: "incompatible_values",
          values: dimensionClaims,
        });
      }

      if (comparisonValues.length > 1 || reportedForDimension) {
        dimensions.push({
          dimension,
          path: IDENTITY_PATHS[dimension],
          value: null,
          comparison_value: null,
          state: "contradicted",
          quality: "unassessed",
          applicability: { ...EMPTY_SCOPE },
          supports: dimensionClaims,
        });
        continue;
      }

      if (dimensionClaims.length === 0) {
        dimensions.push({
          dimension,
          path: IDENTITY_PATHS[dimension],
          value: null,
          comparison_value: null,
          state: "unknown",
          quality: "unassessed",
          applicability: { ...EMPTY_SCOPE },
          supports: [],
        });
        continue;
      }

      // Highest evidence rank first; among equivalent spellings keep the fuller (manufacturer-qualified) one.
      const termCount = (claim: ComparableClaim) => claim.comparison_value.split(" ").length;
      const selected = [...dimensionClaims].sort((left, right) => comparisonRank(right) - comparisonRank(left))[0]!;
      const fullest = dimensionClaims.reduce((best, claim) => (termCount(claim) > termCount(best) ? claim : best), selected);
      dimensions.push({
        dimension,
        path: IDENTITY_PATHS[dimension],
        value: dimension === "commercial_model" ? fullest.source_spelling : selected.source_spelling,
        comparison_value: selected.comparison_value,
        state: selected.state,
        quality: selected.quality,
        applicability: selected.applicability,
        supports: dimensionClaims,
      });
    }

    const verifiedDimensions = dimensions
      .filter((dimension) => dimension.state === "officially_verified")
      .map((dimension) => dimension.dimension);
    const provisionalDimensions = dimensions
      .filter((dimension) => dimension.state === "model_asserted" || dimension.state === "nonofficially_supported")
      .map((dimension) => dimension.dimension);
    const unknownDimensions = dimensions
      .filter((dimension) => dimension.state === "unknown")
      .map((dimension) => dimension.dimension);
    const decisiveContradictions = contradictions.filter((contradiction) => contradiction.decisive);
    const requiredVerified = ["manufacturer", "commercial_model"].every((required) =>
      dimensions.some((dimension) => dimension.dimension === required && dimension.state === "officially_verified")
    );
    const allKnownDimensionsVerified = dimensions.every((dimension) =>
      dimension.state === "officially_verified" || dimension.state === "unknown"
    );

    return {
      schema_version: CATALOG_SCHEMA_VERSION,
      rules_version: IDENTITY_VERIFICATION_RULES_VERSION,
      analysis_version_id: ingested.analysis.analysis.id,
      board_entity_id: board.id,
      verification: requiredVerified && allKnownDimensionsVerified && contradictions.length === 0
        ? "verified"
        : "provisional",
      applicability: scopeFromDimensions(dimensions),
      dimensions,
      verified_dimensions: verifiedDimensions,
      provisional_dimensions: provisionalDimensions,
      unknown_dimensions: unknownDimensions,
      contradictions,
      decisive_contradictions: decisiveContradictions,
      accessories: ingested.analysis.entities
        .filter((entity) => entity.kind === "accessory")
        .map((entity) => ({ entity_id: entity.id, label: entity.label })),
      excluded_accessory_assertion_ids: excludedAccessoryAssertionIds,
      inapplicable_source_assertion_ids: inapplicableSourceAssertionIds,
    };
  }
}
