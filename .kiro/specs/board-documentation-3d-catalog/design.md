# Design Document: Board Documentation, 3D, and Catalog

## Overview

This design covers Modules C–G after a versioned `IdentificationResult` from `@btc/shared`. This approved C–G delivery explicitly supersedes the earlier `CONTINUIDAD.md` priority limited to Modules A–B, without changing the visual-identification decision rules. It adds documentation retrieval, evidence normalization, geometry, educational content, and a persistent catalog.

The design follows `.kiro/steering/architecture.md` and `requirements.md` in this Spec. A versioned `IdentificationResult` compatible with the supported downstream schema is a prerequisite for Raspberry Pi 5 processing; ingestion rejects a missing, unversioned, or unsupported result before documentation discovery. Raspberry Pi 5 is the first acceptance board. Arduino Nano ESP32 is the next adapter-neutral fixture and is not part of the `First_Acceptance_Gate`.

No implementation, dependency installation, source download, CAD conversion, or API invocation is authorized by this document.

### Existing conventions retained

- TypeScript ESM on Node.js 22+, Fastify 5, React 19, Zod 4, Vitest, and `fast-check`.
- Zod schemas in `packages/shared` are the source of TypeScript types and JSON validation.
- HTTP errors use stable codes; POST operations accept `Idempotency-Key`.
- Provider credentials stay in backend environment configuration and are redacted from logs.
- Routine tests use local fakes. Real suites remain outside `npm test` and fail closed without explicit authorization.
- i18next provides Spanish and English prose. Official names, identifiers, units, and codes are not translated.

Three.js and a SQLite access mechanism are not currently present in the repository. Their addition belongs to implementation tasks after approval. The concrete SQLite implementation will use the Node.js SQLite API behind an internal connection port; no repository or domain contract depends on the driver.

## 2. Architectural Decisions

| ID | Decision | Reason |
|---|---|---|
| D1 | Use a modular monolith in the existing Fastify process, with explicit ports between Modules C–G. | It fits the current deployment while preserving replaceability. |
| D2 | Keep structured state in SQLite and artifact bytes outside SQLite through `ArtifactStore`. | Large files do not bloat the catalog database, and storage can change independently. |
| D3 | Make `AnalysisVersion` immutable after publication. Reanalysis creates a successor. | Prior evidence, failures, and decisions remain auditable. |
| D4 | Start every analysis in an isolated workspace. Reuse occurs only after an explicit sound `CatalogMatch`. | Previous catalog data cannot silently identify a new board. |
| D5 | Use content-addressed artifacts, SHA-256, pending activation, and quarantine. | Deduplication and integrity checks have one deterministic mechanism. |
| D6 | Treat evidence resolution, catalog matching, geometry filtering, card compilation, state transitions, and fingerprints as pure functions. | These rules can be tested deterministically and with properties. |
| D7 | Prefer applicable official CAD, but never convert retrieval or conversion failure into a claim of absence. | Failure and absence have different meanings. |
| D8 | Generate fallback geometry only from admissible per-attribute evidence. | Visual detail cannot imply unsupported precision. |
| D9 | Put every real network operation, including zero-cost queries/downloads, and every paid or credit-consuming external operation behind an applicable persisted `BudgetAuthorization` plus an atomic per-attempt reservation made before external connection or processing. | Zero monetary cost does not remove authorization, attempt, scope, validity, or audit requirements. |
| D10 | Use board names and component manifests only in versioned fixtures/catalog data. | Production control flow remains adapter-neutral. |

## Architecture

```mermaid
flowchart LR
  ID[IdentificationResult] --> ING[AnalysisIngestor]
  ING --> MATCH[IdentityVerifier / CatalogMatcher]
  MATCH --> PLAN[DocumentationPlanner]
  PLAN --> DISC[SourceAdapter ports]
  DISC --> RET[ResourceRetriever port]
  RET --> STORE[ArtifactStore port]
  RET --> NORM[EvidenceNormalizer]
  NORM --> GEO[GeometryPlanner]
  STORE --> GEO
  GEO --> CONV[CadConverter port]
  CONV --> GLBV[GlbValidator]
  NORM --> CARD[EducationalCardCompiler]
  GLBV --> PUB[CatalogPublisher]
  CARD --> PUB
  PUB --> DB[(SQLite repositories)]
  DB --> API[Fastify Catalog API]
  STORE --> API
  API --> UI[React + Three.js]
  AUTH[BudgetGuard / authorization] --> DISC
  AUTH --> RET
  AUTH --> CONV
  OPS[OperationalRecorder] --- ING
  OPS --- RET
  OPS --- CONV
  OPS --- PUB
```

### Module C: documentation and identity verification

- `AnalysisIngestor`: validates `IdentificationResult.schema_version` against the supported downstream compatibility registry and stores an unchanged input snapshot. It rejects Raspberry Pi 5 processing when the result is missing, unversioned, or incompatible, before documentation discovery or any external operation.
- `IdentityVerifier`: distinguishes manufacturer, family, commercial model, physical variant, SKU, PCB revision, software identifier, and accessory; it emits identity attributes and contradictions but does not mutate the input.
- `DocumentationPlanner`: creates an official-first search plan by resource kind.
- `SourceAdapter`: discovers candidates for one publisher/source family. Board-specific knowledge is adapter data, selectors, or fixture data, not orchestration branches.
- `ResourceRetriever`: retrieves bytes under security, authorization, timeout, and size policies.

### Module D: normalization and evidence

- `EvidenceNormalizer`: converts source findings and model assertions into claims, attributes, evidence links, unknowns, derivations, and contradictions.
- `EvidenceResolver`: creates the active per-attribute view. It never deletes claims.
- `ProvenanceService`: links sources, attempts, artifacts, transformations, rules, adapter versions, and timestamps.

### Module E: geometry

- `GeometryPlanner`: selects applicable official CAD or plans evidence-backed fallback geometry.
- `CadConverter`: replaceable backend-only conversion port.
- `GlbValidator`: validates GLB structure, resource limits, node mapping, and dimensional consistency before activation.
- `PartialGeometryBuilder`: deterministic builder for flat or partial representations from admissible dimensions and positions.

### Module F: education and interaction

- `EducationalCardCompiler`: creates localized card view models from admissible claims. It does not invent prose facts.
- `ViewerProjection`: exposes active GLB metadata, face roots, component mappings, evidence coverage, and cards.
- `ThreeJSViewer`: renders the projection; it does not decide whether evidence is valid.

### Module G: catalog and operations

