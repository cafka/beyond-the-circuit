import { randomUUID } from "node:crypto";
import {
  SourceFindingsSchema,
  TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1,
  TechnicalAttributeValueSchema,
  type ApplicabilityScope,
  type ArtifactRecord,
  type ProvenanceRecord,
  type ResourceAttempt,
  type SourceFindings,
  type SourceRecord,
  type TechnicalAttributePath,
} from "@btc/shared";
import { EvidenceNormalizationError } from "../domain";
import {
  ArtifactMetadataRepository,
  ProvenanceRepository,
  SourceRepository,
} from "../infrastructure/sqlite";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../ports";
import {
  EvidenceResolutionService,
  type EvidenceResolutionServiceOptions,
  type EvidenceServiceIdKind,
  type PersistedEvidenceResolution,
  type StoredSourceFinding,
} from "./evidenceResolutionService";

export const SOURCE_FINDING_NORMALIZATION_RULES_VERSION = "source-finding-normalization/1.0" as const;

export type SourceFindingNormalizationIdKind =
  | EvidenceServiceIdKind
  | "provenance"
  | "transformation";

export interface SourceFindingNormalizationServiceOptions {
  readonly now?: () => string;
  readonly nextId?: (kind: SourceFindingNormalizationIdKind) => string;
  readonly inferenceRules?: EvidenceResolutionServiceOptions["inferenceRules"];
}

export interface NormalizedSourceFindings extends PersistedEvidenceResolution {
  readonly source: SourceRecord;
  readonly retrievalAttempt: ResourceAttempt;
  readonly artifact: ArtifactRecord;
  readonly retrievalProvenance: ProvenanceRecord;
  readonly normalizationProvenance: ProvenanceRecord;
}

export type SourceFindingNormalizationErrorCode =
  | "inspection_not_eligible"
  | "source_not_found"
  | "source_chain_inconsistent"
  | "attempt_chain_inconsistent"
  | "artifact_not_found"
  | "artifact_inactive"
  | "artifact_metadata_mismatch"
  | "artifact_checksum_mismatch"
  | "adapter_chain_inconsistent"
  | "provenance_chain_inconsistent"
  | "unsupported_source_unit";

export class SourceFindingNormalizationError extends Error {
  constructor(
    readonly code: SourceFindingNormalizationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SourceFindingNormalizationError";
  }
}

interface ValidatedRetrievalChain {
  readonly source: SourceRecord;
  readonly attempt: ResourceAttempt;
  readonly artifact: ArtifactRecord;
  readonly provenance: ProvenanceRecord;
}

function defaultId(kind: SourceFindingNormalizationIdKind): string {
  return `${kind}-${randomUUID()}`;
}

function sameAdapter(
  provenance: ProvenanceRecord,
  findings: SourceFindings,
): boolean {
  return provenance.adapters.length === 1
    && provenance.adapters[0]?.id === findings.adapter.id
    && provenance.adapters[0]?.version === findings.adapter.version;
}

interface NormalizationTarget {
  readonly entityId: string;
  readonly path: TechnicalAttributePath;
  readonly applicability: ApplicabilityScope;
}

function uniqueTargets(findings: SourceFindings): NormalizationTarget[] {
  const targets = new Map<string, NormalizationTarget>();
  for (const finding of findings.unverified_findings) {
    const target = {
      entityId: finding.entity_id,
      path: finding.path,
      applicability: finding.applicability,
    };
    targets.set(JSON.stringify(target), target);
  }
  return [...targets.values()];
}

/**
 * Fail-closed bridge from unverified adapter observations to persisted evidence.
 * Discovery output is never accepted here: a finding must have one consistent,
 * active retrieval chain before EvidenceNormalizer can classify the source claim.
 */
export class SourceFindingNormalizationService {
  private readonly sources: SourceRepository;
  private readonly artifacts: ArtifactMetadataRepository;
  private readonly provenance: ProvenanceRepository;
  private readonly evidence: EvidenceResolutionService;
  private readonly now: () => string;
  private readonly nextId: (kind: SourceFindingNormalizationIdKind) => string;

