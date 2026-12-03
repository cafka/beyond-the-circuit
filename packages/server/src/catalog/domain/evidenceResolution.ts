import { randomUUID } from "node:crypto";
import {
  CATALOG_SCHEMA_VERSION,
  ContradictionRecordSchema,
  EvidenceRecordSchema,
  TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1,
  TechnicalAttributeSchema,
  type ApplicabilityScope,
  type ContradictionRecord,
  type ContradictionResolution,
  type EvidencePolarity,
  type EvidenceRecord,
  type QualityClass,
  type SourceRecord,
  type TechnicalAttribute,
  type TechnicalAttributePath,
  type TechnicalAttributeValue,
  type TechnicalUnit,
  type TechnicalValueType,
} from "@btc/shared";

export const EVIDENCE_RESOLUTION_RULES_VERSION = "evidence-resolution/1.0" as const;

const SCOPE_FIELDS = [
  "manufacturer",
  "family",
  "commercial_model",
  "physical_variant",
  "sku",
  "pcb_revision",
  "software_identifier",
  "valid_from",
  "valid_to",
] as const satisfies readonly (keyof ApplicabilityScope)[];

export type EvidenceClaim = Readonly<{
  analysisVersionId: string;
  attribute: TechnicalAttribute;
  evidenceRecords: readonly EvidenceRecord[];
}>;

export type NormalizationIdKind = "attribute" | "evidence";
export type ResolutionIdKind = "active_attribute" | "inferred_attribute" | "contradiction" | "resolution";

interface ClaimInputBase {
  readonly analysisVersionId: string;
  readonly entityId: string;
  readonly path: TechnicalAttributePath;
  readonly value: TechnicalAttributeValue;
  readonly applicability: ApplicabilityScope;
  readonly sourcePointer: string | null;
  readonly artifactId: string | null;
  readonly polarity?: EvidencePolarity;
}

export interface ModelAssertionInput extends ClaimInputBase {
  readonly kind: "model_assertion";
}

export interface DocumentedFindingInput extends ClaimInputBase {
  readonly kind: "documented_finding";
  readonly source: SourceRecord;
}

export type EvidenceNormalizationInput = ModelAssertionInput | DocumentedFindingInput;

export interface EvidenceNormalizerOptions {
  readonly nextId?: (kind: NormalizationIdKind) => string;
}

export class EvidenceNormalizationError extends Error {
  constructor(
    readonly code:
      | "analysis_mismatch"
      | "inapplicable_source_scope"
      | "source_not_accessed"
      | "invalid_value",
    message: string,
  ) {
    super(message);
    this.name = "EvidenceNormalizationError";
  }
}

function defaultNormalizationId(kind: NormalizationIdKind): string {
  return `${kind}-${randomUUID()}`;
}

function defaultResolutionId(kind: ResolutionIdKind): string {
  return `${kind}-${randomUUID()}`;
}