- Repositories persist aggregates, immutable versions, jobs, operation records, authorizations, and validation results.
- `CatalogMatcher` computes reuse decisions from verified identity and applicability.
- `ReanalysisService` creates successor versions without overwriting history.
- `ValidationCoordinator` deduplicates deterministic validation by fingerprint and coordinates single-flight execution.
- `RealE2EPreflightCoordinator` builds and validates the offline `PreflightManifest`, records owner review, and only then accepts a separate matching `BudgetAuthorization`; it does not contact external services.

## Components and Interfaces

### Package layout

The intended layout extends existing workspaces without moving current files:

```text
packages/shared/src/catalog/
  contracts.ts        Zod API/domain schemas and schema versions
  evidence.ts         enums and validated attribute values
  geometry.ts         viewer and mapping contracts
  operations.ts       authorization/operation/validation contracts
packages/server/src/catalog/
  application/        use cases and state machine
  domain/             pure evidence, matching, geometry and card rules
  ports/              SourceAdapter, Retriever, ArtifactStore, CadConverter
  infrastructure/
    sqlite/            connection, migrations, repositories
    artifacts/         LocalArtifactStore
    retrieval/         HTTP retriever and source adapters
    conversion/        converter process adapter
  api/                 Fastify catalog routes
packages/web/src/catalog/
  api.ts
  CatalogProgress.tsx
  BoardCatalogView.tsx
  ThreeJSViewer.tsx
  EducationalCardView.tsx
  EvidencePanel.tsx
fixtures/catalog/
  raspberry-pi-5/
  arduino-nano-esp32/
```

Source adapters may live under `infrastructure/retrieval/adapters/<publisher>`, but they implement the same port and return generic contracts.

## Data Models

All public and persisted structured payloads include `schema_version`. Zod schemas are strict and reject unknown fields at trust boundaries. JSON columns are parsed through their owning schema when read.

```ts
type EvidenceState =
  | "model_asserted"
  | "officially_verified"
  | "nonofficially_supported"
  | "inferred"
  | "unknown"
  | "contradicted";

type QualityClass =
  | "direct_exact"
  | "direct_scoped"
  | "derived"
  | "limited"
  | "unassessed";

type EntityKind = "board" | "accessory" | "component" | "connector" | "label" | "file";
type BoardFace = "front" | "rear";

type ApplicabilityScope = {
  manufacturer: string | null;
  family: string | null;
  commercial_model: string | null;
  physical_variant: string | null;
  sku: string | null;
  pcb_revision: string | null;
  software_identifier: string | null;
  valid_from: string | null;
  valid_to: string | null;
};

type TechnicalAttribute = {
  schema_version: string;
  id: string;
  entity_id: string;
  path: string;                   // e.g. dimensions.width or position.x
  value: string | number | boolean | string[] | null;
  value_type: "string" | "number" | "boolean" | "string_list";
  unit: string | null;
  state: EvidenceState;
  quality: QualityClass;
  applicability: ApplicabilityScope;
  evidence_ids: string[];
  derivation: { rule_id: string; rule_version: string; input_evidence_ids: string[] } | null;
};

type EvidenceRecord = {
  schema_version: string;
  id: string;
  attribute_id: string;
  source_id: string | null;       // null only for preserved model assertions
  artifact_id: string | null;
  polarity: "supports" | "contradicts";
  source_pointer: string | null;  // page, section, table, CAD entity, selector
  applicability: ApplicabilityScope;
  observed_value: unknown;
};
```

`path` comes from a versioned registry. Unknown arbitrary paths are rejected for active catalog data. Units use a configured canonical unit registry; normalization stores the source value in evidence and the canonical value in the attribute.

### Offline real-E2E preflight contracts

The preflight is generated and reviewed using only local configuration, stored artifacts, and deterministic validation results. Creating, validating, or reviewing it performs no DNS lookup, network request, download, provider call, or CAD conversion.

```ts
type PreflightManifest = {
  schema_version: string;
  id: string;
  version: number;
  manifest_sha256: string;
  created_at: string;
  valid_from: string;
  valid_until: string;
  identification_result: { artifact_id: string; sha256: string; schema_version: string };
  photographs: Array<{ artifact_id: string; sha256: string; label: string }>;
  resources: Array<{
    operation_kind: "discover" | "inspect" | "download";
    resource_kind: string;
    exact_locator: string;
    source_adapter_id: string;
    source_adapter_version: string;
  }>;
  converter: {
    id: string;
    version: string;
    allowed_input_formats: string[];
    output_format: "glb";
  } | null;
  isolation: {
    workspace_policy: string;
    process_policy: string;
    network_egress_policy: string;
    credential_policy: string;
  };
  limits: {
    network_attempts: number;
    conversion_attempts: number;
    concurrent_operations: number;
    redirects: number;
    response_bytes: number;
    decompressed_bytes: number;
    operation_timeout_ms: number;
    converter_cpu_ms: number;
    converter_output_bytes: number;
  };
  operations: Array<{
    operation_kind: string;
    exact_resource: string;
    required_attempts: number;
    conservative_amount: number; // zero is explicit, never omitted
    currency_or_credit: string;
  }>;
  conservative_totals: Array<{ amount: number; currency_or_credit: string }>;
  required_attempt_count: number;
  blocking_conditions: string[];
};

type PreflightReview = {
  manifest_id: string;
  manifest_version: number;
  manifest_sha256: string;
  decision: "approved" | "rejected";
  reviewed_by: string;
  reviewed_at: string;
};

type BudgetAuthorization = {
  id: string;
  preflight_manifest_id: string | null;
  preflight_manifest_sha256: string | null;
  operation_kinds: string[];
  exact_resources: string[];
  adapter_ids_and_versions: string[];
  converter_id_and_version: string | null;
  allowed_formats: string[];
  isolation: PreflightManifest["isolation"];
  limits: PreflightManifest["limits"];
  max_attempts: number;
  max_amounts: Array<{ amount: number; currency_or_credit: string }>;
  valid_from: string;
  valid_until: string;
};
```

For the Raspberry Pi 5 `Real_E2E_Run`, `preflight_manifest_id` and `preflight_manifest_sha256` are mandatory. The authorization must equal or narrow every reviewed manifest scope; it cannot add a resource, locator, adapter, converter, format, attempt, cost/credit allowance, validity window, or weaker isolation/limit. Any blocker remains fail-closed.

### Source and artifact ports

