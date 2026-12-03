import { createHash, randomUUID } from "node:crypto";
import {
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  CATALOG_SCHEMA_VERSION,
  IdentificationResultSchema,
  SUPPORTED_IDENTIFICATION_SCHEMA_VERSIONS,
  type ApplicabilityScope,
  type IdentificationResult,
  type ProcessingJob,
  type ProcessingTransition,
  type ProvenanceRecord,
} from "@btc/shared";
import type { SqliteConnectionPort } from "../ports";
import {
  AnalysisRepository,
  EvidenceRepository,
  JobRepository,
  ProvenanceRepository,
  type AnalysisAggregate,
  type EvidenceClaimAggregate,
} from "../infrastructure/sqlite";

export const ANALYSIS_INGESTION_RULES_VERSION = "analysis-ingestion/1.0" as const;

export type AnalysisIngestionErrorCode =
  | "invalid_identification_contract"
  | "unsupported_identification_version";

export class AnalysisIngestionError extends Error {
  constructor(
    readonly code: AnalysisIngestionErrorCode,
    message: string,
    readonly identificationSchemaVersion: string | null,
  ) {
    super(message);
    this.name = "AnalysisIngestionError";
  }
}

export interface AnalysisIngestorOptions {
  readonly now?: () => string;
  readonly nextId?: (kind: IngestionIdKind) => string;
  readonly rulesVersion?: string;
}

export type IngestionIdKind =
  | "analysis"
  | "snapshot"
  | "board_entity"
  | "accessory_entity"
  | "attribute"
  | "evidence"
  | "provenance"
  | "transformation"
  | "job"
  | "transition";

export interface AnalysisIngestionResult {
  readonly analysis: AnalysisAggregate;
  readonly job: ProcessingJob;
  readonly transitions: readonly ProcessingTransition[];
  readonly provenance: ProvenanceRecord;
  readonly claims: readonly EvidenceClaimAggregate[];
}

type IdentityInputKey = keyof NonNullable<IdentificationResult["identidad"]>;
type IdentityPath =
  | "identity.manufacturer"
  | "identity.family"
  | "identity.commercial_model"
  | "identity.physical_variant"
  | "identity.sku"
  | "identity.pcb_revision";

const IDENTITY_FIELDS: ReadonlyArray<{
  readonly input: IdentityInputKey;
  readonly path: IdentityPath;
}> = [
  { input: "fabricante", path: "identity.manufacturer" },
  { input: "familia", path: "identity.family" },
  { input: "modelo_comercial", path: "identity.commercial_model" },
  { input: "variante_fisica", path: "identity.physical_variant" },
  { input: "sku", path: "identity.sku" },
  { input: "revision_hardware", path: "identity.pcb_revision" },
];

function defaultId(kind: IngestionIdKind): string {
  return `${kind}-${randomUUID()}`;
}