function valuesEqual(left: TechnicalAttributeValue, right: TechnicalAttributeValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Null scope dimensions are broad. A narrower finding may not broaden its source scope. */
export function scopeContains(outer: ApplicabilityScope, inner: ApplicabilityScope): boolean {
  return SCOPE_FIELDS.every((field) => outer[field] === null || outer[field] === inner[field]);
}

/** Two scopes overlap unless they contain an explicit incompatible discriminator. */
export function scopesOverlap(left: ApplicabilityScope, right: ApplicabilityScope): boolean {
  return SCOPE_FIELDS.every((field) => (
    left[field] === null || right[field] === null || left[field] === right[field]
  ));
}

/** A scoped claim applies only when every discriminator it states is known and equal in the target. */
export function claimAppliesTo(claim: ApplicabilityScope, target: ApplicabilityScope): boolean {
  return SCOPE_FIELDS.every((field) => claim[field] === null || claim[field] === target[field]);
}

function scopeSpecificity(scope: ApplicabilityScope): number {
  return SCOPE_FIELDS.reduce((count, field) => count + (scope[field] === null ? 0 : 1), 0);
}

function qualityFor(input: EvidenceNormalizationInput): QualityClass {
  if (input.kind === "model_assertion") return "unassessed";
  return JSON.stringify(input.applicability) === JSON.stringify(input.source.applicability)
    ? "direct_exact"
    : "direct_scoped";
}

/**
 * Converts one preserved assertion or inspected source finding into a claim.
 * Evidence class comes only from the persisted source record, never from caller-provided state.
 */
export class EvidenceNormalizer {
  private readonly nextId: (kind: NormalizationIdKind) => string;

  constructor(options: EvidenceNormalizerOptions = {}) {
    this.nextId = options.nextId ?? defaultNormalizationId;
  }

  normalize(input: EvidenceNormalizationInput): EvidenceClaim {
    const definition = TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1[input.path];
    const attributeId = this.nextId("attribute");
    const evidenceId = this.nextId("evidence");

    if (input.kind === "documented_finding") {
      if (input.source.analysis_version_id !== input.analysisVersionId) {
        throw new EvidenceNormalizationError(
          "analysis_mismatch",
          "A documented finding and its source must belong to the same analysis",
        );
      }
      if (input.source.retrieval_result !== "ok" || input.source.accessed_at === null) {
        throw new EvidenceNormalizationError(
          "source_not_accessed",
          "Only successfully accessed source content can support a documented finding",
        );
      }
      if (!scopeContains(input.source.applicability, input.applicability)) {
        throw new EvidenceNormalizationError(
          "inapplicable_source_scope",
          "A documented finding cannot broaden the applicability of its source",
        );
      }
    }

    const state = input.value === null
      ? "unknown"
      : input.kind === "model_assertion"
        ? "model_asserted"
        : input.source.official
          ? "officially_verified"
          : "nonofficially_supported";

    const evidence = EvidenceRecordSchema.parse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: evidenceId,
      attribute_id: attributeId,
      origin: input.kind === "model_assertion" ? "model_assertion" : "source",
      source_id: input.kind === "model_assertion" ? null : input.source.id,
      artifact_id: input.artifactId,
      polarity: input.polarity ?? "supports",
      source_pointer: input.sourcePointer,
      applicability: input.applicability,
      observed_value: input.value,
    });

    const parsed = TechnicalAttributeSchema.safeParse({
      schema_version: CATALOG_SCHEMA_VERSION,
      id: attributeId,
      entity_id: input.entityId,
      path: input.path,
      value: input.value,
      value_type: definition.value_type,
      unit: definition.canonical_unit,
      state,
      quality: qualityFor(input),
      applicability: input.applicability,
      evidence_ids: [evidence.id],
      derivation: null,
    });
    if (!parsed.success) {
      throw new EvidenceNormalizationError(
        "invalid_value",
        parsed.error.issues[0]?.message ?? "The finding value does not match the attribute registry",
      );
    }

    return {
      analysisVersionId: input.analysisVersionId,
      attribute: parsed.data,
      evidenceRecords: [evidence],
    };
  }
}

export type InferenceOperation = "copy" | "sum" | "difference";

/** Declarative rules are deterministic and carry their own durable documentation and version. */
export interface DeterministicInferenceRule {
  readonly id: string;
  readonly version: string;
  readonly documentation: string;
  readonly outputPath: TechnicalAttributePath;
  readonly inputPaths: readonly TechnicalAttributePath[];
  readonly operation: InferenceOperation;
}

export interface ResolutionTarget {
  readonly entityId: string;
  readonly path: TechnicalAttributePath;
  readonly applicability: ApplicabilityScope;
}

export interface EvidenceResolutionRequest {
  readonly analysisVersionId: string;
  readonly targets: readonly ResolutionTarget[];
  readonly claims: readonly EvidenceClaim[];
  readonly sources: readonly SourceRecord[];
  readonly contradictions: readonly ContradictionRecord[];
  readonly inferenceRules?: readonly DeterministicInferenceRule[];
}

export interface PendingContradictionResolution {
  readonly id: string;
  readonly contradictionId: string;
  readonly resolution: ContradictionResolution;
}

export interface EvidenceResolutionResult {
  readonly activeAttributes: readonly TechnicalAttribute[];
  readonly geometryEligibleAttributes: readonly TechnicalAttribute[];
  readonly cardEligibleAttributes: readonly TechnicalAttribute[];
  readonly createdContradictions: readonly ContradictionRecord[];
  readonly appendedResolutions: readonly PendingContradictionResolution[];
}

export interface EvidenceResolverOptions {
  readonly now?: () => string;
  readonly nextId?: (kind: ResolutionIdKind) => string;
  readonly resolverId?: string;
}

type EvidenceClass = "officially_verified" | "nonofficially_supported" | "model_asserted";