```ts
interface SourceAdapter {
  readonly id: string;
  readonly version: string;
  discover(input: DiscoveryInput, signal: AbortSignal): Promise<SourceCandidate[]>;
  inspect(input: InspectionInput, signal: AbortSignal): Promise<SourceFindings>;
}

interface ResourceRetriever {
  retrieve(request: RetrievalRequest, signal: AbortSignal): Promise<RetrievalResult>;
}

interface ArtifactStore {
  put(input: AsyncIterable<Uint8Array>, expected: ArtifactExpectation): Promise<StoredArtifact>;
  open(id: string): Promise<ArtifactRead>;
  verify(id: string): Promise<IntegrityResult>;
  quarantine(id: string, reason: string): Promise<void>;
  deleteUnlinkedPending(before: string): Promise<number>;
}

interface CadConverter {
  readonly id: string;
  readonly version: string;
  convert(request: CadConversionRequest, signal: AbortSignal): Promise<CadConversionResult>;
}
```

`SourceCandidate` contains locator, publisher identity, `official`, resource kind, proposed applicability, and discovery evidence. A candidate is not a verified source merely because an adapter found it. Source adapters do not open sockets or invoke providers directly: they emit exact planned resources or inspect already stored artifacts. Every real request crosses `ResourceRetriever`, which requires an `AttemptReservation` bound to the authorization, operation kind, and exact locator before DNS resolution or connection; requests without that reservation fail closed.

`CadConversionRequest` references stored input artifacts by identifier and checksum. It never accepts an arbitrary client filesystem path or command. Its parameters are a strict allow-listed object. `CadConversionResult` is either a produced artifact stream plus manifest or a structured failure category.

### Geometry and viewer contracts

```ts
type GeometryPart = {
  id: string;
  entity_id: string;
  face: BoardFace | null;
  representation: "cad_mesh" | "flat" | "outline" | "unavailable";
  node_name: string | null;
  dimensions_mm: { x: number | null; y: number | null; z: number | null };
  transform: number[] | null;
  evidence_ids: string[];
  unknown_fields: string[];
};

type ComponentMeshMapping = {
  component_id: string;
  geometry_part_id: string;
  glb_node_name: string;
  face: BoardFace;
  evidence_ids: string[];
  selectable: boolean;
};

type ViewerProjection = {
  schema_version: string;
  catalog_entry_id: string;
  analysis_version_id: string;
  glb_artifact: { id: string; checksum: string; media_type: "model/gltf-binary" } | null;
  available_faces: BoardFace[];
  face_roots: Partial<Record<BoardFace, string>>;
  mappings: ComponentMeshMapping[];
  components: ViewerComponent[];
  coverage: CoverageSummary;
};
```

Every selectable mapping names exactly one node in the validated GLB and links to one catalog component. Front and rear roots are independent. Accessories use distinct entity IDs and roots and never satisfy onboard component coverage.

### Educational cards

A card stores localized prose separately from technical claims:

```ts
type EducationalCard = {
  id: string;
  component_id: string;
  locale: "es" | "en";
  title: string;
  summary: string;
  claim_ids: string[];
  unknown_attribute_ids: string[];
  contradiction_ids: string[];
  source_ids: string[];
};
```

A card claim references exactly one active attribute and its evidence. The compiler partitions claims by `EvidenceState`; unresolved contradictions and unknowns are shown but cannot appear as verified prose. Protected tokens copied from technical data are inserted after prose localization.

## 6. Identity Verification and Evidence Resolution

### Identity verification

The verifier creates separate attributes for all identity dimensions. It compares normalized values but preserves source spelling. Normalization is limited to Unicode normalization, case folding for comparison, and configured separator handling. It does not discard numeric suffixes, revisions, or variant terms.

An identity attribute becomes `officially_verified` only when a direct official source covers the exact applicable scope. Product-family documentation cannot verify a physical variant, SKU, or PCB revision unless its scope explicitly includes it.

Model evidence enters as `model_asserted`. Agreement between models does not promote it. Accessories from `IdentificationResult.accesorios` are persisted as `entity_kind=accessory` and cannot populate board/component identity.

### Active attribute reducer

For each `(analysis_version, entity_id, path, applicability)`:

1. Keep every claim and evidence link.
2. If applicable incompatible claims exist, create or retain an unresolved contradiction and expose `value=null`, `state=contradicted`.
3. Otherwise choose the strongest applicable direct support: official, then non-official, then model assertion.
4. Apply an inference only when its versioned rule and all input evidence are available; expose `state=inferred`.
5. If nothing supports a value, expose `value=null`, `state=unknown`.

Evidence authority is not a numeric confidence score. `QualityClass` describes directness and scope only. A contradiction resolution appends rationale, resolver, time, resolving evidence, and superseding claim; it never removes prior claims.

### Catalog match rule

Automatic reuse requires all of the following:

- officially verified manufacturer and commercial model match;
- every verified discriminator present on either side (physical variant, SKU, PCB revision) is equal;
- the catalog applicability explicitly contains the requested scope; an unknown requested revision/variant cannot match a narrower entry;
- schema/rule versions are readable and compatible;
- reused artifacts pass checksum and quarantine checks;
- no unresolved contradiction affects identity or the reused resource.

Partial name, family alone, image similarity, or a missing discriminator can produce only a rejected match or a manual-review candidate, never automatic reuse. Match decisions store compared attributes and reason codes.

## 7. Documentation Discovery and Retrieval

### Official-first planning

For each resource kind (`product_page`, `schematic`, `pinout`, `bom`, `mechanical`, `cad`, `revision_note`), the planner creates two phases:

1. configured official adapters and official publisher domains;
2. explicitly enabled non-official adapters, only after the official phase reaches a terminal state.

The planner may run official candidates in parallel within a phase. It cannot schedule a non-official attempt while an applicable official adapter remains pending. Completing a search with no official CAD candidate yields `no_official_resource_found`. Timeout, denial, invalid content, interrupted transfer, or conversion failure never does.

Every access creates a `SourceRecord` and `ResourceAttempt`, including failed attempts. The result categories are stable enums: `ok`, `http_error`, `timeout`, `access_denied`, `invalid_content`, `interrupted`, `size_exceeded`, `blocked_security`, and `authorization_rejected`.

### Retrieval security

- HTTPS by default; HTTP requires an explicit development-only policy and is never accepted from client input.
- Source adapters produce locators. Generic API clients cannot submit arbitrary retrieval URLs.
- Validate publisher allow-list, DNS result, and destination IP before the request and after each redirect; block loopback, link-local, private, metadata, and non-network schemes.
- Limit redirects, response bytes, decompressed bytes, duration, and concurrent attempts.
- Sniff media signatures; do not trust `Content-Type` or filename alone.
- Store source locators after stripping user info, fragments when irrelevant, and known secret query parameters.
- Never render retrieved HTML in the application. Documents are downloads or parsed by isolated adapters.

