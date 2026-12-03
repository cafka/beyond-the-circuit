import type {
  ArtifactRecord,
  CatalogSchemaVersion,
  FailureCategory,
  IsolationControls,
  OperationLimits,
} from "@btc/shared";

export type CadConversionParameterValue = string | number | boolean;

export interface VersionedCadConversionParameters {
  readonly version: string;
  readonly values: Readonly<Record<string, CadConversionParameterValue>>;
}

export interface CadConversionInputReference {
  readonly artifactId: string;
  readonly sha256: string;
  readonly format: string;
}

export interface CadConversionSourceProvenance {
  readonly sourceIds: readonly string[];
  readonly resourceAttemptIds: readonly string[];
}

export interface CadConversionAuthorization {
  readonly authorizationId: string;
  readonly isolation: IsolationControls;
}

/**
 * Conversion requests contain opaque artifact identities only. No caller path, command, executable,
 * output location, or environment value crosses this boundary.
 */
export interface CadConversionRequest {
  readonly schemaVersion: CatalogSchemaVersion;
  readonly analysisVersionId: string;
  readonly operationId: string;
  readonly correlationId: string;
  readonly input: CadConversionInputReference;
  readonly parameters: VersionedCadConversionParameters;
  readonly limits: OperationLimits;
  readonly authorization: CadConversionAuthorization | null;
  readonly provenance: CadConversionSourceProvenance;
  readonly outputArtifactId: string;
  readonly provenanceId: string;
  readonly artifactLinkId: string;
}

export interface CadConversionDiagnostics {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export interface CadConversionManifest {
  readonly inputArtifactId: string;
  readonly inputSha256: string;
  readonly outputArtifactId: string;
  readonly outputSha256: string;
  readonly converterId: string;
  readonly converterVersion: string;
  readonly engineId: string;
  readonly engineVersion: string;
  readonly parameterVersion: string;
  readonly parameters: Readonly<Record<string, CadConversionParameterValue>>;
  readonly durationMs: number;
  readonly warnings: readonly string[];
  /** Task 10.2 produces a candidate only. Task 10.3 decides whether it is a valid GLB. */
  readonly validationStatus: "not_validated";
}

export type CadConversionFailureCode =
  | "invalid_request"
  | "unsupported_input_format"
  | "unsupported_parameter_version"
  | "invalid_parameter"
  | "input_artifact_unavailable"
  | "input_checksum_mismatch"
  | "authorization_required"
  | "authorization_rejected"
  | "process_spawn_failed"
  | "process_failed"
  | "operation_timeout"
  | "cpu_limit_exceeded"
  | "output_size_exceeded"
  | "output_missing"
  | "output_persistence_failed"
  | "operation_interrupted";

export type CadConversionResult =
  | {
      readonly ok: true;
      readonly artifact: ArtifactRecord;
      readonly manifest: CadConversionManifest;
      readonly diagnostics: CadConversionDiagnostics;
    }
  | {
      readonly ok: false;
      readonly category: FailureCategory;
      readonly code: CadConversionFailureCode;
      readonly message: string;
      readonly retryable: boolean;
      readonly diagnostics: CadConversionDiagnostics;
    };

export interface CadConverter {
  readonly id: string;
  readonly version: string;
  convert(request: CadConversionRequest, signal: AbortSignal): Promise<CadConversionResult>;
}
