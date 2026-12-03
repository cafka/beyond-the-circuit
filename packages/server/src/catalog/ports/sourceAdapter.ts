import type {
  ArtifactRecord,
  DiscoveryPhase,
  ResourceKind,
  SourceCandidate,
  SourceFindings,
  SourceRecord,
} from "@btc/shared";
import type { PlannerIdentityScope } from "../application/identityVerifier";

export interface DiscoveryInput {
  readonly plan_id: string;
  readonly analysis_version_id: string;
  readonly resource_kind: ResourceKind;
  readonly phase: DiscoveryPhase;
  readonly identity_scope: PlannerIdentityScope;
}

/** Inspection accepts only a persisted candidate and an already stored artifact. */
export interface InspectionInput {
  readonly identity_scope: PlannerIdentityScope;
  readonly source: SourceRecord;
  readonly artifact: ArtifactRecord;
}

/**
 * Source-family port. Adapters discover candidates or inspect stored artifacts;
 * they do not retrieve bytes and they do not assign evidence states.
 */
export interface SourceAdapter {
  readonly id: string;
  readonly version: string;
  readonly official: boolean;
  readonly resource_kinds: readonly ResourceKind[];
  discover(input: DiscoveryInput, signal: AbortSignal): Promise<readonly SourceCandidate[]>;
  inspect(input: InspectionInput, signal: AbortSignal): Promise<SourceFindings>;
}