## 8. SQLite Persistence and Migrations

### Connection policy

The SQLite adapter enables `foreign_keys=ON`, `journal_mode=WAL`, a configured `busy_timeout`, and explicit transactions. Repository methods accept a transaction context. Domain code does not issue SQL.

Migrations are forward-only, ordered, checksumed, and executed under an exclusive migration lock before the server accepts catalog traffic. `schema_migrations(version, name, checksum, applied_at)` rejects a changed migration. A production database is backed up before migration by the operational procedure; tests use temporary databases.

### Migration groups

**001_catalog_core**

- `catalog_entries(id, created_at)`
- `analysis_versions(id, catalog_entry_id nullable, predecessor_id nullable, schema_version, rules_version, status, created_at, published_at nullable, supersede_reason nullable)`
- `identification_inputs(id, analysis_version_id unique, schema_version, payload_json, payload_sha256)`
- `entities(id, analysis_version_id, kind, parent_id nullable, stable_key, label)`
- `sources(id, analysis_version_id, publisher, official, locator, publication_date nullable, applicability_json, created_at)`
- `resource_attempts(id, source_id, operation_id, started_at, duration_ms, result, failure_json nullable, artifact_id nullable)`

**002_artifacts_and_evidence**

- `artifacts(id, sha256, byte_size, media_type, store_key, state, created_at, quarantine_reason nullable)` with unique active checksum/store key
- `artifact_links(id, artifact_id, analysis_version_id, role, provenance_id)`
- `provenance(id, analysis_version_id, kind, data_json, created_at)`
- `technical_attributes(id, analysis_version_id, entity_id, path, value_json nullable, value_type, unit nullable, state, quality, applicability_json, derivation_json nullable)`
- `evidence_records(id, attribute_id, source_id nullable, artifact_id nullable, polarity, source_pointer nullable, applicability_json, observed_value_json)`
- `contradictions(id, analysis_version_id, status, affected_path, applicability_json, created_at)`
- `contradiction_claims(contradiction_id, evidence_id)`
- `contradiction_resolutions(id, contradiction_id, rationale, resolving_evidence_id, resolver, resolved_at)`

**003_geometry_and_education**

- `geometry_records(id, analysis_version_id, version, cad_status, source_kind, active_glb_artifact_id nullable, status, created_at)`
- `geometry_parts(id, geometry_record_id, entity_id, face nullable, representation, node_name nullable, dimensions_json, transform_json nullable, unknown_fields_json)`
- `geometry_part_evidence(geometry_part_id, evidence_id)`
- `component_mesh_mappings(id, geometry_record_id, component_id, geometry_part_id, node_name, face, selectable)`
- `educational_cards(id, analysis_version_id, component_id, locale, title, summary)`
- `educational_card_claims(card_id, attribute_id, ordinal)`

**004_operations_and_validation**

- `processing_jobs(id, analysis_version_id, kind, fingerprint, state, current_step, lease_owner nullable, lease_until nullable, created_at, updated_at)`
- `processing_transitions(id, job_id, from_state, to_state, reason, occurred_at)`
- `idempotency_records(scope, key_hash, request_hash, response_status nullable, response_json nullable, state, expires_at)`
- `preflight_manifests(id, version, manifest_sha256, payload_json, valid_from, valid_until, state, created_at)` with immutable `(id, version)` and unique checksum
- `preflight_reviews(id, manifest_id, manifest_version, manifest_sha256, decision, reviewed_by, reviewed_at)`
- `budget_authorizations(id, kind, preflight_manifest_id nullable, preflight_manifest_sha256 nullable, resource_scope_json, max_amounts_json, max_attempts, valid_from, valid_until, state, created_at)`
- `attempt_reservations(id, authorization_id, operation_id, operation_kind, exact_resource, reserved_amount, currency_or_credit, attempt_number, state, created_at)`
- `credit_records(id, authorization_id, reservation_id, operation_id, kind, reserved_amount, charged_amount nullable, released_amount nullable, provider_usage_json nullable, remaining_amount, remaining_attempts, created_at)`
- `operational_records(id, analysis_version_id nullable, kind, input_fingerprint, started_at, duration_ms, result, warnings_json, failure_json nullable, metadata_json)`
- `validation_records(id, fingerprint, check_set_hash, status, cache_status, result, pass_count, failure_count, duration_ms, prior_record_id nullable, authorization_id nullable, created_at)`
- `validation_requests(id, validation_record_id nullable, fingerprint, check_set_hash, trigger, requested_at)`

Append-only tables deny update/delete through repository APIs. Published `analysis_versions` cannot be updated except for a transaction that sets `published_at` and final status once.

### Repository ports

Repositories are aggregate-oriented: `AnalysisRepository`, `EvidenceRepository`, `ArtifactMetadataRepository`, `GeometryRepository`, `EducationRepository`, `CatalogRepository`, `OperationRepository`, `PreflightRepository`, `BudgetRepository`, and `ValidationRepository`. They return validated domain objects, not SQL rows.

## 9. Artifact Storage and Consistency

`LocalArtifactStore` uses an operator-configured root outside the web root and database. Store keys derive from SHA-256, not source filenames. Writes follow:

1. stream to a private temporary file while hashing and enforcing byte limits;
2. compare an expected checksum when present;
3. fsync and atomically rename to the checksum location;
4. reuse existing bytes when the checksum already exists;
5. create/update SQLite metadata as `pending` in a transaction;
6. verify readable bytes and mark `active` in the publication transaction.

If storage succeeds and metadata fails, the bytes are an unlinked pending object eligible for a bounded sweeper. If metadata is pending and storage fails, it remains failed and cannot be active. A checksum mismatch moves bytes to quarantine and invalidates all active projections that depend on them.

`store_key` is opaque. API responses expose an artifact ID and controlled download URL, never a local path. A future object-store implementation must pass the same contract suite and preserve IDs, checksums, and provenance.

## 10. CAD, GLB Validation, and Partial Geometry

### Geometry source selection

1. Use applicable, integrity-valid official CAD when conversion and GLB validation succeed.
2. If retrieval or conversion fails, retain that exact `CAD_Status` and evaluate documented dimensions plus explicitly labeled alternatives.
3. If the completed official search found no CAD candidate, use `no_official_resource_found`; this is not emitted for a failed attempt.
4. Fallback geometry admits only attributes that are applicable and are not `unknown`, `contradicted`, or integrity-failed.

### Conversion isolation