function schemaVersionOf(input: unknown): string | null {
  if (typeof input !== "object" || input === null || !("schema_version" in input)) return null;
  const version = (input as { schema_version?: unknown }).schema_version;
  return typeof version === "string" && version.length > 0 ? version : null;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Identification snapshots require finite JSON numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new TypeError("Identification snapshots must contain JSON values only");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function present(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : value;
}

function applicabilityOf(result: IdentificationResult): ApplicabilityScope {
  return {
    manufacturer: present(result.identidad?.fabricante),
    family: present(result.identidad?.familia),
    commercial_model: present(result.identidad?.modelo_comercial),
    physical_variant: present(result.identidad?.variante_fisica),
    sku: present(result.identidad?.sku),
    pcb_revision: present(result.identidad?.revision_hardware),
    software_identifier: null,
    valid_from: null,
    valid_to: null,
  };
}

/**
 * Starts the Modules C-G flow without doing inference, discovery, or external work.
 * Validation happens before IDs, timestamps, transactions, or repository writes.
 */
export class AnalysisIngestor {
  private readonly analyses: AnalysisRepository;
  private readonly evidence: EvidenceRepository;
  private readonly jobs: JobRepository;
  private readonly provenance: ProvenanceRepository;
  private readonly now: () => string;
  private readonly nextId: (kind: IngestionIdKind) => string;
  private readonly rulesVersion: string;

  constructor(
    private readonly connection: SqliteConnectionPort,
    options: AnalysisIngestorOptions = {},
  ) {
    this.analyses = new AnalysisRepository(connection);
    this.evidence = new EvidenceRepository(connection);
    this.jobs = new JobRepository(connection);
    this.provenance = new ProvenanceRepository(connection);
    this.now = options.now ?? (() => new Date().toISOString());
    this.nextId = options.nextId ?? defaultId;
    this.rulesVersion = options.rulesVersion ?? ANALYSIS_INGESTION_RULES_VERSION;
  }

  ingest(input: unknown): AnalysisIngestionResult {
    const identificationSchemaVersion = schemaVersionOf(input);
    if (identificationSchemaVersion === null) {
      throw new AnalysisIngestionError(
        "invalid_identification_contract",
        "IdentificationResult requires a non-empty schema_version",
        null,
      );
    }
    if (!(SUPPORTED_IDENTIFICATION_SCHEMA_VERSIONS as readonly string[]).includes(identificationSchemaVersion)) {
      throw new AnalysisIngestionError(
        "unsupported_identification_version",
        `Unsupported IdentificationResult schema version ${identificationSchemaVersion}`,
        identificationSchemaVersion,
      );
    }

    const parsed = IdentificationResultSchema.safeParse(input);
    if (!parsed.success) {
      throw new AnalysisIngestionError(
        "invalid_identification_contract",
        `Invalid IdentificationResult ${identificationSchemaVersion}: ${parsed.error.issues[0]?.message ?? "contract validation failed"}`,
        identificationSchemaVersion,
      );
    }

    const result = parsed.data;
    const occurredAt = this.now();
    const matchingStartedAt = new Date(Date.parse(occurredAt) + 1).toISOString();
    const payloadJson = stableJson(result);
    const payloadSha256 = sha256(payloadJson);
    const analysisId = this.nextId("analysis");
    const snapshotId = this.nextId("snapshot");
    const boardEntityId = this.nextId("board_entity");
    const provenanceId = this.nextId("provenance");
    const transformationId = this.nextId("transformation");
    const jobId = this.nextId("job");
    const scope = applicabilityOf(result);

    const entities: Array<AnalysisAggregate["entities"][number]> = [{
      schema_version: CATALOG_SCHEMA_VERSION,
      id: boardEntityId,
      analysis_version_id: analysisId,
      kind: "board",
      parent_id: null,
      stable_key: "input-board",
      label: present(result.identidad?.modelo_comercial),
    }];
    const accessoryEntityIds: string[] = [];
    for (const [index, accessory] of result.accesorios.entries()) {
      const id = this.nextId("accessory_entity");
      accessoryEntityIds.push(id);
      entities.push({
        schema_version: CATALOG_SCHEMA_VERSION,
        id,
        analysis_version_id: analysisId,
        kind: "accessory",
        parent_id: null,
        stable_key: `input-accessory-${index + 1}`,
        label: present(accessory.nombre),
      });
    }

    const analysisAggregate: AnalysisAggregate = {
      analysis: {
        schema_version: CATALOG_SCHEMA_VERSION,
        id: analysisId,
        catalog_entry_id: null,
        predecessor_id: null,
        rules_version: this.rulesVersion,
        status: "processing",
        identification_snapshot_id: snapshotId,
        created_at: occurredAt,
        published_at: null,
        supersede_reason: null,
      },
      identificationInput: {
        schema_version: CATALOG_SCHEMA_VERSION,
        id: snapshotId,
        analysis_version_id: analysisId,
        identification_schema_version: identificationSchemaVersion,
        payload: result,
        payload_sha256: payloadSha256,
        captured_at: occurredAt,
      },
      entities,
    };

    const provenance: ProvenanceRecord = {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: provenanceId,
      analysis_version_id: analysisId,
      kind: "model_assertion",
      source_ids: [],
      source_locators: [],
      resource_attempt_ids: [],
      artifact_ids: [],
      artifact_checksums: [],
      transformations: [{
        id: transformationId,
        kind: "identification_ingestion",
        tool_id: "AnalysisIngestor",
        tool_version: ANALYSIS_INGESTION_RULES_VERSION,
        parameters: {
          identification_snapshot_id: snapshotId,
          identification_result_id: result.id,
          candidate_count: result.candidatos.length,
          discarded_candidate_count: result.candidatos_descartados.length,
          contradiction_count: result.contradicciones.length,
          query_record_count: result.consultas.length,
          accessory_count: result.accesorios.length,
        },
        input_checksums: [payloadSha256],
        output_checksum: null,
        created_at: occurredAt,
      }],
      adapters: [],
      created_at: occurredAt,
    };

    const claims = this.identityClaims(result, analysisId, boardEntityId, snapshotId, scope);
    for (const [index, accessory] of result.accesorios.entries()) {
      claims.push(this.accessoryClaim(
        accessory,
        analysisId,
        accessoryEntityIds[index]!,
        snapshotId,
        index,
        scope,
      ));
    }

    const job: ProcessingJob = {
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: jobId,
      analysis_version_id: analysisId,
      predecessor_analysis_version_id: null,
      kind: "initial_analysis",
      fingerprint: sha256(stableJson({
        operation: "initial_analysis",
        identification_payload_sha256: payloadSha256,
        identification_schema_version: identificationSchemaVersion,
        catalog_schema_version: CATALOG_SCHEMA_VERSION,
        rules_version: this.rulesVersion,
      })),
      state: "queued",
      current_step: null,
      lease_owner: null,
      lease_until: null,
      catalog_entry_id: null,
      created_at: occurredAt,
      updated_at: occurredAt,
    };
    const queuedTransition: ProcessingTransition = {
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: this.nextId("transition"),
      job_id: jobId,
      from_state: null,
      to_state: "queued",
      reason_code: "identification_ingested",
      occurred_at: occurredAt,
    };
    const matchingTransition: ProcessingTransition = {
      schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
      id: this.nextId("transition"),
      job_id: jobId,
      from_state: "queued",
      to_state: "matching_catalog",
      reason_code: "ingestion_completed",
      occurred_at: matchingStartedAt,
    };

    return this.connection.transaction("immediate", (transaction) => {
      const storedAnalysis = this.analyses.save(analysisAggregate, transaction);
      const storedProvenance = this.provenance.save(provenance, transaction);
      const storedClaims = claims.map((claim) => this.evidence.saveClaim(claim, transaction));
      this.jobs.create(job, transaction);
      this.jobs.appendTransition(queuedTransition, {}, transaction);
      this.jobs.appendTransition(matchingTransition, { currentStep: "catalog_matching" }, transaction);
      const storedJob = this.jobs.getById(jobId, transaction);
      if (storedJob === null) throw new Error(`Created job ${jobId} could not be read`);
      return {
        analysis: storedAnalysis,
        job: storedJob,
        transitions: this.jobs.listTransitions(jobId, transaction),
        provenance: storedProvenance,
        claims: storedClaims,
      };
    });
  }

  private identityClaims(
    result: IdentificationResult,
    analysisId: string,
    boardEntityId: string,
    snapshotId: string,
    scope: ApplicabilityScope,
  ): EvidenceClaimAggregate[] {
    return IDENTITY_FIELDS.map(({ input, path }) => {
      const value = present(result.identidad?.[input]);
      const attributeId = this.nextId("attribute");
      const matchingCandidates = value === null
        ? []
        : result.candidatos.filter((candidate) => candidate.atributos[input] === result.identidad?.[input]);
      const evidenceId = value === null ? null : this.nextId("evidence");
      return {
        analysisVersionId: analysisId,
        attribute: {
          schema_version: CATALOG_SCHEMA_VERSION,
          id: attributeId,
          entity_id: boardEntityId,
          path,
          value,
          value_type: "string",
          unit: null,
          state: value === null ? "unknown" : "model_asserted",
          quality: value === null ? "unassessed" : "direct_scoped",
          applicability: scope,
          evidence_ids: evidenceId === null ? [] : [evidenceId],
          derivation: null,
        },
        evidenceRecords: evidenceId === null ? [] : [{
          schema_version: CATALOG_SCHEMA_VERSION,
          id: evidenceId,
          attribute_id: attributeId,
          origin: "model_assertion",
          source_id: null,
          artifact_id: null,
          polarity: "supports",
          source_pointer: `identification-input:${snapshotId}#/identidad/${input}`,
          applicability: scope,
          observed_value: {
            value,
            candidates: matchingCandidates.map((candidate) => ({
              id: candidate.id,
              fuentes: candidate.fuentes,
            })),
          },
        }],
      };
    });
  }

  private accessoryClaim(
    accessory: IdentificationResult["accesorios"][number],
    analysisId: string,
    accessoryEntityId: string,
    snapshotId: string,
    index: number,
    scope: ApplicabilityScope,
  ): EvidenceClaimAggregate {
    const value = present(accessory.nombre);
    const attributeId = this.nextId("attribute");
    const evidenceId = value === null ? null : this.nextId("evidence");
    return {
      analysisVersionId: analysisId,
      attribute: {
        schema_version: CATALOG_SCHEMA_VERSION,
        id: attributeId,
        entity_id: accessoryEntityId,
        path: "accessory.name",
        value,
        value_type: "string",
        unit: null,
        state: value === null ? "unknown" : "model_asserted",
        quality: value === null ? "unassessed" : "direct_scoped",
        applicability: scope,
        evidence_ids: evidenceId === null ? [] : [evidenceId],
        derivation: null,
      },
      evidenceRecords: evidenceId === null ? [] : [{
        schema_version: CATALOG_SCHEMA_VERSION,
        id: evidenceId,
        attribute_id: attributeId,
        origin: "model_assertion",
        source_id: null,
        artifact_id: null,
        polarity: "supports",
        source_pointer: `identification-input:${snapshotId}#/accesorios/${index}`,
        applicability: scope,
        observed_value: accessory,
      }],
    };
  }
}
