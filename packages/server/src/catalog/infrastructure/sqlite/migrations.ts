import { createHash } from "node:crypto";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../../ports";
import { openCatalogDatabase, type OpenCatalogDatabaseOptions } from "./connection";

export interface CatalogMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export interface AppliedMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

export type MigrationIntegrityErrorCode =
  | "invalid_migration_definition"
  | "altered_applied_migration"
  | "unknown_applied_migration"
  | "migration_history_gap";

export class MigrationIntegrityError extends Error {
  constructor(
    readonly code: MigrationIntegrityErrorCode,
    message: string,
    readonly version: number | null = null,
  ) {
    super(message);
    this.name = "MigrationIntegrityError";
  }
}

const MIGRATION_001_SQL = `
CREATE TABLE catalog_entries (
  id TEXT PRIMARY KEY,
  schema_version TEXT NOT NULL,
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  active_analysis_version_id TEXT NULL REFERENCES analysis_versions(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE analysis_versions (
  id TEXT PRIMARY KEY,
  catalog_entry_id TEXT NULL REFERENCES catalog_entries(id) ON DELETE RESTRICT,
  predecessor_id TEXT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  schema_version TEXT NOT NULL,
  rules_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'processing', 'blocked', 'partial', 'failed', 'published', 'superseded')),
  created_at TEXT NOT NULL,
  published_at TEXT NULL,
  supersede_reason TEXT NULL,
  CHECK ((status = 'published' AND published_at IS NOT NULL) OR (status <> 'published' AND published_at IS NULL)),
  CHECK ((status = 'superseded' AND supersede_reason IS NOT NULL) OR status <> 'superseded'),
  CHECK (predecessor_id IS NULL OR predecessor_id <> id)
) STRICT;

CREATE TABLE identification_inputs (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL UNIQUE REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  schema_version TEXT NOT NULL,
  identification_schema_version TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*'),
  captured_at TEXT NOT NULL
) STRICT;

CREATE TABLE entities (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('board', 'accessory', 'component', 'connector', 'label', 'file')),
  parent_id TEXT NULL REFERENCES entities(id) ON DELETE RESTRICT,
  stable_key TEXT NOT NULL,
  label TEXT NULL,
  UNIQUE (analysis_version_id, stable_key),
  CHECK (parent_id IS NULL OR parent_id <> id)
) STRICT;

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  publisher TEXT NOT NULL,
  official INTEGER NOT NULL CHECK (official IN (0, 1)),
  locator TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('product_page', 'schematic', 'pinout', 'bom', 'mechanical', 'cad', 'revision_note', 'image', 'other')),
  publication_date TEXT NULL,
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  created_at TEXT NOT NULL,
  accessed_at TEXT NULL,
  retrieval_result TEXT NULL,
  CHECK ((accessed_at IS NULL AND retrieval_result IS NULL) OR (accessed_at IS NOT NULL AND retrieval_result IS NOT NULL)),
  CHECK (retrieval_result IS NULL OR retrieval_result IN ('ok', 'http_error', 'timeout', 'access_denied', 'invalid_content', 'interrupted', 'size_exceeded', 'blocked_security', 'authorization_rejected'))
) STRICT;

CREATE TABLE resource_attempts (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  result TEXT NOT NULL CHECK (result IN ('ok', 'http_error', 'timeout', 'access_denied', 'invalid_content', 'interrupted', 'size_exceeded', 'blocked_security', 'authorization_rejected')),
  failure_json TEXT NULL CHECK (failure_json IS NULL OR json_valid(failure_json)),
  artifact_id TEXT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  CHECK ((result = 'ok' AND failure_json IS NULL) OR (result <> 'ok' AND failure_json IS NOT NULL))
) STRICT;

CREATE INDEX idx_analysis_versions_catalog_entry ON analysis_versions(catalog_entry_id);
CREATE INDEX idx_entities_analysis_version ON entities(analysis_version_id);
CREATE INDEX idx_sources_analysis_version ON sources(analysis_version_id);
CREATE INDEX idx_resource_attempts_source ON resource_attempts(source_id);
CREATE INDEX idx_resource_attempts_operation ON resource_attempts(operation_id);
`;