The converter adapter receives artifact IDs, an allow-listed format, resource limits, and a temporary working directory created by the server. It invokes a configured executable without a shell, with fixed argument templates. It has CPU/time/output-size limits, captures bounded diagnostics, and cannot access credentials. Input/output checksums, adapter/converter versions, parameters, duration, warnings, and result are recorded.

### GLB activation checks

`GlbValidator` verifies before activation:

- GLB magic, version, declared length, chunks, JSON, buffer bounds, and finite numeric transforms;
- no external URI or executable/script content;
- configured limits for bytes, nodes, meshes, primitives, triangles, textures, and dimensions;
- supported/allow-listed extensions only;
- unique stable node names required by component mappings;
- each mapping resolves to exactly one node and one component;
- face roots and accessory roots are disjoint;
- dimensions are consistent with applicable verified board dimensions within a configured conversion tolerance.

A failed check leaves the artifact inactive/quarantined as appropriate and records the exact reason.

### Partial fallback

`PartialGeometryBuilder` produces deterministic GLB from a `GeometryRecord`:

- a verified board outline may produce a flat board plane;
- a component with verified footprint/position but unknown height is flat, omitted, or `unavailable`, according to a versioned representation rule;
- unsupported regions appear in coverage metadata, not as decorative geometry;
- front and rear have independent roots and transforms;
- accessories are separate entities and never alter board identity.

The builder emits a manifest from geometry part IDs to GLB node names. `component_mesh_mappings` are accepted only after manifest and GLB validation.

## 11. Processing Model, Idempotency, and Reanalysis

### Job states

```text
queued
  -> matching_catalog
  -> discovering_sources
  -> retrieving_sources
  -> normalizing_evidence
  -> verifying_identity
  -> discovering_cad
  -> retrieving_cad
  -> converting_cad | building_fallback
  -> validating_geometry
  -> compiling_cards
  -> publishing
  -> ready | partial
```

Any external step may enter `blocked_authorization`, `retryable_failure`, or `failed`. Published work may later become `superseded`. Legal transitions are a pure versioned table. Each transition is appended to `processing_transitions`.

`partial` is valid when useful supported content exists but coverage is incomplete. It is not a substitute for unknown values. `failed` means no publishable projection was produced.

### Operation fingerprints

A fingerprint is SHA-256 of canonical JSON containing operation kind, immutable input checksums, applicable scope, schema/rule/adapter/converter versions, and normalized parameters. It excludes timestamps, duration, request IDs, and credentials.

- HTTP idempotency deduplicates the same key only when its request hash also matches; reuse with a different body returns `409 idempotency_conflict`.
- Job fingerprints prevent duplicate completed retrieval/conversion work and support single-flight leases.
- A crashed lease can be reclaimed after expiry; completed operation records remain append-only.

### Reanalysis

Reanalysis always creates a new `AnalysisVersion` with a predecessor. It reevaluates current source revisions, checksums, schemas, rules, adapters, contradictions, and artifact integrity. Valid unchanged artifacts may be linked by checksum; old rows are never rewritten. Publication atomically points the `CatalogEntry` to the new active version while retaining all predecessors.

## 12. HTTP API

All routes are under `/api`, return strict shared contracts, use existing error shape, and propagate a request/operation correlation ID.

| Method and route | Behavior |
|---|---|
| `POST /api/catalog/analyses` | Validate `IdentificationResult`, create isolated analysis, return `202 { analysis_id, state }`. Requires `Idempotency-Key`. |
| `GET /api/catalog/analyses/:id` | Return processing state, transitions, warnings, failures, and resulting catalog/version IDs when available. |
| `POST /api/catalog/analyses/:id/reanalysis` | Create a successor analysis with a reason; never overwrite. Requires `Idempotency-Key`. |
| `GET /api/catalog/entries/:id` | Return catalog summary and active or requested immutable analysis version. |
| `GET /api/catalog/entries/:id/viewer?face=front|rear&lang=es|en` | Return validated viewer projection and cards for one face/locale. |
| `GET /api/catalog/entries/:id/evidence` | Return attributes, evidence classes, contradictions, sources, scopes, and provenance allowed for presentation. |
| `GET /api/artifacts/:id` | Stream an active allow-listed artifact with range support, checksum ETag, and `nosniff`; never serve quarantined/pending bytes. |
| `POST /api/catalog/validations` | Request deterministic validation by check set and fingerprint; may return cached/in-progress result. |
| `GET /api/catalog/validations/:id` | Return category, checks, counts, cache status, and result. |

The browser cannot create preflight reviews or budget authorizations, submit retrieval URLs, choose converter commands, or force real validation. An owner-controlled local configuration/CLI path generates the preflight offline, records review against its immutable checksum, and only afterward accepts a separate schema- and scope-validated authorization.

Representative errors include `unsupported_identification_version` (422), `invalid_contract` (400), `analysis_not_found` (404), `idempotency_conflict` (409), `artifact_not_active` (409), `authorization_required` (403), `budget_exceeded` (403), and `operation_in_progress` (202 with current resource).

## 13. React and Three.js Interaction

`BoardCatalogView` owns selected face, selected component ID, locale, and panel state. `ThreeJSViewer` owns renderer/camera resources only. Selection is keyed by catalog component ID, never by Three.js object identity.

- Load GLB only from the artifact endpoint and verify response checksum against the projection before display.
- Use the validated mapping manifest for raycasting and highlighting. Unmapped meshes are not selectable.
- Clone highlight materials or use a separate outline layer; do not mutate shared source materials.
- Dispose geometries, materials, textures, controls, and renderer resources on version change/unmount.
- A DOM component list is the primary accessible control. Arrow keys move within the list, Enter/Space selects, and focus remains visible.
- The canvas has an accessible description; selected label and card changes use a polite live region.
- Face switching changes only the visible face root. Catalog version, component list, and selected component context remain; if the component has no mapping on that face, the card remains and states that geometry is unavailable on the selected face.
- Cards show sections for official evidence, non-official support, inference, contradiction, and unknowns, plus source links and applicability.
- Partial coverage is explicit: supported count, manifest count when applicable, and omitted/unknown identifiers.

The viewer never infers geometry or evidence from mesh appearance.

## 14. Budget Authorization, Security, and Observability

### Authorization and ledger

`BudgetAuthorization` names exact operation kinds and resources, source adapter identifiers/versions, converter identifier/version and formats when applicable, maximum amounts or credits, attempt limit, and validity interval. The guard applies before **every** real network operation, including discovery, inspection, DNS-dependent access, free queries, and zero-cost downloads, and before every paid or credit-consuming external operation. A zero monetary or credit estimate is stored as zero; it never bypasses authorization or attempt accounting.