type Candidate = Readonly<{
  claim: EvidenceClaim;
  evidence: EvidenceRecord;
  value: Exclude<TechnicalAttributeValue, null>;
  evidenceClass: EvidenceClass;
  qualityClass: QualityClass;
  authority: number;
  specificity: number;
  quality: number;
}>;

const AUTHORITY: Readonly<Record<EvidenceClass, number>> = {
  officially_verified: 3,
  nonofficially_supported: 2,
  model_asserted: 1,
};

const QUALITY: Readonly<Record<QualityClass, number>> = {
  direct_exact: 4,
  direct_scoped: 3,
  derived: 2,
  limited: 1,
  unassessed: 0,
};

function comparePrecedence(left: Candidate, right: Candidate): number {
  return left.authority - right.authority
    || left.specificity - right.specificity
    || left.quality - right.quality;
}

function strongestEvidenceId(candidate: Candidate): string {
  return candidate.evidence.id;
}

function evidenceClassOf(
  evidence: EvidenceRecord,
  sources: ReadonlyMap<string, SourceRecord>,
): EvidenceClass | null {
  if (evidence.origin === "model_assertion") return "model_asserted";
  if (evidence.source_id === null) return null;
  const source = sources.get(evidence.source_id);
  if (source?.retrieval_result !== "ok") return null;
  return source.official ? "officially_verified" : "nonofficially_supported";
}

function qualityClassOf(
  evidence: EvidenceRecord,
  sources: ReadonlyMap<string, SourceRecord>,
): QualityClass {
  if (evidence.origin === "model_assertion" || evidence.source_id === null) return "unassessed";
  const source = sources.get(evidence.source_id);
  return source !== undefined
    && JSON.stringify(evidence.applicability) === JSON.stringify(source.applicability)
    ? "direct_exact"
    : "direct_scoped";
}

function isObservedTechnicalValue(
  value: unknown,
  valueType: TechnicalValueType,
): value is Exclude<TechnicalAttributeValue, null> {
  switch (valueType) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "string_list": return Array.isArray(value)
      && value.every((item): item is string => typeof item === "string");
  }
}

function observedTechnicalValue(
  evidence: EvidenceRecord,
  path: TechnicalAttributePath,
): Exclude<TechnicalAttributeValue, null> | null {
  const value = evidence.observed_value;
  const valueType: TechnicalValueType = TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1[path].value_type;
  return isObservedTechnicalValue(value, valueType) ? value : null;
}

function activeAttribute(
  id: string,
  target: ResolutionTarget,
  value: TechnicalAttributeValue,
  state: TechnicalAttribute["state"],
  quality: QualityClass,
  evidenceIds: readonly string[],
  derivation: TechnicalAttribute["derivation"] = null,
): TechnicalAttribute {
  const definition = TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1[target.path];
  return TechnicalAttributeSchema.parse({
    schema_version: CATALOG_SCHEMA_VERSION,
    id,
    entity_id: target.entityId,
    path: target.path,
    value,
    value_type: definition.value_type,
    unit: definition.canonical_unit,
    state,
    quality,
    applicability: target.applicability,
    evidence_ids: [...new Set(evidenceIds)].sort(),
    derivation,
  });
}

function sameContradiction(
  contradiction: ContradictionRecord,
  target: ResolutionTarget,
  candidates: readonly Candidate[],
): boolean {
  if (contradiction.affected_path !== target.path || !scopesOverlap(contradiction.applicability, target.applicability)) {
    return false;
  }
  const candidateAttributeIds = new Set(candidates.map((candidate) => candidate.claim.attribute.id));
  return contradiction.affected_attribute_ids.some((id) => candidateAttributeIds.has(id));
}

function derive(
  rule: DeterministicInferenceRule,
  inputs: readonly TechnicalAttribute[],
): TechnicalAttributeValue | null {
  if (rule.operation === "copy") return inputs.length === 1 ? inputs[0]!.value : null;
  const numbers = inputs.map((input) => input.value);
  if (numbers.some((value) => typeof value !== "number")) return null;
  const numeric = numbers as number[];
  if (rule.operation === "sum") return numeric.reduce((total, value) => total + value, 0);
  if (rule.operation === "difference") {
    if (numeric.length !== 2) return null;
    return numeric[0]! - numeric[1]!;
  }
  return null;
}