const MIGRATION_002_SQL = `
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  media_type TEXT NOT NULL,
  store_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'quarantined', 'failed')),
  created_at TEXT NOT NULL,
  quarantine_reason TEXT NULL,
  CHECK ((state = 'quarantined' AND quarantine_reason IS NOT NULL) OR (state <> 'quarantined' AND quarantine_reason IS NULL))
) STRICT;

CREATE UNIQUE INDEX uq_artifacts_active_sha256 ON artifacts(sha256) WHERE state = 'active';
CREATE UNIQUE INDEX uq_artifacts_active_store_key ON artifacts(store_key) WHERE state = 'active';

CREATE TABLE provenance (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('retrieval', 'model_assertion', 'normalization', 'derivation', 'conversion', 'generation')),
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE artifact_links (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  analysis_version_id TEXT NOT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('identification_input', 'source_resource', 'cad_input', 'geometry_output', 'photograph', 'supporting_document')),
  provenance_id TEXT NOT NULL REFERENCES provenance(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE technical_attributes (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE RESTRICT,
  path TEXT NOT NULL,
  value_json TEXT NULL CHECK (value_json IS NULL OR json_valid(value_json)),
  value_type TEXT NOT NULL CHECK (value_type IN ('string', 'number', 'boolean', 'string_list')),
  unit TEXT NULL CHECK (unit IS NULL OR unit IN ('mm', 'deg', 'g', 'V', 'A', 'W', 'Hz', 'B', 'bit', 'count')),
  state TEXT NOT NULL CHECK (state IN ('model_asserted', 'officially_verified', 'nonofficially_supported', 'inferred', 'unknown', 'contradicted')),
  quality TEXT NOT NULL CHECK (quality IN ('direct_exact', 'direct_scoped', 'derived', 'limited', 'unassessed')),
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  derivation_json TEXT NULL CHECK (derivation_json IS NULL OR json_valid(derivation_json)),
  CHECK ((state IN ('unknown', 'contradicted') AND value_json IS NULL) OR (state NOT IN ('unknown', 'contradicted') AND value_json IS NOT NULL)),
  CHECK ((state = 'inferred' AND derivation_json IS NOT NULL) OR (state <> 'inferred' AND derivation_json IS NULL)),
  UNIQUE (analysis_version_id, entity_id, path, applicability_json)
) STRICT;

CREATE TABLE evidence_records (
  id TEXT PRIMARY KEY,
  attribute_id TEXT NOT NULL REFERENCES technical_attributes(id) ON DELETE RESTRICT,
  origin TEXT NOT NULL CHECK (origin IN ('model_assertion', 'source')),
  source_id TEXT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  artifact_id TEXT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  polarity TEXT NOT NULL CHECK (polarity IN ('supports', 'contradicts')),
  source_pointer TEXT NULL,
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  observed_value_json TEXT NOT NULL CHECK (json_valid(observed_value_json)),
  CHECK ((origin = 'source' AND source_id IS NOT NULL) OR (origin = 'model_assertion' AND source_id IS NULL))
) STRICT;

CREATE TABLE contradictions (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('unresolved', 'resolved')),
  affected_path TEXT NOT NULL,
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE contradiction_claims (
  contradiction_id TEXT NOT NULL REFERENCES contradictions(id) ON DELETE RESTRICT,
  evidence_id TEXT NOT NULL REFERENCES evidence_records(id) ON DELETE RESTRICT,
  PRIMARY KEY (contradiction_id, evidence_id)
) STRICT;

CREATE TABLE contradiction_resolutions (
  id TEXT PRIMARY KEY,
  contradiction_id TEXT NOT NULL REFERENCES contradictions(id) ON DELETE RESTRICT,
  rationale TEXT NOT NULL,
  resolving_evidence_id TEXT NOT NULL REFERENCES evidence_records(id) ON DELETE RESTRICT,
  resolver TEXT NOT NULL,
  resolved_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_artifact_links_artifact ON artifact_links(artifact_id);
CREATE INDEX idx_artifact_links_analysis_version ON artifact_links(analysis_version_id);
CREATE INDEX idx_provenance_analysis_version ON provenance(analysis_version_id);
CREATE INDEX idx_technical_attributes_analysis_entity ON technical_attributes(analysis_version_id, entity_id);
CREATE INDEX idx_evidence_records_attribute ON evidence_records(attribute_id);
CREATE INDEX idx_evidence_records_source ON evidence_records(source_id);
CREATE INDEX idx_contradictions_analysis_version ON contradictions(analysis_version_id);
CREATE INDEX idx_contradiction_claims_evidence ON contradiction_claims(evidence_id);
CREATE INDEX idx_contradiction_resolutions_contradiction ON contradiction_resolutions(contradiction_id);
`;