Immediately before an adapter, retriever, provider, or external converter can create a connection or begin external processing, `BudgetRepository.reserve` starts `BEGIN IMMEDIATE` and atomically:

1. verifies authorization state and validity;
2. matches operation kind, exact resource/locator, adapter or converter identity/version, format, and applicable manifest scope;
3. verifies the conservative amount or credits, including zero, and remaining attempt allowance;
4. appends one `AttemptReservation` and its reservation `CreditRecord`;
5. decrements the remaining amount/credits and attempt count.

A failed reservation records `authorization_rejected` and invokes no external adapter. Retries require a new reservation, including retries of zero-cost downloads. Concurrent writers cannot commit reservations above the authorization.

On completion, settlement appends charge/release values and provider usage. Missing usage remains `null`; the configured conservative rule retains the reservation. Cost derives from versioned provider rates and usage, never duration. The existing visual-identification ledger remains unchanged. C–G use the SQLite ledger. A real C–G acceptance run consumes a stored compatible versioned `IdentificationResult` associated with the exact named real photographs; it does not silently invoke the visual models again.

### Offline preflight, review, and authorization sequence

The Raspberry Pi 5 real E2E follows this strict order:

1. **Offline manifest generation:** from local configuration and stored checksummed artifacts, produce an immutable versioned `PreflightManifest`. It names the exact photographs and compatible `IdentificationResult`; every exact source resource and locator; each source locator/adapter identifier and version; the converter identifier/version and allowed input/output formats; workspace, process, network-egress, and credential isolation; network/converter concurrency, redirect, byte, decompression, duration, CPU, and output limits; every planned operation with conservative monetary or credit cost, including explicit zero; required attempts and totals; validity interval; and blocking conditions. This step performs no external access or conversion.
2. **Offline completeness validation:** reject an omitted, wildcarded, internally inconsistent, already expired, or unbounded field. A blocker includes a missing or incompatible identification result, absent artifact/checksum, unresolved exact resource, unavailable configured adapter/converter version, unsupported format, failed deterministic prerequisite, missing isolation/limit, stale rate basis, insufficient attempt/cost bound, or unresolved required acceptance evidence plan.
3. **Recorded owner review:** persist `PreflightReview` against the manifest ID, version, and checksum. Rejection, modification after review, or checksum mismatch returns the process to step 1. Review is not authorization and performs no external operation.
4. **Subsequent separate authorization:** only after an approved review may the owner issue a `BudgetAuthorization` referencing the exact manifest checksum. The authorization must match or narrow its resources, operations, resource locators, source adapter identifiers/versions, converter/version/formats, attempts, conservative costs or credits, isolation/limits, and validity; it cannot broaden them.
5. **Run admission and per-attempt reservation:** immediately before the run, revalidate compatibility, review, authorization, validity, and blockers. Then, before each real operation, create the atomic `AttemptReservation` described above. Any missing, mismatched, expired, or blocked item rejects the run before network connection or external processing.

Only this separately authorized real Raspberry Pi 5 `Real_E2E_Run` is submitted to `First_Acceptance_Gate`. Deterministic fixtures, simulations, Arduino Nano ESP32 runs, skipped steps, and unauthorized or partly real runs are recorded outside the gate and cannot satisfy it.

### Security controls

- Credentials are read only from server environment/secret configuration and are passed directly to adapters.
- The sanitizer covers authorization headers, API keys, query secrets, environment secret values, and converter diagnostics.
- SQL uses bound parameters. JSON and enum values are schema-validated before persistence.
- Artifact endpoints use IDs, fixed media allow-lists, `Content-Disposition`, `X-Content-Type-Options: nosniff`, and conservative cache headers.
- Retrieval and conversion follow least privilege and resource limits described above.
- Source documents and CAD are untrusted data. Their embedded instructions are never executed.
- Authorization, reanalysis, contradiction resolution, and publication are audit events.

### Operational records

Every operation appends `OperationalRecord` with kind, fingerprint, start, duration, result, warnings, bounded failure details, and related version IDs. `Registro` receives a sanitized summary for existing JSONL diagnostics; SQLite is the durable catalog audit source. Logs include correlation IDs and checksums, not artifact bytes or secrets.

Metrics distinguish attempt count, duration, bytes, cache hit, failure category, and provider-reported usage. They do not infer cost from latency. `HookRecord` and `ValidationRecord` use the same recorder.

## 15. Validation Deduplication

`ValidationFingerprint` hashes code revision, relevant configuration, Spec versions, fixture checksums, migration checksums, and required check set. The coordinator computes it before any check.

Within one SQLite transaction it:

1. reuses an exact successful record when fingerprint and check-set hash match;
2. otherwise acquires/joins a lease for that pair;
3. attaches every hook/manual request to the same record;
4. appends one final record with checks, counts, duration, trigger set, cache status, and result.

Forced validation requires a separate authorization and links the new record to the prior one. Hooks invoke this coordinator; they perform deterministic local checks only and never modify source code or use external services.

## Error Handling

| Failure | Persisted behavior | User-visible behavior |
|---|---|---|
| Unsupported input version | Input snapshot retained; no job starts | Version-specific 422 |
| Official retrieval fails | Attempt/failure retained; CAD is not marked absent | Partial/progress state with retry reason |
| Artifact integrity fails | Quarantine and dependent projection invalidation | Artifact unavailable; reanalysis required |
| Conversion fails | `conversion_failed`; fallback evaluation continues | Partial geometry when evidence permits |
| GLB validation fails | GLB remains inactive; exact validator reason retained | No unsafe model; fallback or partial state |
| Contradiction remains | Claims retained; active attribute contradicted | Contradiction shown; excluded from verified claims/geometry |
| Preflight/review/authorization is missing, mismatched, expired, broadened, or blocked | Rejection and exact blocker retained; no reservation is created | Real E2E rejected before external access and kept outside the gate |
| Authorization/budget fails | `authorization_rejected`; no adapter call | Blocked state with no implied external validation |
| Process crashes | Lease expires; pending artifacts reconciled | Job resumes/retries without duplicate publication |
| Publication transaction fails | Prior active version remains active | Retryable failure; no half-published catalog |

Retries are configured by failure category, bounded, authorized per attempt, and idempotent by operation fingerprint. Validation/schema/security failures are not retried automatically.

## Testing Strategy

### Deterministic suite

Routine tests use temporary SQLite databases, temporary local artifact stores, local fixture bytes, fake source adapters, a fake retriever, fake converter, fake clock, deterministic IDs, and a deny-all network policy. They consume no real credits.