/**
 * Pure reducer for active per-attribute views. It retains claims, scopes conflicts,
 * and emits append-only contradiction changes for the application layer to persist.
 */
export class EvidenceResolver {
  private readonly now: () => string;
  private readonly nextId: (kind: ResolutionIdKind) => string;
  private readonly resolverId: string;

  constructor(options: EvidenceResolverOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.nextId = options.nextId ?? defaultResolutionId;
    this.resolverId = options.resolverId ?? `EvidenceResolver/${EVIDENCE_RESOLUTION_RULES_VERSION}`;
  }

  resolve(request: EvidenceResolutionRequest): EvidenceResolutionResult {
    const sourceMap = new Map(request.sources.map((source) => [source.id, source]));
    const activeAttributes: TechnicalAttribute[] = [];
    const createdContradictions: ContradictionRecord[] = [];
    const appendedResolutions: PendingContradictionResolution[] = [];

    for (const target of request.targets) {
      const candidates = request.claims.flatMap((claim): Candidate[] => {
        if (claim.analysisVersionId !== request.analysisVersionId
            || claim.attribute.entity_id !== target.entityId
            || claim.attribute.path !== target.path) {
          return [];
        }
        return claim.evidenceRecords.flatMap((evidence): Candidate[] => {
          if (evidence.polarity !== "supports") return [];
          const value = observedTechnicalValue(evidence, target.path);
          if (value === null || !claimAppliesTo(evidence.applicability, target.applicability)) return [];
          const evidenceClass = evidenceClassOf(evidence, sourceMap);
          if (evidenceClass === null) return [];
          const qualityClass = qualityClassOf(evidence, sourceMap);
          return [{
            claim,
            evidence,
            value,
            evidenceClass,
            qualityClass,
            authority: AUTHORITY[evidenceClass],
            specificity: scopeSpecificity(evidence.applicability),
            quality: QUALITY[qualityClass],
          }];
        });
      });

      if (candidates.length === 0) {
        const inferred = this.inferTarget(request, target, sourceMap);
        activeAttributes.push(inferred ?? activeAttribute(
          this.nextId("active_attribute"),
          target,
          null,
          "unknown",
          "unassessed",
          [],
        ));
        continue;
      }

      const byValue = new Map<string, Candidate[]>();
      for (const candidate of candidates) {
        const key = JSON.stringify(candidate.value);
        const group = byValue.get(key) ?? [];
        group.push(candidate);
        byValue.set(key, group);
      }
      const groupLeaders = [...byValue.values()].map((group) => (
        group.slice().sort((left, right) => comparePrecedence(right, left))[0]!
      ));
      const strongest = groupLeaders.slice().sort((left, right) => comparePrecedence(right, left))[0]!;
      const topGroups = groupLeaders.filter((candidate) => comparePrecedence(candidate, strongest) === 0);
      const hasConflict = byValue.size > 1;
      const unresolved = hasConflict && topGroups.length > 1;
      const existing = request.contradictions.find((contradiction) => (
        sameContradiction(contradiction, target, candidates)
        && (contradiction.status === "unresolved"
          || contradiction.resolution_history.some((resolution) => (
            resolution.resolving_evidence_id === strongestEvidenceId(strongest)
          )))
      ));

      let contradiction = existing;
      if (hasConflict && contradiction === undefined) {
        const evidenceIds = [...new Set(candidates.map((candidate) => candidate.evidence.id))].sort();
        if (evidenceIds.length >= 2) {
          contradiction = ContradictionRecordSchema.parse({
            schema_version: CATALOG_SCHEMA_VERSION,
            id: this.nextId("contradiction"),
            analysis_version_id: request.analysisVersionId,
            status: "unresolved",
            affected_path: target.path,
            affected_attribute_ids: [...new Set(candidates.map((candidate) => candidate.claim.attribute.id))].sort(),
            claim_evidence_ids: evidenceIds,
            applicability: target.applicability,
            created_at: this.now(),
            resolution_history: [],
          });
          createdContradictions.push(contradiction);
        }
      }

      if (unresolved) {
        activeAttributes.push(activeAttribute(
          this.nextId("active_attribute"),
          target,
          null,
          "contradicted",
          "limited",
          candidates.map((candidate) => candidate.evidence.id),
        ));
        continue;
      }

      const winningValue = strongest.value;
      const matching = candidates.filter((candidate) => valuesEqual(candidate.value, winningValue));
      const winnerEvidence = matching.map((candidate) => candidate.evidence.id);
      activeAttributes.push(activeAttribute(
        this.nextId("active_attribute"),
        target,
        winningValue,
        strongest.evidenceClass,
        strongest.qualityClass,
        winnerEvidence,
      ));

      if (hasConflict && contradiction?.status === "unresolved") {
        const resolvingEvidenceId = strongestEvidenceId(strongest);
        if (resolvingEvidenceId.length > 0) {
          appendedResolutions.push({
            id: this.nextId("resolution"),
            contradictionId: contradiction.id,
            resolution: {
              rationale: `Resolved deterministically by evidence class and applicability using ${EVIDENCE_RESOLUTION_RULES_VERSION}`,
              resolving_evidence_id: resolvingEvidenceId,
              resolver: this.resolverId,
              resolved_at: this.now(),
            },
          });
        }
      }
    }

    const eligible = activeAttributes.filter((attribute) => (
      attribute.state === "officially_verified"
      || attribute.state === "nonofficially_supported"
      || attribute.state === "inferred"
    ));
    return {
      activeAttributes,
      geometryEligibleAttributes: eligible,
      cardEligibleAttributes: eligible,
      createdContradictions,
      appendedResolutions,
    };
  }