  constructor(
    private readonly connection: SqliteConnectionPort,
    options: SourceFindingNormalizationServiceOptions = {},
  ) {
    this.sources = new SourceRepository(connection);
    this.artifacts = new ArtifactMetadataRepository(connection);
    this.provenance = new ProvenanceRepository(connection);
    this.now = options.now ?? (() => new Date().toISOString());
    this.nextId = options.nextId ?? defaultId;
    this.evidence = new EvidenceResolutionService(connection, {
      now: this.now,
      nextId: (kind) => this.nextId(kind),
      inferenceRules: options.inferenceRules,
    });
  }

  normalize(
    analysisVersionId: string,
    input: SourceFindings,
  ): NormalizedSourceFindings {
    const findings = SourceFindingsSchema.parse(input);
    if (findings.result !== "ok") {
      throw new SourceFindingNormalizationError(
        "inspection_not_eligible",
        "Only a successful stored-artifact inspection can be normalized",
      );
    }

    return this.connection.transaction("immediate", (transaction) => {
      const chain = this.validateChain(analysisVersionId, findings, transaction);
      const occurredAt = this.now();
      const normalizationProvenance = this.provenance.save({
        schema_version: findings.schema_version,
        id: this.nextId("provenance"),
        analysis_version_id: analysisVersionId,
        kind: "normalization",
        source_ids: [chain.source.id],
        source_locators: [chain.source.locator],
        resource_attempt_ids: [chain.attempt.id],
        artifact_ids: [chain.artifact.id],
        artifact_checksums: [chain.artifact.sha256],
        transformations: findings.unverified_findings.map((finding) => ({
          id: this.nextId("transformation"),
          kind: "source_finding_normalization",
          tool_id: "SourceFindingNormalizationService",
          tool_version: SOURCE_FINDING_NORMALIZATION_RULES_VERSION,
          parameters: {
            finding_id: finding.id,
            entity_id: finding.entity_id,
            path: finding.path,
            source_pointer: finding.source_pointer,
            source_unit: finding.source_unit,
            polarity: finding.polarity,
            applicability: finding.applicability,
            original_value: finding.observed_value,
          },
          input_checksums: [chain.artifact.sha256],
          output_checksum: null,
          created_at: occurredAt,
        })),
        adapters: [findings.adapter],
        created_at: occurredAt,
      }, transaction);

      const storedFindings: StoredSourceFinding[] = findings.unverified_findings.map((finding) => {
        const canonicalUnit = TECHNICAL_ATTRIBUTE_PATH_REGISTRY_V1[finding.path].canonical_unit;
        if (finding.source_unit !== canonicalUnit) {
          throw new SourceFindingNormalizationError(
            "unsupported_source_unit",
            `Finding ${finding.id} requires an explicit conversion from ${finding.source_unit ?? "unitless"} to ${canonicalUnit ?? "unitless"}`,
          );
        }
        const parsedValue = TechnicalAttributeValueSchema.safeParse(finding.observed_value);
        if (!parsedValue.success) {
          throw new EvidenceNormalizationError(
            "invalid_value",
            parsedValue.error.issues[0]?.message ?? "The finding value is not a technical attribute value",
          );
        }
        return {
          kind: "documented_finding",
          analysisVersionId,
          entityId: finding.entity_id,
          path: finding.path,
          value: parsedValue.data,
          applicability: finding.applicability,
          sourcePointer: finding.source_pointer,
          artifactId: chain.artifact.id,
          sourceId: chain.source.id,
          polarity: finding.polarity,
        };
      });
      const resolved = this.evidence.appendFindingsAndResolve(
        analysisVersionId,
        storedFindings,
        uniqueTargets(findings),
        transaction,
      );

      return {
        ...resolved,
        source: chain.source,
        retrievalAttempt: chain.attempt,
        artifact: chain.artifact,
        retrievalProvenance: chain.provenance,
        normalizationProvenance,
      };
    });
  }