const MIGRATION_003_SQL = `
CREATE TABLE geometry_records (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version > 0),
  cad_status TEXT NOT NULL CHECK (cad_status IN ('not_searched', 'candidate_found', 'retrieved', 'retrieval_failed', 'conversion_failed', 'usable', 'no_official_resource_found')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('official_cad', 'alternative_cad', 'evidence_fallback', 'none')),
  coverage_state TEXT NOT NULL CHECK (coverage_state IN ('complete', 'partial', 'unavailable')),
  active_glb_artifact_id TEXT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('draft', 'validated', 'active', 'excluded')),
  created_at TEXT NOT NULL,
  UNIQUE (analysis_version_id, version),
  CHECK (cad_status <> 'usable' OR active_glb_artifact_id IS NOT NULL),
  CHECK (status <> 'active' OR active_glb_artifact_id IS NOT NULL)
) STRICT;

CREATE UNIQUE INDEX uq_geometry_records_active_analysis
  ON geometry_records(analysis_version_id) WHERE status = 'active';

CREATE TABLE geometry_parts (
  id TEXT PRIMARY KEY,
  geometry_record_id TEXT NOT NULL REFERENCES geometry_records(id) ON DELETE RESTRICT,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE RESTRICT,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('board', 'accessory', 'component', 'connector', 'label')),
  face TEXT NULL CHECK (face IS NULL OR face IN ('front', 'rear')),
  representation TEXT NOT NULL CHECK (representation IN ('cad_mesh', 'flat', 'outline', 'unavailable')),
  node_name TEXT NULL,
  dimensions_json TEXT NOT NULL CHECK (json_valid(dimensions_json)),
  transform_json TEXT NULL CHECK (transform_json IS NULL OR json_valid(transform_json)),
  unknown_fields_json TEXT NOT NULL CHECK (json_valid(unknown_fields_json)),
  CHECK ((entity_kind = 'accessory') OR face IS NOT NULL),
  CHECK ((representation = 'unavailable' AND node_name IS NULL) OR (representation <> 'unavailable' AND node_name IS NOT NULL)),
  UNIQUE (geometry_record_id, id)
) STRICT;

CREATE TABLE geometry_part_evidence (
  geometry_part_id TEXT NOT NULL REFERENCES geometry_parts(id) ON DELETE RESTRICT,
  evidence_id TEXT NOT NULL REFERENCES evidence_records(id) ON DELETE RESTRICT,
  PRIMARY KEY (geometry_part_id, evidence_id)
) STRICT;

CREATE TABLE component_mesh_mappings (
  id TEXT PRIMARY KEY,
  geometry_record_id TEXT NOT NULL REFERENCES geometry_records(id) ON DELETE RESTRICT,
  component_id TEXT NOT NULL REFERENCES entities(id) ON DELETE RESTRICT,
  geometry_part_id TEXT NOT NULL REFERENCES geometry_parts(id) ON DELETE RESTRICT,
  node_name TEXT NOT NULL,
  face TEXT NOT NULL CHECK (face IN ('front', 'rear')),
  selectable INTEGER NOT NULL CHECK (selectable IN (0, 1)),
  UNIQUE (geometry_record_id, component_id, face),
  UNIQUE (geometry_record_id, node_name)
) STRICT;

CREATE TABLE component_mesh_mapping_evidence (
  mapping_id TEXT NOT NULL REFERENCES component_mesh_mappings(id) ON DELETE RESTRICT,
  evidence_id TEXT NOT NULL REFERENCES evidence_records(id) ON DELETE RESTRICT,
  PRIMARY KEY (mapping_id, evidence_id)
) STRICT;

CREATE TABLE educational_cards (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  component_id TEXT NOT NULL REFERENCES entities(id) ON DELETE RESTRICT,
  locale TEXT NOT NULL CHECK (locale IN ('es', 'en')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  UNIQUE (analysis_version_id, component_id, locale)
) STRICT;

CREATE TABLE educational_card_claims (
  card_id TEXT NOT NULL REFERENCES educational_cards(id) ON DELETE RESTRICT,
  attribute_id TEXT NOT NULL REFERENCES technical_attributes(id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (card_id, attribute_id),
  UNIQUE (card_id, ordinal)
) STRICT;

CREATE TABLE educational_card_unknowns (
  card_id TEXT NOT NULL REFERENCES educational_cards(id) ON DELETE RESTRICT,
  attribute_id TEXT NOT NULL REFERENCES technical_attributes(id) ON DELETE RESTRICT,
  PRIMARY KEY (card_id, attribute_id)
) STRICT;

CREATE TABLE educational_card_contradictions (
  card_id TEXT NOT NULL REFERENCES educational_cards(id) ON DELETE RESTRICT,
  contradiction_id TEXT NOT NULL REFERENCES contradictions(id) ON DELETE RESTRICT,
  PRIMARY KEY (card_id, contradiction_id)
) STRICT;

CREATE TABLE educational_card_sources (
  card_id TEXT NOT NULL REFERENCES educational_cards(id) ON DELETE RESTRICT,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  PRIMARY KEY (card_id, source_id)
) STRICT;

CREATE INDEX idx_geometry_records_analysis_version ON geometry_records(analysis_version_id);
CREATE INDEX idx_geometry_parts_record ON geometry_parts(geometry_record_id);
CREATE INDEX idx_geometry_parts_entity ON geometry_parts(entity_id);
CREATE INDEX idx_geometry_part_evidence_evidence ON geometry_part_evidence(evidence_id);
CREATE INDEX idx_component_mesh_mappings_component ON component_mesh_mappings(component_id);
CREATE INDEX idx_component_mesh_mapping_evidence_evidence ON component_mesh_mapping_evidence(evidence_id);
CREATE INDEX idx_educational_cards_analysis_component ON educational_cards(analysis_version_id, component_id);
CREATE INDEX idx_educational_card_claims_attribute ON educational_card_claims(attribute_id);

CREATE TRIGGER trg_analysis_versions_publish_fields_immutable
BEFORE UPDATE ON analysis_versions
WHEN OLD.status <> 'published' AND NEW.status = 'published' AND (
  NEW.id IS NOT OLD.id OR
  NEW.catalog_entry_id IS NOT OLD.catalog_entry_id OR
  NEW.predecessor_id IS NOT OLD.predecessor_id OR
  NEW.schema_version IS NOT OLD.schema_version OR
  NEW.rules_version IS NOT OLD.rules_version OR
  NEW.created_at IS NOT OLD.created_at OR
  NEW.supersede_reason IS NOT OLD.supersede_reason
)
BEGIN
  SELECT RAISE(ABORT, 'publishing may only set status and published_at');
END;

CREATE TRIGGER trg_analysis_versions_published_no_update
BEFORE UPDATE ON analysis_versions
WHEN OLD.status = 'published' OR OLD.published_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'published analysis versions are immutable');
END;

CREATE TRIGGER trg_analysis_versions_published_no_delete
BEFORE DELETE ON analysis_versions
WHEN OLD.status = 'published' OR OLD.published_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'published analysis versions are immutable');
END;

CREATE TRIGGER trg_geometry_parts_analysis_scope_insert
BEFORE INSERT ON geometry_parts
WHEN NOT EXISTS (
  SELECT 1
  FROM geometry_records AS geometry
  JOIN entities AS entity ON entity.id = NEW.entity_id
  WHERE geometry.id = NEW.geometry_record_id
    AND entity.analysis_version_id = geometry.analysis_version_id
    AND entity.kind = NEW.entity_kind
)
BEGIN
  SELECT RAISE(ABORT, 'geometry part entity must belong to the same analysis and kind');
END;

CREATE TRIGGER trg_component_mesh_mappings_scope_insert
BEFORE INSERT ON component_mesh_mappings
WHEN NOT EXISTS (
  SELECT 1
  FROM geometry_records AS geometry
  JOIN geometry_parts AS part ON part.id = NEW.geometry_part_id
  JOIN entities AS component ON component.id = NEW.component_id
  WHERE geometry.id = NEW.geometry_record_id
    AND part.geometry_record_id = geometry.id
    AND part.entity_id = component.id
    AND part.face = NEW.face
    AND part.node_name = NEW.node_name
    AND component.analysis_version_id = geometry.analysis_version_id
    AND component.kind = 'component'
)
BEGIN
  SELECT RAISE(ABORT, 'component mapping must resolve one same-analysis component part, face, and node');
END;

CREATE TRIGGER trg_educational_cards_scope_insert
BEFORE INSERT ON educational_cards
WHEN NOT EXISTS (
  SELECT 1 FROM entities
  WHERE id = NEW.component_id
    AND analysis_version_id = NEW.analysis_version_id
    AND kind = 'component'
)
BEGIN
  SELECT RAISE(ABORT, 'educational card component must belong to the same analysis');
END;

CREATE TRIGGER trg_educational_card_claims_scope_insert
BEFORE INSERT ON educational_card_claims
WHEN NOT EXISTS (
  SELECT 1
  FROM educational_cards AS card
  JOIN technical_attributes AS attribute ON attribute.id = NEW.attribute_id
  WHERE card.id = NEW.card_id
    AND attribute.analysis_version_id = card.analysis_version_id
    AND attribute.entity_id = card.component_id
    AND attribute.state IN ('officially_verified', 'nonofficially_supported', 'inferred')
)
BEGIN
  SELECT RAISE(ABORT, 'educational claims require an admissible same-component attribute');
END;
`;