- Unit tests cover schemas, evidence reduction, identity compatibility, state transitions, geometry filtering, card projection, fingerprints, cost calculation, and errors.
- Property tests use `fast-check`, at least 100 iterations per property, and tags in the form `Feature: board-documentation-3d-catalog, Property N: ...`.
- Repository integration tests run migrations, foreign-key checks, transactions, quarantine, leases, concurrent reservations, and immutable version reads.
- Artifact-store contract tests run against local and in-memory stores.
- UI tests use Testing Library for keyboard selection, face changes, cards, coverage, and accessible names. Three.js rendering uses a local validated GLB fixture and a renderer seam; visual appearance uses a small visual-regression suite when the renderer is available.
- Simulated E2E runs React → Fastify → SQLite/artifact store → fake adapters/converter. It is distinct from real E2E.

The named deterministic scenarios are: official-first planning, failed retrieval without false absence, checksum mismatch, unknown attribute, contradiction, partial geometry, conversion failure, false match rejection, valid reuse, reanalysis versioning, and budget rejection.

### Separately authorized Raspberry Pi 5 real E2E

A future command, excluded from `npm test`, accepts only a reviewed offline `PreflightManifest` plus a separate matching `BudgetAuthorization`. It refuses to start when either record is absent, incomplete, mismatched, expired, broadened, or blocked. The preflight identifies the exact Raspberry Pi 5 photographs and compatible versioned stored `IdentificationResult`; exact real resources and resource locators; source adapter IDs and versions; converter ID/version and allowed formats; isolation controls; operation and resource limits; conservative per-operation and total cost/credits, including explicit zero; required attempts; validity; and blockers. Each admitted real operation still obtains its own atomic attempt reservation before external connection or processing.

The run records each step as `real`, `fixture`, `simulated`, `skipped`, or `unauthorized`. The `First_Acceptance_Gate` is invoked exclusively for this authorized real Raspberry Pi 5 run and passes only if:

- front and rear faces have applicable evidence-backed geometry;
- every item in the versioned Raspberry Pi 5 `KeyComponentManifest` has applicable official evidence, one validated selectable mapping, and an educational card;
- all active artifacts pass integrity and GLB validation;
- every real-required step actually ran under the reviewed manifest, matching authorization, and per-attempt reservation.

Any missing source, attribute, mapping, card, face, real step, review, authorization, or reservation fails with an itemized report. A deterministic, fixture, simulated, skipped, unauthorized, or partly real result stays outside `First_Acceptance_Gate` and remains unvalidated for that gate.

Arduino Nano ESP32 fixtures then run through the same schemas, ports, repositories, rules, and gate evaluator. Its completion does not affect the Raspberry Pi 5 gate. Board names and component lists live only in fixture/manifests.

## Correctness Properties

*A correctness property states behavior that must hold for all valid generated inputs. The properties below target pure or low-cost in-memory logic. External services, UI layout, converter execution, and SQLite concurrency also require example-based or integration tests.*

### Property 1: Contract serialization round trip

For any valid C–G public or persisted contract value, serializing to JSON and parsing with the matching versioned Zod schema produces an equivalent value, including explicit `null` unknowns and applicability scopes.

**Validates: Requirements 3.1, 3.8, 4.3**

### Property 2: Downstream ingestion preserves uncertainty and separation

For any supported `Identification_Output`, ingestion preserves candidates, provenance, unknowns, contradictions, discarded candidates, state, and model assertions, while every accessory remains a separate accessory entity and no model assertion is promoted without applicable source evidence.

**Validates: Requirements 1.1, 1.4, 1.5**

### Property 3: Missing or unsupported identification input is non-mutating

For any Raspberry Pi 5 processing request whose `IdentificationResult` is missing, unversioned, or incompatible with the supported downstream schema, ingestion returns the applicable version/prerequisite error, creates no processing or documentation-discovery job, performs no external operation, and leaves any supplied input unchanged.

**Validates: Requirements 1.2, 1.3**

### Property 4: Official discovery always precedes non-official retrieval

For any generated discovery plan containing official and non-official candidates, no non-official candidate is eligible for retrieval until every applicable official adapter in that resource-kind phase has reached a terminal state.

**Validates: Requirements 2.1**

### Property 5: Identity dimensions remain distinct

For any combination of manufacturer, family, commercial model, physical variant, SKU, PCB revision, software identifier, and accessory values, normalization preserves each value in its own attribute and never uses an accessory to satisfy a board identity attribute.

**Validates: Requirements 2.2, 1.5**

### Property 6: Per-attribute evidence resolution is conservative

For any set of claims and applicability scopes, the active attribute is officially verified only by applicable direct official support, non-officially supported only by applicable non-official support, inferred only with a recorded rule and all input evidence, unknown with `null` when unsupported, and contradicted with `null` when applicable claims are incompatible; contradicted attributes are absent from verified geometry and educational claims.

**Validates: Requirements 2.3, 2.4, 3.2, 3.3, 3.4, 3.5**

### Property 7: Contradiction resolution is append-only

For any contradiction and valid resolution, resolving it preserves every prior claim and appends the rationale, resolving evidence, resolver, and time without altering earlier analysis versions.

**Validates: Requirements 3.6, 7.6**

### Property 8: Completeness is local

For any aggregate containing mixed attribute and artifact states, changing one item's completeness changes only projections that depend on that item and never assigns a single completeness value to the entire board.

**Validates: Requirements 3.7**

### Property 9: Artifact storage is content-addressed and activation-safe

For any artifact byte sequences, equal bytes produce one stored content object with multiple provenance links, unequal bytes cannot share an active checksum identity, and an expected-checksum mismatch or incomplete storage/metadata outcome never yields an active artifact.

**Validates: Requirements 2.6, 4.4, 4.5, 4.6**

### Property 10: CAD absence is never inferred from failure

For any completed or incomplete official CAD search history, `no_official_resource_found` is emitted only when the configured official search completed without a candidate; any retrieval or conversion failure retains its failure status and leaves documented fallback inputs eligible.

**Validates: Requirements 2.7, 2.8, 5.2**

### Property 11: Geometry source selection prefers usable official CAD

For any applicable geometry candidates, an integrity-valid usable official CAD result is selected over non-official or reconstructed alternatives, and no failed or contradicted input can become active geometry.

**Validates: Requirements 5.1, 5.9**

### Property 12: Fallback geometry contains only supported detail