  private validateChain(
    analysisVersionId: string,
    findings: SourceFindings,
    transaction: SqliteExecutorPort,
  ): ValidatedRetrievalChain {
    const aggregate = this.sources.getAggregate(findings.source_id, transaction);
    if (aggregate === null) {
      throw new SourceFindingNormalizationError("source_not_found", `Source ${findings.source_id} was not found`);
    }
    const source = aggregate.source;
    if (
      source.analysis_version_id !== analysisVersionId
      || source.schema_version !== findings.schema_version
      || source.accessed_at === null
      || source.retrieval_result !== "ok"
    ) {
      throw new SourceFindingNormalizationError(
        "source_chain_inconsistent",
        "The inspected source is not a successfully retrieved source in this analysis",
      );
    }

    const artifact = this.artifacts.getById(findings.artifact.id, transaction);
    if (artifact === null) {
      throw new SourceFindingNormalizationError(
        "artifact_not_found",
        `Artifact ${findings.artifact.id} was not found`,
      );
    }
    if (artifact.state !== "active") {
      throw new SourceFindingNormalizationError(
        "artifact_inactive",
        `Artifact ${artifact.id} is ${artifact.state} and cannot support catalog claims`,
      );
    }
    if (artifact.sha256 !== findings.artifact.sha256) {
      throw new SourceFindingNormalizationError(
        "artifact_checksum_mismatch",
        "The inspected checksum no longer matches active artifact metadata",
      );
    }
    if (
      artifact.byte_size !== findings.artifact.byte_size
      || artifact.media_type !== findings.artifact.media_type
    ) {
      throw new SourceFindingNormalizationError(
        "artifact_metadata_mismatch",
        "The inspected artifact size or media type does not match active metadata",
      );
    }

    const attempts = new Map(aggregate.attempts.map((attempt) => [attempt.id, attempt]));
    const links = this.artifacts.listLinks(artifact.id, transaction)
      .filter((link) => link.analysis_version_id === analysisVersionId && link.role === "source_resource");
    const candidates: Array<{ attempt: ResourceAttempt; provenance: ProvenanceRecord }> = [];
    let adapterMismatch = false;
    for (const link of links) {
      const record = this.provenance.getById(link.provenance_id, transaction);
      if (record === null || record.kind !== "retrieval") continue;
      if (!sameAdapter(record, findings)) {
        adapterMismatch = true;
        continue;
      }
      if (
        record.analysis_version_id !== analysisVersionId
        || record.source_ids.length !== 1
        || record.source_ids[0] !== source.id
        || !record.source_locators.includes(source.locator)
        || record.artifact_ids.length !== 1
        || record.artifact_ids[0] !== artifact.id
        || record.artifact_checksums.length !== 1
        || record.artifact_checksums[0] !== artifact.sha256
        || record.resource_attempt_ids.length !== 1
      ) continue;
      const attempt = attempts.get(record.resource_attempt_ids[0]!);
      if (
        attempt !== undefined
        && attempt.source_id === source.id
        && attempt.result === "ok"
        && attempt.failure === null
        && attempt.artifact_id === artifact.id
      ) {
        candidates.push({ attempt, provenance: record });
      }
    }

    if (candidates.length === 0) {
      if (adapterMismatch) {
        throw new SourceFindingNormalizationError(
          "adapter_chain_inconsistent",
          "Inspection adapter identity/version does not match retrieval provenance",
        );
      }
      if (!aggregate.attempts.some((attempt) => attempt.result === "ok" && attempt.artifact_id === artifact.id)) {
        throw new SourceFindingNormalizationError(
          "attempt_chain_inconsistent",
          "No successful retrieval attempt links this source to the inspected artifact",
        );
      }
      throw new SourceFindingNormalizationError(
        "provenance_chain_inconsistent",
        "No retrieval provenance links the source, attempt, artifact, adapter, and checksum",
      );
    }

    candidates.sort((left, right) => (
      right.attempt.started_at.localeCompare(left.attempt.started_at)
      || right.attempt.id.localeCompare(left.attempt.id)
    ));
    return {
      source,
      attempt: candidates[0]!.attempt,
      artifact,
      provenance: candidates[0]!.provenance,
    };
  }
}