const MIGRATION_004_SQL = `
CREATE TABLE processing_jobs (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NOT NULL UNIQUE REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  predecessor_analysis_version_id TEXT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  catalog_entry_id TEXT NULL REFERENCES catalog_entries(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('initial_analysis', 'reanalysis')),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('queued', 'matching_catalog', 'discovering_sources', 'retrieving_sources', 'normalizing_evidence', 'verifying_identity', 'discovering_cad', 'retrieving_cad', 'converting_cad', 'building_fallback', 'validating_geometry', 'compiling_cards', 'publishing', 'blocked_authorization', 'retryable_failure', 'failed', 'ready', 'partial', 'superseded')),
  current_step TEXT NULL,
  lease_owner TEXT NULL,
  lease_until TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((kind = 'reanalysis') = (predecessor_analysis_version_id IS NOT NULL)),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
  CHECK (julianday(updated_at) >= julianday(created_at)),
  CHECK (state NOT IN ('queued', 'matching_catalog') OR catalog_entry_id IS NULL)
) STRICT;

CREATE TABLE processing_transitions (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES processing_jobs(id) ON DELETE RESTRICT,
  from_state TEXT NULL CHECK (from_state IS NULL OR from_state IN ('queued', 'matching_catalog', 'discovering_sources', 'retrieving_sources', 'normalizing_evidence', 'verifying_identity', 'discovering_cad', 'retrieving_cad', 'converting_cad', 'building_fallback', 'validating_geometry', 'compiling_cards', 'publishing', 'blocked_authorization', 'retryable_failure', 'failed', 'ready', 'partial', 'superseded')),
  to_state TEXT NOT NULL CHECK (to_state IN ('queued', 'matching_catalog', 'discovering_sources', 'retrieving_sources', 'normalizing_evidence', 'verifying_identity', 'discovering_cad', 'retrieving_cad', 'converting_cad', 'building_fallback', 'validating_geometry', 'compiling_cards', 'publishing', 'blocked_authorization', 'retryable_failure', 'failed', 'ready', 'partial', 'superseded')),
  reason TEXT NOT NULL,
  occurred_at TEXT NOT NULL
) STRICT;

CREATE TABLE idempotency_records (
  scope TEXT NOT NULL,
  key_hash TEXT NOT NULL CHECK (length(key_hash) = 64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  response_status INTEGER NULL CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  response_json TEXT NULL CHECK (response_json IS NULL OR json_valid(response_json)),
  state TEXT NOT NULL CHECK (state IN ('in_progress', 'completed', 'failed')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (scope, key_hash),
  CHECK (julianday(expires_at) > julianday(created_at)),
  CHECK ((state = 'in_progress' AND response_status IS NULL AND response_json IS NULL) OR state <> 'in_progress'),
  CHECK ((state = 'completed' AND response_status IS NOT NULL AND response_json IS NOT NULL) OR state <> 'completed')
) STRICT;

CREATE TABLE preflight_manifests (
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  manifest_sha256 TEXT NOT NULL UNIQUE CHECK (length(manifest_sha256) = 64 AND manifest_sha256 NOT GLOB '*[^0-9a-f]*'),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  valid_from TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready', 'blocked', 'expired')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (id, version),
  UNIQUE (id, version, manifest_sha256),
  CHECK (julianday(valid_until) > julianday(valid_from)),
  CHECK (julianday(created_at) < julianday(valid_until))
) STRICT;

CREATE TABLE preflight_reviews (
  id TEXT PRIMARY KEY,
  manifest_id TEXT NOT NULL,
  manifest_version INTEGER NOT NULL,
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64 AND manifest_sha256 NOT GLOB '*[^0-9a-f]*'),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reviewed_by TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  UNIQUE (id, manifest_id, manifest_version, manifest_sha256),
  FOREIGN KEY (manifest_id, manifest_version, manifest_sha256)
    REFERENCES preflight_manifests(id, version, manifest_sha256) ON DELETE RESTRICT
) STRICT;

CREATE TABLE budget_authorizations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('real_network', 'paid_external', 'real_e2e', 'forced_validation')),
  preflight_manifest_id TEXT NULL,
  preflight_manifest_version INTEGER NULL,
  preflight_manifest_sha256 TEXT NULL CHECK (preflight_manifest_sha256 IS NULL OR (length(preflight_manifest_sha256) = 64 AND preflight_manifest_sha256 NOT GLOB '*[^0-9a-f]*')),
  reviewed_by_review_id TEXT NULL,
  resource_scope_json TEXT NOT NULL CHECK (json_valid(resource_scope_json)),
  max_amounts_json TEXT NOT NULL CHECK (json_valid(max_amounts_json)),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
  valid_from TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked', 'exhausted', 'expired')),
  authorized_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (julianday(valid_until) > julianday(valid_from)),
  CHECK (
    (preflight_manifest_id IS NOT NULL AND preflight_manifest_version IS NOT NULL AND preflight_manifest_sha256 IS NOT NULL AND reviewed_by_review_id IS NOT NULL)
    OR
    (kind <> 'real_e2e' AND preflight_manifest_id IS NULL AND preflight_manifest_version IS NULL AND preflight_manifest_sha256 IS NULL AND reviewed_by_review_id IS NULL)
  ),
  FOREIGN KEY (preflight_manifest_id, preflight_manifest_version, preflight_manifest_sha256)
    REFERENCES preflight_manifests(id, version, manifest_sha256) ON DELETE RESTRICT,
  FOREIGN KEY (reviewed_by_review_id, preflight_manifest_id, preflight_manifest_version, preflight_manifest_sha256)
    REFERENCES preflight_reviews(id, manifest_id, manifest_version, manifest_sha256) ON DELETE RESTRICT
) STRICT;

CREATE TABLE operational_records (
  id TEXT PRIMARY KEY,
  analysis_version_id TEXT NULL REFERENCES analysis_versions(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('documentation_discovery', 'source_inspection', 'resource_retrieval', 'cad_conversion', 'geometry_build', 'geometry_validation', 'catalog_match', 'catalog_reanalysis', 'catalog_publication', 'budget_reservation', 'budget_settlement', 'hook', 'validation', 'real_e2e')),
  input_fingerprint TEXT NOT NULL CHECK (length(input_fingerprint) = 64 AND input_fingerprint NOT GLOB '*[^0-9a-f]*'),
  correlation_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  result TEXT NOT NULL CHECK (result IN ('succeeded', 'failed', 'blocked', 'partial', 'skipped', 'cancelled')),
  warnings_json TEXT NOT NULL CHECK (json_valid(warnings_json)),
  failure_json TEXT NULL CHECK (failure_json IS NULL OR json_valid(failure_json)),
  related_version_ids_json TEXT NOT NULL CHECK (json_valid(related_version_ids_json)),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  CHECK ((result = 'succeeded' AND failure_json IS NULL) OR result <> 'succeeded'),
  CHECK ((result IN ('failed', 'blocked') AND failure_json IS NOT NULL) OR result NOT IN ('failed', 'blocked'))
) STRICT;

CREATE TABLE hook_records (
  operational_record_id TEXT PRIMARY KEY REFERENCES operational_records(id) ON DELETE RESTRICT,
  trigger TEXT NOT NULL CHECK (trigger IN ('pre_tool_use', 'post_tool_use', 'session_start', 'stop', 'user_prompt_submit', 'pre_task_exec', 'post_task_exec', 'post_file_create', 'post_file_save', 'post_file_delete')),
  action TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('succeeded', 'failed', 'blocked', 'partial', 'skipped', 'cancelled')),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0)
) STRICT;

CREATE TABLE attempt_reservations (
  id TEXT PRIMARY KEY,
  authorization_id TEXT NOT NULL REFERENCES budget_authorizations(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL,
  operation_kind TEXT NOT NULL CHECK (operation_kind IN ('documentation_discovery', 'source_inspection', 'resource_retrieval', 'cad_conversion', 'geometry_build', 'geometry_validation', 'catalog_match', 'catalog_reanalysis', 'catalog_publication', 'budget_reservation', 'budget_settlement', 'hook', 'validation', 'real_e2e')),
  exact_resource TEXT NOT NULL,
  adapter_id_and_version TEXT NULL,
  converter_id_and_version TEXT NULL,
  format TEXT NULL,
  reserved_amount REAL NOT NULL CHECK (reserved_amount >= 0),
  currency_or_credit TEXT NOT NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'released', 'retained', 'rejected')),
  created_at TEXT NOT NULL,
  UNIQUE (authorization_id, attempt_number),
  UNIQUE (authorization_id, operation_id)
) STRICT;

CREATE TABLE credit_records (
  id TEXT PRIMARY KEY,
  authorization_id TEXT NOT NULL REFERENCES budget_authorizations(id) ON DELETE RESTRICT,
  reservation_id TEXT NULL REFERENCES attempt_reservations(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reservation', 'settlement', 'release', 'retention', 'rejection')),
  reserved_amount REAL NOT NULL CHECK (reserved_amount >= 0),
  charged_amount REAL NULL CHECK (charged_amount IS NULL OR charged_amount >= 0),
  released_amount REAL NULL CHECK (released_amount IS NULL OR released_amount >= 0),
  currency_or_credit TEXT NOT NULL,
  provider_usage_json TEXT NULL CHECK (provider_usage_json IS NULL OR json_valid(provider_usage_json)),
  provider_usage_cost REAL NULL CHECK (provider_usage_cost IS NULL OR provider_usage_cost >= 0),
  rate_basis_version TEXT NULL,
  remaining_amount REAL NOT NULL CHECK (remaining_amount >= 0),
  remaining_attempts INTEGER NOT NULL CHECK (remaining_attempts >= 0),
  operational_record_id TEXT NOT NULL REFERENCES operational_records(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  CHECK (provider_usage_json IS NOT NULL OR provider_usage_cost IS NULL),
  CHECK (provider_usage_cost IS NULL OR rate_basis_version IS NOT NULL)
) STRICT;

CREATE TABLE validation_records (
  id TEXT PRIMARY KEY,
  operational_record_id TEXT NOT NULL UNIQUE REFERENCES operational_records(id) ON DELETE RESTRICT,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  check_set_hash TEXT NOT NULL CHECK (length(check_set_hash) = 64 AND check_set_hash NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL CHECK (status = 'completed'),
  cache_status TEXT NOT NULL CHECK (cache_status IN ('miss', 'hit', 'joined', 'forced')),
  result TEXT NOT NULL CHECK (result IN ('passed', 'failed', 'unvalidated')),
  checks_json TEXT NOT NULL CHECK (json_valid(checks_json)),
  request_ids_json TEXT NOT NULL CHECK (json_valid(request_ids_json)),
  triggers_json TEXT NOT NULL CHECK (json_valid(triggers_json)),
  pass_count INTEGER NOT NULL CHECK (pass_count >= 0),
  failure_count INTEGER NOT NULL CHECK (failure_count >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  prior_record_id TEXT NULL REFERENCES validation_records(id) ON DELETE RESTRICT,
  authorization_id TEXT NULL REFERENCES budget_authorizations(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  CHECK ((cache_status = 'forced' AND prior_record_id IS NOT NULL AND authorization_id IS NOT NULL) OR cache_status <> 'forced'),
  CHECK ((cache_status = 'hit' AND prior_record_id IS NOT NULL AND result = 'passed') OR cache_status <> 'hit'),
  CHECK (cache_status IN ('hit', 'forced') OR prior_record_id IS NULL)
) STRICT;

CREATE TABLE validation_requests (
  id TEXT PRIMARY KEY,
  validation_record_id TEXT NULL REFERENCES validation_records(id) ON DELETE RESTRICT,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  check_set_hash TEXT NOT NULL CHECK (length(check_set_hash) = 64 AND check_set_hash NOT GLOB '*[^0-9a-f]*'),
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'hook', 'checkpoint', 'api')),
  requested_at TEXT NOT NULL
) STRICT;

CREATE TABLE validation_leases (
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  check_set_hash TEXT NOT NULL CHECK (length(check_set_hash) = 64 AND check_set_hash NOT GLOB '*[^0-9a-f]*'),
  lease_owner TEXT NOT NULL,
  lease_until TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (fingerprint, check_set_hash),
  CHECK (julianday(lease_until) > julianday(created_at))
) STRICT;

CREATE INDEX idx_processing_jobs_fingerprint ON processing_jobs(fingerprint);
CREATE INDEX idx_processing_transitions_job ON processing_transitions(job_id, occurred_at);
CREATE INDEX idx_preflight_reviews_manifest ON preflight_reviews(manifest_id, manifest_version);
CREATE INDEX idx_budget_authorizations_manifest ON budget_authorizations(preflight_manifest_id, preflight_manifest_version);
CREATE INDEX idx_attempt_reservations_authorization ON attempt_reservations(authorization_id, attempt_number);
CREATE INDEX idx_credit_records_authorization ON credit_records(authorization_id, created_at);
CREATE INDEX idx_operational_records_fingerprint ON operational_records(input_fingerprint);
CREATE INDEX idx_validation_records_fingerprint ON validation_records(fingerprint, check_set_hash, result);
CREATE INDEX idx_validation_requests_fingerprint ON validation_requests(fingerprint, check_set_hash);

CREATE TRIGGER trg_preflight_manifests_no_update
BEFORE UPDATE ON preflight_manifests
BEGIN
  SELECT RAISE(ABORT, 'preflight manifests are immutable; create a new version');
END;

CREATE TRIGGER trg_preflight_manifests_no_delete
BEFORE DELETE ON preflight_manifests
BEGIN
  SELECT RAISE(ABORT, 'preflight manifests are immutable; create a new version');
END;

CREATE TRIGGER trg_preflight_reviews_no_update
BEFORE UPDATE ON preflight_reviews
BEGIN
  SELECT RAISE(ABORT, 'preflight reviews are append-only');
END;

CREATE TRIGGER trg_preflight_reviews_no_delete
BEFORE DELETE ON preflight_reviews
BEGIN
  SELECT RAISE(ABORT, 'preflight reviews are append-only');
END;

CREATE TRIGGER trg_budget_authorizations_review_insert
BEFORE INSERT ON budget_authorizations
WHEN NEW.preflight_manifest_id IS NOT NULL AND NOT EXISTS (
  SELECT 1
  FROM preflight_reviews AS review
  JOIN preflight_manifests AS manifest
    ON manifest.id = review.manifest_id
   AND manifest.version = review.manifest_version
   AND manifest.manifest_sha256 = review.manifest_sha256
  WHERE review.id = NEW.reviewed_by_review_id
    AND review.manifest_id = NEW.preflight_manifest_id
    AND review.manifest_version = NEW.preflight_manifest_version
    AND review.manifest_sha256 = NEW.preflight_manifest_sha256
    AND review.decision = 'approved'
    AND manifest.state = 'ready'
    AND julianday(NEW.valid_from) >= julianday(manifest.valid_from)
    AND julianday(NEW.valid_until) <= julianday(manifest.valid_until)
)
BEGIN
  SELECT RAISE(ABORT, 'preflight-bound authorization requires an approved checksum-matched ready manifest review');
END;

CREATE TRIGGER trg_budget_authorizations_scope_immutable
BEFORE UPDATE ON budget_authorizations
WHEN NEW.id IS NOT OLD.id
  OR NEW.kind IS NOT OLD.kind
  OR NEW.preflight_manifest_id IS NOT OLD.preflight_manifest_id
  OR NEW.preflight_manifest_version IS NOT OLD.preflight_manifest_version
  OR NEW.preflight_manifest_sha256 IS NOT OLD.preflight_manifest_sha256
  OR NEW.reviewed_by_review_id IS NOT OLD.reviewed_by_review_id
  OR NEW.resource_scope_json IS NOT OLD.resource_scope_json
  OR NEW.max_amounts_json IS NOT OLD.max_amounts_json
  OR NEW.max_attempts IS NOT OLD.max_attempts
  OR NEW.valid_from IS NOT OLD.valid_from
  OR NEW.valid_until IS NOT OLD.valid_until
  OR NEW.authorized_by IS NOT OLD.authorized_by
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'budget authorization scope is immutable');
END;

CREATE TRIGGER trg_processing_transitions_no_update
BEFORE UPDATE ON processing_transitions BEGIN SELECT RAISE(ABORT, 'processing transitions are append-only'); END;
CREATE TRIGGER trg_processing_transitions_no_delete
BEFORE DELETE ON processing_transitions BEGIN SELECT RAISE(ABORT, 'processing transitions are append-only'); END;
CREATE TRIGGER trg_credit_records_no_update
BEFORE UPDATE ON credit_records BEGIN SELECT RAISE(ABORT, 'credit records are append-only'); END;
CREATE TRIGGER trg_credit_records_no_delete
BEFORE DELETE ON credit_records BEGIN SELECT RAISE(ABORT, 'credit records are append-only'); END;
CREATE TRIGGER trg_operational_records_no_update
BEFORE UPDATE ON operational_records BEGIN SELECT RAISE(ABORT, 'operational records are append-only'); END;
CREATE TRIGGER trg_operational_records_no_delete
BEFORE DELETE ON operational_records BEGIN SELECT RAISE(ABORT, 'operational records are append-only'); END;
CREATE TRIGGER trg_hook_records_no_update
BEFORE UPDATE ON hook_records BEGIN SELECT RAISE(ABORT, 'hook records are append-only'); END;
CREATE TRIGGER trg_hook_records_no_delete
BEFORE DELETE ON hook_records BEGIN SELECT RAISE(ABORT, 'hook records are append-only'); END;
CREATE TRIGGER trg_validation_records_no_update
BEFORE UPDATE ON validation_records BEGIN SELECT RAISE(ABORT, 'validation records are append-only'); END;
CREATE TRIGGER trg_validation_records_no_delete
BEFORE DELETE ON validation_records BEGIN SELECT RAISE(ABORT, 'validation records are append-only'); END;

CREATE TRIGGER trg_validation_requests_attachment_matches_insert
BEFORE INSERT ON validation_requests
WHEN NEW.validation_record_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM validation_records
  WHERE id = NEW.validation_record_id
    AND fingerprint = NEW.fingerprint
    AND check_set_hash = NEW.check_set_hash
)
BEGIN
  SELECT RAISE(ABORT, 'validation request attachment must match fingerprint and check set');
END;

CREATE TRIGGER trg_validation_requests_attachment_matches_update
BEFORE UPDATE OF validation_record_id ON validation_requests
WHEN NEW.validation_record_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM validation_records
  WHERE id = NEW.validation_record_id
    AND fingerprint = NEW.fingerprint
    AND check_set_hash = NEW.check_set_hash
)
BEGIN
  SELECT RAISE(ABORT, 'validation request attachment must match fingerprint and check set');
END;

CREATE TRIGGER trg_validation_requests_attach_once
BEFORE UPDATE ON validation_requests
WHEN NEW.id IS NOT OLD.id
  OR NEW.fingerprint IS NOT OLD.fingerprint
  OR NEW.check_set_hash IS NOT OLD.check_set_hash
  OR NEW.trigger IS NOT OLD.trigger
  OR NEW.requested_at IS NOT OLD.requested_at
  OR OLD.validation_record_id IS NOT NULL
  OR NEW.validation_record_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'validation requests may only attach one final record once');
END;

CREATE TRIGGER trg_validation_requests_no_delete
BEFORE DELETE ON validation_requests
BEGIN
  SELECT RAISE(ABORT, 'validation requests are append-only');
END;
`;

