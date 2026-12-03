import type {
  ApplicabilityScope,
  ContradictionRecord,
  EvidencePolarity,
  SourceRecord,
  TechnicalAttributePath,
  TechnicalAttributeValue,
} from "@btc/shared";
import {
  EvidenceNormalizer,
  EvidenceResolver,
  type DeterministicInferenceRule,
  type EvidenceClaim,
  type EvidenceResolutionResult,
  type NormalizationIdKind,
  type ResolutionIdKind,
  type ResolutionTarget,
} from "../domain";
import {
  EvidenceRepository,
  SourceRepository,
  type EvidenceClaimAggregate,
} from "../infrastructure/sqlite";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../ports";

export type EvidenceServiceIdKind = NormalizationIdKind | ResolutionIdKind;

export interface EvidenceResolutionServiceOptions {
  readonly now?: () => string;
  readonly nextId?: (kind: EvidenceServiceIdKind) => string;
  readonly inferenceRules?: readonly DeterministicInferenceRule[];
}

interface FindingBase {
  readonly analysisVersionId: string;
  readonly entityId: string;
  readonly path: TechnicalAttributePath;
  readonly value: TechnicalAttributeValue;
  readonly applicability: ApplicabilityScope;
  readonly sourcePointer: string | null;
  readonly artifactId: string | null;
  readonly polarity?: EvidencePolarity;
}

export interface StoredSourceFinding extends FindingBase {
  readonly kind: "documented_finding";
  readonly sourceId: string;
}

export interface StoredModelAssertion extends FindingBase {
  readonly kind: "model_assertion";
}

export type StoredEvidenceFinding = StoredSourceFinding | StoredModelAssertion;

export interface PersistedEvidenceResolution extends EvidenceResolutionResult {
  readonly claims: readonly EvidenceClaimAggregate[];
  readonly contradictions: readonly ContradictionRecord[];
}

export class EvidenceResolutionServiceError extends Error {
  constructor(
    readonly code: "source_not_found" | "source_analysis_mismatch",
    message: string,
  ) {
    super(message);
    this.name = "EvidenceResolutionServiceError";
  }
}

/**
 * Transactional boundary that appends a finding, recomputes active views, and
 * persists only new contradiction records or resolution-history entries.
 */
export class EvidenceResolutionService {
  private readonly normalizer: EvidenceNormalizer;
  private readonly resolver: EvidenceResolver;
  private readonly inferenceRules: readonly DeterministicInferenceRule[];

  constructor(
    private readonly connection: SqliteConnectionPort,
    options: EvidenceResolutionServiceOptions = {},
  ) {
    this.normalizer = new EvidenceNormalizer({
      nextId: options.nextId === undefined ? undefined : (kind) => options.nextId!(kind),
    });
    this.resolver = new EvidenceResolver({
      now: options.now,
      nextId: options.nextId === undefined ? undefined : (kind) => options.nextId!(kind),
    });
    this.inferenceRules = options.inferenceRules ?? [];
  }

  appendFindingAndResolve(
    finding: StoredEvidenceFinding,
    targets: readonly ResolutionTarget[],
  ): PersistedEvidenceResolution {
    return this.appendFindingsAndResolve(finding.analysisVersionId, [finding], targets);
  }

  /** Appends a complete inspected batch and reduces its targets in one caller-shareable transaction. */
  appendFindingsAndResolve(
    analysisVersionId: string,
    findings: readonly StoredEvidenceFinding[],
    targets: readonly ResolutionTarget[],
    transaction?: SqliteExecutorPort,
  ): PersistedEvidenceResolution {
    const append = (executor: SqliteExecutorPort): PersistedEvidenceResolution => {
      const sources = new SourceRepository(this.connection);
      const evidence = new EvidenceRepository(this.connection);
      for (const finding of findings) {
        if (finding.analysisVersionId !== analysisVersionId) {
          throw new EvidenceResolutionServiceError(
            "source_analysis_mismatch",
            "Every finding in a batch must belong to the requested analysis",
          );
        }
        let source: SourceRecord | undefined;
        if (finding.kind === "documented_finding") {
          source = sources.getById(finding.sourceId, executor) ?? undefined;
          if (source === undefined) {
            throw new EvidenceResolutionServiceError(
              "source_not_found",
              `Source ${finding.sourceId} was not found`,
            );
          }
          if (source.analysis_version_id !== finding.analysisVersionId) {
            throw new EvidenceResolutionServiceError(
              "source_analysis_mismatch",
              "A finding cannot use a source from another analysis",
            );
          }
        }

        const normalized = this.normalizer.normalize(finding.kind === "documented_finding"
          ? {
              kind: "documented_finding",
              analysisVersionId: finding.analysisVersionId,
              entityId: finding.entityId,
              path: finding.path,
              value: finding.value,
              applicability: finding.applicability,
              sourcePointer: finding.sourcePointer,
              artifactId: finding.artifactId,
              polarity: finding.polarity,
              source: source!,
            }
          : finding);
        evidence.saveClaim(normalized, executor);
      }
      return this.resolveInTransaction(analysisVersionId, targets, executor);
    };

    return transaction === undefined
      ? this.connection.transaction("immediate", append)
      : append(transaction);
  }

  resolve(
    analysisVersionId: string,
    targets: readonly ResolutionTarget[],
  ): PersistedEvidenceResolution {
    return this.connection.transaction("immediate", (transaction) => (
      this.resolveInTransaction(analysisVersionId, targets, transaction)
    ));
  }

  private resolveInTransaction(
    analysisVersionId: string,
    targets: readonly ResolutionTarget[],
    transaction: SqliteExecutorPort,
  ): PersistedEvidenceResolution {
    const evidence = new EvidenceRepository(this.connection);
    const sources = new SourceRepository(this.connection);
    const claims = evidence.listClaims(analysisVersionId, transaction);
    const sourceRecords = sources.listByAnalysis(analysisVersionId, transaction).map((aggregate) => aggregate.source);
    const contradictionsBefore = evidence.listContradictions(analysisVersionId, transaction);
    const result = this.resolver.resolve({
      analysisVersionId,
      targets,
      claims: claims as readonly EvidenceClaim[],
      sources: sourceRecords,
      contradictions: contradictionsBefore,
      inferenceRules: this.inferenceRules,
    });

    const activeAttributes = result.activeAttributes.map((attribute) => (
      evidence.saveActiveProjection(analysisVersionId, attribute, transaction).attribute
    ));
    for (const contradiction of result.createdContradictions) {
      evidence.createContradiction(contradiction, transaction);
    }
    for (const resolution of result.appendedResolutions) {
      evidence.appendResolution(resolution, transaction);
    }

    const eligibleAttributes = activeAttributes.filter((attribute) => (
      attribute.state === "officially_verified"
      || attribute.state === "nonofficially_supported"
      || attribute.state === "inferred"
    ));
    return {
      ...result,
      activeAttributes,
      geometryEligibleAttributes: eligibleAttributes,
      cardEligibleAttributes: eligibleAttributes,
      claims: evidence.listClaims(analysisVersionId, transaction),
      contradictions: evidence.listContradictions(analysisVersionId, transaction),
    };
  }
}