  private inferTarget(
    request: EvidenceResolutionRequest,
    target: ResolutionTarget,
    sources: ReadonlyMap<string, SourceRecord>,
  ): TechnicalAttribute | null {
    const rules = (request.inferenceRules ?? [])
      .filter((rule) => rule.outputPath === target.path)
      .slice()
      .sort((left, right) => `${left.id}@${left.version}`.localeCompare(`${right.id}@${right.version}`));

    for (const rule of rules) {
      if (rule.id.trim().length === 0 || rule.version.trim().length === 0 || rule.documentation.trim().length === 0) continue;
      const inputs: TechnicalAttribute[] = [];
      for (const inputPath of rule.inputPaths) {
        const candidates = request.claims.flatMap((claim): Candidate[] => {
          if (claim.analysisVersionId !== request.analysisVersionId
              || claim.attribute.entity_id !== target.entityId
              || claim.attribute.path !== inputPath) return [];
          return claim.evidenceRecords.flatMap((evidence): Candidate[] => {
            const value = observedTechnicalValue(evidence, inputPath);
            if (value === null || !claimAppliesTo(evidence.applicability, target.applicability)) return [];
            const evidenceClass = evidenceClassOf(evidence, sources);
            if (evidenceClass === null || evidenceClass === "model_asserted") return [];
            const qualityClass = qualityClassOf(evidence, sources);
            return [{
              claim,
              evidence,
              value,
              evidenceClass,
              qualityClass,
              authority: AUTHORITY[evidenceClass],
              specificity: scopeSpecificity(evidence.applicability),
              quality: QUALITY[qualityClass],
            }];
          });
        });
        if (candidates.length === 0) break;
        const ordered = candidates.slice().sort((left, right) => comparePrecedence(right, left));
        const strongest = ordered[0]!;
        if (ordered.some((candidate) => (
          comparePrecedence(candidate, strongest) === 0
          && !valuesEqual(candidate.value, strongest.value)
        ))) break;
        inputs.push(activeAttribute(
          strongest.claim.attribute.id,
          { entityId: target.entityId, path: inputPath, applicability: target.applicability },
          strongest.value,
          strongest.evidenceClass,
          strongest.qualityClass,
          [strongest.evidence.id],
        ));
      }
      if (inputs.length !== rule.inputPaths.length || inputs.length === 0) continue;
      const value = derive(rule, inputs);
      if (value === null || (typeof value === "number" && !Number.isFinite(value))) continue;
      const definition = TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1[target.path];
      const inferred = activeAttribute(
        this.nextId("inferred_attribute"),
        target,
        value,
        "inferred",
        "derived",
        inputs.flatMap((input) => input.evidence_ids),
        {
          rule_id: rule.id,
          rule_version: rule.version,
          input_evidence_ids: [...new Set(inputs.flatMap((input) => input.evidence_ids))].sort(),
        },
      );
      if (inferred.value_type === definition.value_type
          && inferred.unit === (definition.canonical_unit as TechnicalUnit | null)) return inferred;
    }
    return null;
  }
}