const MIGRATION_005_SQL = `
ALTER TABLE resource_attempts
  ADD COLUMN request_header_profile_json TEXT NULL
  CHECK (request_header_profile_json IS NULL OR json_valid(request_header_profile_json));

ALTER TABLE attempt_reservations
  ADD COLUMN request_header_profile_json TEXT NULL
  CHECK (request_header_profile_json IS NULL OR json_valid(request_header_profile_json));
`;

const MIGRATION_006_SQL = `
CREATE TABLE catalog_publication_snapshots (
  catalog_entry_id TEXT NOT NULL,
  analysis_version_id TEXT NOT NULL,
  locale TEXT NOT NULL CHECK (locale IN ('es', 'en')),
  viewer_json TEXT NOT NULL CHECK (json_valid(viewer_json)),
  gate_report_json TEXT NOT NULL CHECK (json_valid(gate_report_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (catalog_entry_id, analysis_version_id, locale),
  FOREIGN KEY (catalog_entry_id) REFERENCES catalog_entries(id) ON DELETE RESTRICT,
  FOREIGN KEY (analysis_version_id) REFERENCES analysis_versions(id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER trg_catalog_publication_snapshots_no_update
BEFORE UPDATE ON catalog_publication_snapshots
BEGIN SELECT RAISE(ABORT, 'catalog publication snapshots are immutable'); END;
CREATE TRIGGER trg_catalog_publication_snapshots_no_delete
BEFORE DELETE ON catalog_publication_snapshots
BEGIN SELECT RAISE(ABORT, 'catalog publication snapshots are immutable'); END;
`;