For any set of entities, dimensions, positions, faces, and evidence, every emitted fallback part and non-null measurement links to applicable admissible evidence; unknown heights never create volume, unsupported regions remain unknown, and front, rear, and accessory roots remain separate.

**Validates: Requirements 5.5, 5.6, 5.7, 5.8**

### Property 13: Conversion records are reproducible

For any conversion request and result, its provenance contains exact input and output checksums, converter identifier/version, canonical parameters, duration, warnings, and result, and equal deterministic inputs produce the same operation fingerprint.

**Validates: Requirements 5.3, 5.4, 11.1**

### Property 14: Component mappings resolve uniquely

For any validated viewer projection, every selectable component mapping resolves to exactly one GLB node, one geometry part, one catalog component, one face, and applicable evidence; no unmapped node is selectable.

**Validates: Requirements 6.2, 8.4**

### Property 15: Educational projections preserve evidence truth

For any component claim set and locale, card claims form disjoint evidence-state sections, every technical claim links all supporting sources and applicability, omitted coverage produces no replacement claim, and localization preserves official names, identifiers, units, and codes.

**Validates: Requirements 6.3, 6.4, 6.5, 6.7**

### Property 16: Face switching preserves catalog context

For any viewer state and target face, switching faces preserves catalog entry, analysis version, and selected component context while exposing geometry only from the target face.

**Validates: Requirements 6.8**

### Property 17: Catalog matching is sound and invalidatable

For any input identity and catalog entry, automatic reuse occurs only when required verified identity attributes, explicit applicability, readable schema versions, artifact integrity, and contradiction state are compatible; partial names, family-only similarity, unknown out-of-scope discriminators, changed checksums, expired scope, contradictions, or integrity failure reject or invalidate reuse with a reason.

**Validates: Requirements 7.1, 7.2, 7.3, 7.4**

### Property 18: Reanalysis preserves isolation and history

For any catalog history and reanalysis trigger, a new board analysis contains no prior catalog links before an accepted match, and any changed evidence/source/schema/rule/adapter result creates a successor version without mutating predecessor versions, discarded candidates, or failures.

**Validates: Requirements 7.5, 7.6, 7.7, 7.8**

### Property 19: Acceptance gate admits only the authorized real Raspberry Pi 5 run with complete coverage

For any validation run and key-component manifest, `First_Acceptance_Gate` is evaluated only when the run is the separately authorized real Raspberry Pi 5 `Real_E2E_Run` with no deterministic, simulated, skipped, or unauthorized required operation; once admitted, it passes exactly when front and rear have evidence-backed geometry and every manifest component has applicable official evidence, one validated selectable mapping, and one educational card, otherwise reporting every missing category.

**Validates: Requirements 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.9**

### Property 20: Every real operation is authorized, reserved, and ledger-conserving

For any sequence of real network operations, including free queries and zero-cost downloads, and paid or credit-consuming external operations and settlements, no adapter, retriever, provider, or external converter is invoked without an applicable current `BudgetAuthorization`; every accepted operation atomically reserves one attempt and its conservative amount, including explicit zero, before connection or external processing; over-scope requests are rejected; and reservations equal charges plus releases plus retained conservative amounts without exceeding authorized totals.

**Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5, 9.7**

### Property 21: Cost depends on rates and usage, not duration

For any fixed provider rate and reported usage, varying operation duration does not change calculated cost; changing usage changes cost according to the configured rate formula.

**Validates: Requirements 9.6**

### Property 22: Secrets never cross persistence or API boundaries

For any configured secret value and any source, operation, credit, report, or frontend projection containing that value in a redactable field, the persisted/presented result does not contain the secret or a credential-bearing locator.

**Validates: Requirements 9.8**

### Property 23: Offline preflight, review, and authorization are ordered and exact

For any proposed Raspberry Pi 5 `Real_E2E_Run`, no real operation is admitted unless an offline `PreflightManifest` completely specifies the exact photographs, compatible versioned identification result, resources and locators, source adapters and versions, converter/version/formats, isolation controls, limits, conservative per-operation and total costs or credits including zero, required attempts, validity, and blockers; a recorded approval references that exact manifest checksum; and a subsequent separate `BudgetAuthorization` matches or narrows it. Any omission, wildcard, mismatch, expiry, post-review change, or active blocker rejects the run before external connection or processing.

**Validates: Requirements 10.4, 10.5, 10.6, 10.7**

### Property 24: Real-validation reporting is truthful

For any mix of real, fixture, simulated, skipped, and unauthorized validation steps, the report partitions steps into distinct categories, records each origin/result, and marks every simulated, skipped, or unauthorized real-required step as unvalidated.

**Validates: Requirements 10.8, 10.9, 10.10**

### Property 25: Validation fingerprints deduplicate exact work

For any validation requests, only requests with the same validation fingerprint and required check-set hash may share a successful cached or in-progress result; different inputs cannot collide at the application level, and forced repeats require authorization and link to the prior record.

**Validates: Requirements 11.4, 11.5, 11.6, 11.7, 11.9**

### Property 26: Validation result aggregation is exact

For any finite set of executed checks, the single final `ValidationRecord` contains exactly those checks, exact pass/failure counts, trigger set, cache status, duration, and a final result derived from the check outcomes.

**Validates: Requirements 11.8**

## 19. Requirements Traceability

| Requirements | Design sections |
|---|---|
| 1 | Overview, 3, 5, 6, 11, 12 |
| 2 | 3, 5–7, 9 |
| 3 | 5, 6, 8, 10 |
| 4 | 8, 9 |
| 5 | 5, 9, 10 |
| 6 | 5, 12, 13 |
| 7 | 6, 8, 11 |
| 8 | 3, 14, 17 |
| 9 | 8, 12, 14 |
| 10 | 5, 14, 15, 17 |
| 11 | 8, 11, 14, 15 |

## 20. Deferred Implementation Choices

These choices are intentionally deferred to tasks or adapter implementation and are not presented as verified:

- exact converter executable(s), supported CAD formats, and sandbox mechanism;
- exact official source adapters and publisher selectors;
- calibrated GLB resource limits and dimensional tolerance;
- final Raspberry Pi 5 component manifest and source locators;
- verified real-operation rates, provider availability, and authorization values;
- object storage beyond the local `ArtifactStore` implementation.

Each must be resolved through versioned configuration, adapters, fixtures, and separately approved real validation, not board-name branches in orchestration. Before any Raspberry Pi 5 real E2E authorization, the reviewed offline `PreflightManifest` must resolve the exact selected resources and locators, source adapter IDs and versions, converter/version/formats, isolation, limits, conservative costs, attempts, validity, and blockers; unresolved choices block authorization.
