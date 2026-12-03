import type {
  ApplicabilityScope,
  ArtifactRecord,
  CadStatus,
  GeometrySourceKind,
  GlbArtifactReference,
  ResourceAttemptResult,
} from "@btc/shared";
import { claimAppliesTo } from "../domain/evidenceResolution";
import type { RetrievalResult } from "../ports/resourceRetriever";
import type {
  DocumentationPlan,
  PersistedSourceCandidate,
} from "./documentationPlanner";

const APPLICABILITY_FIELDS = [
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

export interface ActiveArtifactIntegrityVerifier {
  verifyActive(artifactId: string): Promise<ArtifactRecord>;
}

export type CadConversionObservation =
  | {
      readonly state: "conversion_failed";
      readonly input_artifact_id: string;
      readonly input_sha256: string;
      readonly failure_code: string;
      readonly failure_message: string;
    }
  | {
      /** This state is supplied only after conversion and GLB validation have both succeeded. */
      readonly state: "usable";
      readonly input_artifact_id: string;
      readonly input_sha256: string;
      readonly active_glb_artifact: GlbArtifactReference;
    };

export interface RetrievedCadCandidate {
  readonly planned: PersistedSourceCandidate;
  readonly retrieval: RetrievalResult | null;
  readonly conversion: CadConversionObservation | null;
}

export type DocumentedFallbackIntegrity = "valid" | "failed" | "not_applicable";

/**
 * A retained, already documented geometry input. Evidence fallback may have no artifact;
 * alternative CAD must name an active, integrity-valid artifact before it is eligible.
 */
export interface DocumentedGeometryFallbackInput {
  readonly id: string;
  readonly source_kind: "alternative_cad" | "evidence_fallback";
  readonly source_id: string;
  readonly applicability: ApplicabilityScope;
  readonly evidence_ids: readonly string[];
  readonly artifact: ArtifactRecord | null;
  readonly integrity: DocumentedFallbackIntegrity;
  readonly contradicted: boolean;
}

export type CadCandidateState =
  | "candidate_found"
  | "inapplicable"
  | "retrieval_failed"
  | "retrieved"
  | "integrity_failed"
  | "conversion_failed"
  | "usable";

export type CadCandidateExclusionReason =
  | "not_official_cad"
  | "analysis_mismatch"
  | "applicability_mismatch"
  | "retrieval_result_mismatch"
  | "integrity_failed"
  | "conversion_input_mismatch";

export interface CadCandidateDecision {
  readonly source_id: string;
  readonly artifact_id: string | null;
  readonly official: boolean;
  readonly applicable: boolean;
  readonly state: CadCandidateState;
  readonly retrieval_result: ResourceAttemptResult | null;
  readonly exclusion_reasons: readonly CadCandidateExclusionReason[];
}

export interface OfficialCadConversionInput {
  readonly source_id: string;
  readonly resource_attempt_id: string;
  readonly artifact_id: string;
  readonly sha256: string;
  readonly byte_size: number;
  readonly media_type: string;
  readonly applicability: ApplicabilityScope;
  readonly adapter: {
    readonly id: string;
    readonly version: string;
  };
}

export type FallbackExclusionReason =
  | "applicability_mismatch"
  | "contradicted"
  | "missing_evidence"
  | "integrity_failed";

export interface DocumentedFallbackDecision {
  readonly input: DocumentedGeometryFallbackInput;
  readonly eligible: boolean;
  readonly exclusion_reasons: readonly FallbackExclusionReason[];
}

export interface CadGeometrySourceSelection {
  readonly cad_status: CadStatus;
  readonly source_kind: GeometrySourceKind;
  readonly official_search_completed: boolean;
  readonly searched_official_adapters: readonly string[];
  /** Opaque identifiers and checksums only; no filesystem path or command crosses this boundary. */
  readonly conversion_input: OfficialCadConversionInput | null;
  readonly active_glb_artifact: GlbArtifactReference | null;
  readonly candidate_decisions: readonly CadCandidateDecision[];
  /** All documented fallback inputs are retained, including excluded inputs and their reasons. */
  readonly fallback_decisions: readonly DocumentedFallbackDecision[];
}

export interface CadGeometrySourceSelectionRequest {
  readonly plan: DocumentationPlan;
  readonly candidates: readonly RetrievedCadCandidate[];
  readonly fallback_inputs: readonly DocumentedGeometryFallbackInput[];
}

interface EvaluatedCadCandidate {
  readonly input: RetrievedCadCandidate;
  readonly decision: CadCandidateDecision;
  readonly conversionInput: OfficialCadConversionInput | null;
  readonly activeGlbArtifact: GlbArtifactReference | null;
  readonly specificity: number;
}

function scopeSpecificity(scope: ApplicabilityScope): number {
  return APPLICABILITY_FIELDS.reduce(
    (specificity, field) => specificity + (scope[field] === null ? 0 : 1),
    0,
  );
}

function fallbackDecision(
  input: DocumentedGeometryFallbackInput,
  target: ApplicabilityScope,
): DocumentedFallbackDecision {
  const exclusionReasons: FallbackExclusionReason[] = [];
  if (!claimAppliesTo(input.applicability, target)) exclusionReasons.push("applicability_mismatch");
  if (input.contradicted) exclusionReasons.push("contradicted");
  if (input.evidence_ids.length === 0) exclusionReasons.push("missing_evidence");
  if (
    input.integrity === "failed"
    || (input.artifact !== null && input.artifact.state !== "active")
    || (input.source_kind === "alternative_cad"
      && (input.artifact === null || input.integrity !== "valid"))
  ) {
    exclusionReasons.push("integrity_failed");
  }
  return {
    input,
    eligible: exclusionReasons.length === 0,
    exclusion_reasons: [...new Set(exclusionReasons)],
  };
}

function fallbackSourceKind(decisions: readonly DocumentedFallbackDecision[]): GeometrySourceKind {
  if (decisions.some((decision) => decision.eligible && decision.input.source_kind === "alternative_cad")) {
    return "alternative_cad";
  }
  if (decisions.some((decision) => decision.eligible && decision.input.source_kind === "evidence_fallback")) {
    return "evidence_fallback";
  }
  return "none";
}

function officialCadPhase(plan: DocumentationPlan) {
  return plan.resource_plans.find((resource) => resource.resource_kind === "cad")?.phases[0] ?? null;
}

function cleanCompletedOfficialSearch(plan: DocumentationPlan): boolean {
  const phase = officialCadPhase(plan);
  return phase !== null
    && phase.status === "completed"
    && phase.adapter_runs.length > 0
    && phase.adapter_runs.every((run) => run.status === "completed" && run.failure === null);
}

function completedOfficialSearchFoundNoCandidates(plan: DocumentationPlan): boolean {
  const phase = officialCadPhase(plan);
  return cleanCompletedOfficialSearch(plan)
    && phase !== null
    && phase.adapter_runs.every((run) => run.candidate_ids.length === 0);
}

function searchedOfficialAdapters(plan: DocumentationPlan): string[] {
  const phase = officialCadPhase(plan);
  if (phase === null) return [];
  return phase.adapter_runs
    .filter((run) => run.status === "completed" || run.status === "failed")
    .map((run) => `${run.adapter_id}@${run.adapter_version}`)
    .sort();
}

function retrievalMatchesPlanned(
  planned: PersistedSourceCandidate,
  retrieval: RetrievalResult,
): boolean {
  return retrieval.source.id === planned.source.id
    && retrieval.source.analysis_version_id === planned.source.analysis_version_id
    && retrieval.attempt.source_id === planned.source.id
    && retrieval.attempt.result === (retrieval.ok ? "ok" : retrieval.source.retrieval_result ?? retrieval.attempt.result)
    && (retrieval.ok
      ? retrieval.attempt.artifact_id === retrieval.artifact.id
      : retrieval.attempt.artifact_id === null);
}

function conversionMatchesArtifact(
  conversion: CadConversionObservation,
  artifact: ArtifactRecord,
): boolean {
  return conversion.input_artifact_id === artifact.id
    && conversion.input_sha256 === artifact.sha256;
}

/**
 * Pure orchestration apart from delegated active-artifact verification. It consumes planner and
 * retriever outputs and emits the next converter input without opening files or making requests.
 */
export class CadGeometrySourceSelector {
  constructor(private readonly integrityVerifier: ActiveArtifactIntegrityVerifier) {}

  async select(request: CadGeometrySourceSelectionRequest): Promise<CadGeometrySourceSelection> {
    const target = request.plan.identity_scope.applicability;
    const evaluated = await Promise.all(request.candidates.map((candidate) =>
      this.evaluateCandidate(candidate, request.plan.analysis_version_id, target)
    ));
    evaluated.sort((left, right) =>
      right.specificity - left.specificity
      || left.decision.source_id.localeCompare(right.decision.source_id)
    );

    const fallbackDecisions = request.fallback_inputs.map((input) => fallbackDecision(input, target));
    const fallbackKind = fallbackSourceKind(fallbackDecisions);

    const usable = evaluated.find((candidate) => candidate.decision.state === "usable");
    if (usable !== undefined) {
      return this.result(
        "usable",
        "official_cad",
        request.plan,
        evaluated,
        fallbackDecisions,
        usable.conversionInput,
        usable.activeGlbArtifact,
      );
    }

    const awaitingConversion = evaluated.find((candidate) =>
      candidate.decision.state === "retrieved" && candidate.conversionInput !== null
    );
    if (awaitingConversion !== undefined) {
      return this.result(
        "retrieved",
        "official_cad",
        request.plan,
        evaluated,
        fallbackDecisions,
        awaitingConversion.conversionInput,
        null,
      );
    }

    if (evaluated.some((candidate) => candidate.decision.state === "candidate_found"
      || candidate.decision.state === "inapplicable")) {
      return this.result("candidate_found", fallbackKind, request.plan, evaluated, fallbackDecisions, null, null);
    }
    if (evaluated.some((candidate) => candidate.decision.state === "conversion_failed")) {
      return this.result("conversion_failed", fallbackKind, request.plan, evaluated, fallbackDecisions, null, null);
    }
    if (evaluated.some((candidate) => candidate.decision.state === "retrieved"
      || candidate.decision.state === "integrity_failed")) {
      return this.result("retrieved", fallbackKind, request.plan, evaluated, fallbackDecisions, null, null);
    }
    if (evaluated.some((candidate) => candidate.decision.state === "retrieval_failed")) {
      return this.result("retrieval_failed", fallbackKind, request.plan, evaluated, fallbackDecisions, null, null);
    }

    const completedNoResource = completedOfficialSearchFoundNoCandidates(request.plan);
    return this.result(
      completedNoResource ? "no_official_resource_found" : "not_searched",
      fallbackKind,
      request.plan,
      evaluated,
      fallbackDecisions,
      null,
      null,
    );
  }

  private async evaluateCandidate(
    input: RetrievedCadCandidate,
    analysisVersionId: string,
    target: ApplicabilityScope,
  ): Promise<EvaluatedCadCandidate> {
    const { planned, retrieval, conversion } = input;
    const exclusionReasons: CadCandidateExclusionReason[] = [];
    const officialCad = planned.source.official
      && planned.candidate.official
      && planned.source.resource_kind === "cad"
      && planned.candidate.resource_kind === "cad";
    if (!officialCad) exclusionReasons.push("not_official_cad");
    if (planned.source.analysis_version_id !== analysisVersionId) exclusionReasons.push("analysis_mismatch");
    const applicable = claimAppliesTo(planned.source.applicability, target);
    if (!applicable) exclusionReasons.push("applicability_mismatch");

    const base = {
      source_id: planned.source.id,
      official: planned.source.official,
      applicable,
      specificity: scopeSpecificity(planned.source.applicability),
    };
    if (!officialCad || exclusionReasons.includes("analysis_mismatch") || !applicable) {
      return {
        input,
        decision: {
          ...base,
          artifact_id: retrieval?.ok ? retrieval.artifact.id : null,
          state: applicable ? "candidate_found" : "inapplicable",
          retrieval_result: retrieval?.attempt.result ?? null,
          exclusion_reasons: exclusionReasons,
        },
        conversionInput: null,
        activeGlbArtifact: null,
        specificity: base.specificity,
      };
    }

    if (retrieval === null) {
      return {
        input,
        decision: {
          ...base,
          artifact_id: null,
          state: "candidate_found",
          retrieval_result: null,
          exclusion_reasons: exclusionReasons,
        },
        conversionInput: null,
        activeGlbArtifact: null,
        specificity: base.specificity,
      };
    }
    if (!retrievalMatchesPlanned(planned, retrieval)) {
      exclusionReasons.push("retrieval_result_mismatch");
      return {
        input,
        decision: {
          ...base,
          artifact_id: retrieval.ok ? retrieval.artifact.id : null,
          state: retrieval.ok ? "retrieved" : "retrieval_failed",
          retrieval_result: retrieval.attempt.result,
          exclusion_reasons: exclusionReasons,
        },
        conversionInput: null,
        activeGlbArtifact: null,
        specificity: base.specificity,
      };
    }
    if (!retrieval.ok) {
      return {
        input,
        decision: {
          ...base,
          artifact_id: null,
          state: "retrieval_failed",
          retrieval_result: retrieval.attempt.result,
          exclusion_reasons: exclusionReasons,
        },
        conversionInput: null,
        activeGlbArtifact: null,
        specificity: base.specificity,
      };
    }

    let verified: ArtifactRecord;
    try {
      verified = await this.integrityVerifier.verifyActive(retrieval.artifact.id);
    } catch {
      exclusionReasons.push("integrity_failed");
      return {
        input,
        decision: {
          ...base,
          artifact_id: retrieval.artifact.id,
          state: "integrity_failed",
          retrieval_result: retrieval.attempt.result,
          exclusion_reasons: exclusionReasons,
        },
        conversionInput: null,
        activeGlbArtifact: null,
        specificity: base.specificity,
      };
    }
    if (
      verified.id !== retrieval.artifact.id
      || verified.sha256 !== retrieval.artifact.sha256
      || verified.byte_size !== retrieval.artifact.byte_size
      || verified.state !== "active"
    ) {
      exclusionReasons.push("integrity_failed");
      return {
        input,
        decision: {
          ...base,
          artifact_id: retrieval.artifact.id,
          state: "integrity_failed",
          retrieval_result: retrieval.attempt.result,
          exclusion_reasons: exclusionReasons,
        },
        conversionInput: null,
        activeGlbArtifact: null,
        specificity: base.specificity,
      };
    }

    const conversionInput: OfficialCadConversionInput = {
      source_id: planned.source.id,
      resource_attempt_id: retrieval.attempt.id,
      artifact_id: verified.id,
      sha256: verified.sha256,
      byte_size: verified.byte_size,
      media_type: verified.media_type,
      applicability: planned.source.applicability,
      adapter: { id: planned.adapter_id, version: planned.adapter_version },
    };
    if (conversion !== null && !conversionMatchesArtifact(conversion, verified)) {
      exclusionReasons.push("conversion_input_mismatch");
      return {
        input,
        decision: {
          ...base,
          artifact_id: verified.id,
          state: "retrieved",
          retrieval_result: retrieval.attempt.result,
          exclusion_reasons: exclusionReasons,
        },
        conversionInput,
        activeGlbArtifact: null,
        specificity: base.specificity,
      };
    }

    return {
      input,
      decision: {
        ...base,
        artifact_id: verified.id,
        state: conversion?.state ?? "retrieved",
        retrieval_result: retrieval.attempt.result,
        exclusion_reasons: exclusionReasons,
      },
      conversionInput,
      activeGlbArtifact: conversion?.state === "usable" ? conversion.active_glb_artifact : null,
      specificity: base.specificity,
    };
  }

  private result(
    cadStatus: CadStatus,
    sourceKind: GeometrySourceKind,
    plan: DocumentationPlan,
    evaluated: readonly EvaluatedCadCandidate[],
    fallbackDecisions: readonly DocumentedFallbackDecision[],
    conversionInput: OfficialCadConversionInput | null,
    activeGlbArtifact: GlbArtifactReference | null,
  ): CadGeometrySourceSelection {
    return {
      cad_status: cadStatus,
      source_kind: sourceKind,
      official_search_completed: cleanCompletedOfficialSearch(plan),
      searched_official_adapters: searchedOfficialAdapters(plan),
      conversion_input: conversionInput,
      active_glb_artifact: activeGlbArtifact,
      candidate_decisions: evaluated.map((candidate) => candidate.decision),
      fallback_decisions: fallbackDecisions,
    };
  }
}