export const CATALOG_MIGRATIONS: readonly CatalogMigration[] = Object.freeze([
  Object.freeze({ version: 1, name: "001_catalog_core", sql: MIGRATION_001_SQL }),
  Object.freeze({ version: 2, name: "002_artifacts_and_evidence", sql: MIGRATION_002_SQL }),
  Object.freeze({ version: 3, name: "003_geometry_and_education", sql: MIGRATION_003_SQL }),
  Object.freeze({ version: 4, name: "004_operations_and_validation", sql: MIGRATION_004_SQL }),
  Object.freeze({ version: 5, name: "005_request_header_profile_binding", sql: MIGRATION_005_SQL }),
  Object.freeze({ version: 6, name: "006_catalog_publication_snapshots", sql: MIGRATION_006_SQL }),
]);

const CREATE_MIGRATION_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  name TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL CHECK (length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*'),
  applied_at TEXT NOT NULL
) STRICT;
`;

export function migrationChecksum(migration: Pick<CatalogMigration, "sql">): string {
  return createHash("sha256").update(migration.sql, "utf8").digest("hex");
}

function validateMigrationDefinitions(migrations: readonly CatalogMigration[]): void {
  let previous = 0;
  for (const migration of migrations) {
    const expectedPrefix = `${migration.version.toString().padStart(3, "0")}_`;
    if (!Number.isSafeInteger(migration.version)
      || migration.version <= previous
      || !migration.name.startsWith(expectedPrefix)
      || migration.sql.trim().length === 0) {
      throw new MigrationIntegrityError(
        "invalid_migration_definition",
        `Invalid or unordered catalog migration definition: ${migration.name}`,
        Number.isSafeInteger(migration.version) ? migration.version : null,
      );
    }
    previous = migration.version;
  }
}

function readAppliedMigrations(transaction: SqliteExecutorPort): AppliedMigration[] {
  return transaction.prepare(
    "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version",
  ).all().map((row) => ({
    version: Number(row.version),
    name: String(row.name),
    checksum: String(row.checksum),
    appliedAt: String(row.applied_at),
  }));
}

function validateAppliedHistory(
  applied: readonly AppliedMigration[],
  migrations: readonly CatalogMigration[],
): void {
  const definitions = new Map(migrations.map((migration) => [migration.version, migration]));
  let previous = 0;

  for (const record of applied) {
    if (!Number.isSafeInteger(record.version) || record.version <= previous) {
      throw new MigrationIntegrityError(
        "migration_history_gap",
        `Catalog migration history is unordered at version ${record.version}`,
        record.version,
      );
    }
    const definition = definitions.get(record.version);
    if (!definition) {
      throw new MigrationIntegrityError(
        "unknown_applied_migration",
        `Database contains unsupported catalog migration version ${record.version}`,
        record.version,
      );
    }
    const expectedChecksum = migrationChecksum(definition);
    if (record.name !== definition.name || record.checksum !== expectedChecksum) {
      throw new MigrationIntegrityError(
        "altered_applied_migration",
        `Applied catalog migration ${record.version} does not match ${definition.name}`,
        record.version,
      );
    }
    previous = record.version;
  }

  const appliedVersions = new Set(applied.map((record) => record.version));
  const maximumApplied = applied.at(-1)?.version ?? 0;
  const missingEarlier = migrations.find(
    (migration) => migration.version < maximumApplied && !appliedVersions.has(migration.version),
  );
  if (missingEarlier) {
    throw new MigrationIntegrityError(
      "migration_history_gap",
      `Catalog migration history is missing version ${missingEarlier.version}`,
      missingEarlier.version,
    );
  }
}

export interface RunCatalogMigrationsOptions {
  readonly migrations?: readonly CatalogMigration[];
  readonly now?: () => string;
}

/** Verifies and applies all pending migrations under one exclusive transaction. */
export function runCatalogMigrations(
  connection: SqliteConnectionPort,
  options: RunCatalogMigrationsOptions = {},
): readonly AppliedMigration[] {
  const migrations = options.migrations ?? CATALOG_MIGRATIONS;
  validateMigrationDefinitions(migrations);
  const now = options.now ?? (() => new Date().toISOString());

  return connection.transaction("exclusive", (transaction) => {
    transaction.exec(CREATE_MIGRATION_TABLE_SQL);
    const applied = readAppliedMigrations(transaction);
    validateAppliedHistory(applied, migrations);
    const appliedVersions = new Set(applied.map((record) => record.version));
    const newlyApplied: AppliedMigration[] = [];
    const insert = transaction.prepare(
      "INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
    );

    for (const migration of migrations) {
      if (appliedVersions.has(migration.version)) continue;
      transaction.exec(migration.sql);
      const record: AppliedMigration = {
        version: migration.version,
        name: migration.name,
        checksum: migrationChecksum(migration),
        appliedAt: now(),
      };
      insert.run([record.version, record.name, record.checksum, record.appliedAt]);
      newlyApplied.push(record);
    }

    return newlyApplied;
  });
}

/** Startup helper: migration integrity failure closes the connection and fails before traffic starts. */
export function openMigratedCatalogDatabase(
  connectionOptions: OpenCatalogDatabaseOptions,
  migrationOptions: RunCatalogMigrationsOptions = {},
): SqliteConnectionPort {
  const connection = openCatalogDatabase(connectionOptions);
  try {
    runCatalogMigrations(connection, migrationOptions);
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}
