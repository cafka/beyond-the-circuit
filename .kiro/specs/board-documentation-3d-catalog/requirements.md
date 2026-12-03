# Requirements Document

## Introduction

This Spec covers one vertical delivery across Modules C–G after the versioned visual-identification output: official documentation discovery and verification, technical normalization, evidence-backed geometry, interactive education, and persistent catalog management. The current delivery request explicitly supersedes the earlier `CONTINUIDAD.md` priority limited to Modules A–B and authorizes this single vertical Modules C–G Spec. Execution requires a versioned `IdentificationResult` compatible with the supported downstream schema for Raspberry Pi 5. Arduino Nano ESP32 must use the same generic contracts but is outside the first acceptance gate.

This Spec follows Steering `architecture` and the approved `visual-identification` and `visual-identification-reliability` Specs. This document authorizes no implementation, dependency installation, permission change, or external service invocation by itself. Public HTTPS documentation and CAD retrieval, free local STEP-to-GLB conversion, and Real_E2E_Run admission follow Requirements 9 and 10 without per-operation authorization gates; paid external AI remains subject to the server-enforced Global_Consumption_Limit and Cost_Ledger.

> **Supersession note — owner decision dated December 2, 2026:** Requirements 8–10 and the related glossary definitions replace prior per-operation authorization, review-manifest, approval, and reservation gates for public HTTPS retrieval, free local conversion, and real E2E admission.

## Glossary

- **System**: Beyond the Circuit, including the responsive web frontend and backend services.
- **IdentificationResult**: Concrete versioned JSON contract produced by the approved visual-identification flow and consumed as the Identification_Output by this Spec.
- **Identification_Output**: Compatible `IdentificationResult` including candidate identity, state, evidence assertions, unknowns, contradictions, discarded candidates, accessories, and query records.
- **Documentation_Service**: Backend component that locates resources and determines what each resource supports.
- **Official_Source**: Resource published by the board manufacturer or an officially designated maintainer, with a verifiable publisher identity and applicability scope.
- **Source_Record**: Stored description of a source, including publisher, official status, locator, access time, publication date when available, applicability scope, and retrieval result.
- **Resource_Attempt**: One retrieval or conversion attempt with start time, duration, result code, failure details, and produced artifact references.
- **Artifact**: Retrieved or generated file, such as a document, image, CAD file, or GLB file.
- **Artifact_Store**: Replaceable storage port whose first implementation stores Artifact bytes locally outside SQLite.
- **Checksum**: Cryptographic content digest used to identify Artifact bytes and detect changes.
- **Provenance_Record**: Trace from an Artifact or Technical_Attribute to source locators, Resource_Attempts, checksums, transformations, adapter versions, and creation times.
- **Catalog_Database**: SQLite database that stores structured catalog, evidence, provenance, processing, and version metadata.
- **Technical_Attribute**: One normalized fact about identity, dimensions, position, orientation, material, face, connector, component, label, or file.
- **Evidence_Record**: Link between one Technical_Attribute and the source scope supporting or contradicting the Technical_Attribute.
- **Evidence_State**: One of `model_asserted`, `officially_verified`, `nonofficially_supported`, `inferred`, `unknown`, or `contradicted`.
- **Contradiction_Record**: Traceable set of incompatible claims, their sources, affected attributes, status, and resolution history.
- **CAD_Status**: One of `not_searched`, `candidate_found`, `retrieved`, `retrieval_failed`, `conversion_failed`, `usable`, or `no_official_resource_found`; retrieval or conversion failure does not mean absence.
- **Geometry_Record**: Versioned geometry description whose parts and dimensions link to supporting Evidence_Records.
- **Board_Face**: Front or rear side of a board, represented only to the detail supported by evidence.
- **CAD_Converter**: Replaceable backend port that converts supported CAD inputs to GLB and reports deterministic inputs, outputs, versions, warnings, and failures.
- **GLB**: Binary glTF Artifact rendered by the web frontend.
- **ThreeJS_Viewer**: Three.js interface that renders Geometry_Records and maps selectable geometry to catalog entities.
- **Key_Component_Manifest**: Versioned, non-empty acceptance list of component identifiers selected for educational coverage, with required source scope for each component.
- **Educational_Card**: Localized component explanation with verified claims, explicit unknowns, and links to supporting sources.
- **Catalog_Entry**: Versioned aggregate for one board identity and applicability scope, including sources, attributes, artifacts, geometry, cards, and processing history.
- **Catalog_Match**: Reuse decision based on compatible verified identity attributes and source applicability, not on partial name similarity.
- **Analysis_Version**: Immutable snapshot of a Catalog_Entry created by one documented set of sources, rules, adapters, and schema versions.
- **Global_Consumption_Limit**: Configurable aggregate ceiling for paid Gemini and other paid external AI usage, enforced by backend services across concurrent operations.
- **Cost_Ledger**: Server-side ledger of pending aggregate exposure, provider-reported usage, calculated charges, releases, and remaining Global_Consumption_Limit for paid external AI.
- **Cost_Ledger_Record**: One append-only Cost_Ledger entry for a paid external AI operation, including known usage and cost values or explicit unknown values.
- **Idempotency_Key**: Stable identifier derived from valid operation inputs and operation type, used to reuse completed successful work without suppressing retries after failure.
- **Public_HTTPS_Retrieval**: Documentation or CAD discovery and download from a public HTTPS resource, subject to network and content safety controls but not to per-operation approval or monetary reservation.
- **Network_Safety_Controls**: Runtime enforcement of HTTPS, SSRF prevention, DNS resolution and destination IP classification, redirect validation, response-size limits, time limits, and concurrency limits for Public_HTTPS_Retrieval.
- **SQL_Integrity_Controls**: Database constraints and transactional checks that preserve valid relationships and atomic state changes in the Catalog_Database and Cost_Ledger.
- **Local_STEP_GLB_Conversion**: Free STEP-to-GLB conversion performed through the local CAD_Converter without a paid external service.
- **Deterministic_Fixture**: Versioned local input and expected result that requires no network access or paid service.
- **Preflight_Manifest**: Optional versioned reproducibility or debugging record that can describe inputs, source adapters, resource locators, CAD_Converter version, formats, isolation controls, operation limits, estimated cost, and blocking observations; absence, review state, or mismatch of a Preflight_Manifest does not gate runtime admission.
- **Real_E2E_Run**: End-to-end test using real Raspberry Pi 5 photographs, a compatible versioned IdentificationResult, and real documentation or conversion resources; runtime safety controls and the Global_Consumption_Limit govern applicable operations.
- **Operational_Record**: Append-only record of operation type, input fingerprint, start time, duration, result, warnings, failure, and related version identifiers.
- **Hook_Record**: Operational_Record for an automated hook, including trigger, action, result, and duration.
- **Validation_Fingerprint**: Digest of code, configuration, Spec, and Deterministic_Fixture inputs that affect a validation result.
- **Validation_Record**: Operational_Record containing Validation_Fingerprint, checks executed, pass and failure counts, duration, trigger, and final result.
- **First_Acceptance_Gate**: Acceptance evaluation performed exclusively by the real Raspberry Pi 5 Real_E2E_Run, using both evidence-supported Board_Faces and every component in the approved Key_Component_Manifest; deterministic fixtures and simulations cannot satisfy this gate.

## Requirements

### Requirement 1: Downstream input and scope

**User Story:** As a catalog maintainer, I want the documentation flow to consume the existing identification result without losing uncertainty, so that later modules do not turn visual assertions into facts.

#### Acceptance Criteria

1. WHEN the Documentation_Service receives an IdentificationResult, THE Documentation_Service SHALL validate schema-version compatibility and preserve candidate identities, evidence provenance, unknowns, contradictions, discarded candidates, accessories, and identification state in the Identification_Output.
2. IF Raspberry Pi 5 processing is requested without a versioned IdentificationResult compatible with the supported Identification_Output schema, THEN THE Documentation_Service SHALL reject processing before documentation discovery starts.
3. IF the Identification_Output schema version is unsupported, THEN THE Documentation_Service SHALL reject processing with a version-specific error and preserve the original Identification_Output unchanged.
4. WHEN the Identification_Output contains model-asserted evidence, THE System SHALL store the evidence with Evidence_State `model_asserted` until an applicable source supports another Evidence_State.
5. WHILE an accessory is present in the Identification_Output, THE System SHALL keep the accessory separate from the board identity and onboard components.
6. THE System SHALL express board-specific differences through versioned data, source adapters, and generic contracts.

### Requirement 2: Official documentation and resource tracking

**User Story:** As a researcher, I want claims checked against official documentation with complete retrieval history, so that every confirmed detail can be audited.

#### Acceptance Criteria

1. WHEN documentation discovery starts, THE Documentation_Service SHALL search Official_Sources before non-official sources for product pages, schematics, pinouts, bills of materials, mechanical dimensions, CAD files, and revision notes.
2. WHEN the Documentation_Service evaluates an identity resource, THE Documentation_Service SHALL distinguish manufacturer, family, commercial model, physical variant, SKU, PCB revision, software identifier, and accessory.
3. WHEN an Official_Source directly covers a Technical_Attribute for the applicable board identity or revision, THE Documentation_Service SHALL assign Evidence_State `officially_verified` and record the exact applicability scope.
4. WHEN a non-official source supports a Technical_Attribute, THE Documentation_Service SHALL assign Evidence_State `nonofficially_supported` and preserve the source as non-official.
5. WHEN the Documentation_Service accesses a source, THE Documentation_Service SHALL create a Source_Record and a Resource_Attempt containing locator, publisher, official status, access time, duration, result, and applicability scope.
6. WHEN a Resource_Attempt returns bytes, THE System SHALL store the Artifact checksum, byte size, media type, and Provenance_Record.
7. IF retrieval returns an HTTP error, timeout, access denial, invalid content, or interrupted transfer, THEN THE Documentation_Service SHALL record `retrieval_failed` with the exact failure category, retain the immutable Resource_Attempt, and permit a later valid retry under current safety controls.
8. IF no official CAD resource is found after the configured official-source search completes, THEN THE Documentation_Service SHALL assign CAD_Status `no_official_resource_found` and record the searched sources and search time.

### Requirement 3: Per-attribute evidence and contradictions

**User Story:** As a learner, I want verified, inferred, contradictory, and unknown details clearly separated, so that the catalog does not present unsupported precision.

#### Acceptance Criteria

1. THE System SHALL represent each Technical_Attribute with value or `null`, unit when applicable, Evidence_State, quality classification, applicability scope, and linked Evidence_Records.
2. WHEN no source supports a Technical_Attribute value, THE System SHALL store the value as `null` with Evidence_State `unknown`.
3. WHEN a value is derived from supported attributes rather than stated by a source, THE System SHALL assign Evidence_State `inferred` and store the derivation rule and input Evidence_Records.
4. WHEN two applicable claims are incompatible, THE System SHALL create a Contradiction_Record without replacing either claim.
5. WHILE a Contradiction_Record is unresolved, THE System SHALL expose the affected Technical_Attribute as `contradicted` and exclude the Technical_Attribute from verified geometry and educational claims.
6. WHEN new evidence resolves a Contradiction_Record, THE System SHALL preserve the prior claims, resolution rationale, resolving Evidence_Record, resolver, and resolution time.
7. THE System SHALL evaluate completeness per Technical_Attribute and per Artifact rather than assigning one completeness label to the entire board.
8. THE System SHALL version normalized schemas and preserve compatibility through schema migration or read support for prior Analysis_Versions.

### Requirement 4: Structured persistence and artifacts

**User Story:** As an operator, I want structured records separated from replaceable file storage, so that catalog data remains traceable and storage technology can change independently.

#### Acceptance Criteria

1. THE System SHALL store structured Catalog_Entries, Source_Records, Evidence_Records, Contradiction_Records, Resource_Attempts, Provenance_Records, and Analysis_Versions in the Catalog_Database.
2. THE System SHALL store Artifact bytes through the Artifact_Store and store Artifact identifiers, checksums, sizes, media types, and store locations in the Catalog_Database.
3. WHEN the Artifact_Store implementation changes, THE System SHALL preserve Artifact identifiers, checksums, Provenance_Records, and Catalog_Entry contracts.
4. WHEN an Artifact with an existing checksum is stored, THE Artifact_Store SHALL reuse the existing bytes and create the new provenance linkage.
5. IF an Artifact checksum does not match the recorded checksum, THEN THE System SHALL quarantine the Artifact from catalog use and record an integrity failure.
6. WHEN structured metadata and Artifact storage produce different outcomes, THE System SHALL record the partial failure and prevent incomplete artifacts from becoming active catalog resources.

### Requirement 5: CAD priority, conversion, and evidence-backed geometry

**User Story:** As a learner, I want the 3D representation to reflect available evidence, so that visual detail does not imply unsupported measurements.

#### Acceptance Criteria

1. WHEN an applicable official CAD Artifact is usable, THE System SHALL use the official CAD Artifact as the primary geometry source and assign CAD_Status `usable`.
2. IF official CAD retrieval or conversion fails, THEN THE System SHALL retain CAD_Status `retrieval_failed` or `conversion_failed` and SHALL continue evaluating documented dimensions and explicitly labeled alternative sources.
3. WHEN the System requests CAD conversion, THE CAD_Converter SHALL run in the backend through a replaceable contract and return a GLB Artifact or a structured failure.
4. WHEN the CAD_Converter produces a GLB Artifact, THE System SHALL record input checksums, output checksum, converter identifier and version, parameters, duration, warnings, result, and Provenance_Record.
5. WHEN geometry is built without usable official CAD, THE System SHALL include only parts, dimensions, positions, and relationships linked to applicable Evidence_Records.
6. WHEN a component height is unknown, THE System SHALL represent the component as flat, omit the component volume, or mark the component volume unavailable.
7. WHEN evidence supports only part of a Board_Face, THE System SHALL produce partial geometry and identify unsupported regions as unknown.
8. THE Geometry_Record SHALL represent front and rear Board_Faces independently and SHALL represent accessories as separate entities.
9. IF a geometry input is contradicted or fails integrity validation, THEN THE System SHALL exclude the affected geometry from the active GLB Artifact and record the reason.

### Requirement 6: Interactive viewer and educational cards

**User Story:** As a learner, I want to select verified components in an interactive board view, so that I can connect physical location with documented function.

#### Acceptance Criteria

1. WHEN a Catalog_Entry has an active GLB Artifact, THE ThreeJS_Viewer SHALL render the available Board_Faces in the responsive web interface.
2. WHEN a person selects a mapped component, THE ThreeJS_Viewer SHALL highlight the component, expose the component label, and open the associated Educational_Card.
3. THE Educational_Card SHALL separate officially verified claims, non-official support, inferences, contradictions, and unknowns.
4. WHEN an Educational_Card presents a technical claim, THE Educational_Card SHALL provide a link to each supporting Source_Record and identify the applicable board scope.
5. WHEN component coverage is partial, THE System SHALL present the supported components and state the omitted or unknown coverage without generating replacement facts.
6. THE ThreeJS_Viewer SHALL provide keyboard-operable selection and labels available to assistive technology.
7. WHERE Spanish or English is selected, THE System SHALL localize educational prose and SHALL preserve official names, identifiers, units, and codes.
8. WHEN a person switches Board_Faces, THE ThreeJS_Viewer SHALL preserve the selected catalog context and display only geometry supported for the selected face.

### Requirement 7: Catalog reuse, matching, and reanalysis

**User Story:** As a catalog maintainer, I want verified work reused only for the correct board scope, so that caching saves work without creating false matches.

#### Acceptance Criteria

1. WHEN the System evaluates catalog reuse, THE System SHALL create a Catalog_Match only from compatible verified identity attributes, source applicability, schema version, and Artifact integrity.
2. IF a candidate matches a Catalog_Entry only by partial name, family, image similarity, unknown revision, or unknown variant outside the Catalog_Entry applicability scope, THEN THE System SHALL reject automatic reuse and record the mismatch reason.
3. WHEN a Catalog_Match is accepted, THE System SHALL reuse valid Source_Records and Artifacts without repeating completed retrieval or conversion attempts.
4. IF a reused source or Artifact has changed checksum, expired applicability, unresolved contradiction, or failed integrity, THEN THE System SHALL invalidate the affected reuse decision and schedule reanalysis.
5. WHEN new evidence, a new source revision, a schema migration, a rule version, or an adapter version changes a Catalog_Entry result, THE System SHALL create a new Analysis_Version linked to the prior Analysis_Version.
6. THE System SHALL preserve prior Analysis_Versions, discarded candidates, processing failures, and the reason for each superseding version.
7. WHEN a person requests reanalysis, THE System SHALL evaluate current sources, rules, adapters, and artifacts without overwriting earlier Analysis_Versions.
8. THE System SHALL isolate a new board analysis from prior Catalog_Entries until a Catalog_Match is accepted.

### Requirement 8: Acceptance boards and generic contracts

**User Story:** As a product owner, I want one evidence-complete reference cycle before broader coverage, so that the first gate proves the end-to-end contracts without board-specific production logic.

#### Acceptance Criteria

1. WHEN the Raspberry Pi 5 Real_E2E_Run starts with a compatible versioned IdentificationResult, THE System SHALL process the Identification_Output through documentation, normalization, artifact storage, geometry, viewer, educational cards, and catalog versioning.
2. THE First_Acceptance_Gate SHALL evaluate exclusively the Raspberry Pi 5 Real_E2E_Run.
3. THE First_Acceptance_Gate SHALL require an evidence-supported front Board_Face and an evidence-supported rear Board_Face for Raspberry Pi 5.
4. THE First_Acceptance_Gate SHALL require every entry in the approved Raspberry Pi 5 Key_Component_Manifest to have an applicable official Evidence_Record, selectable geometry mapping, and Educational_Card.
5. IF any required Board_Face or Key_Component_Manifest entry lacks applicable evidence, THEN THE First_Acceptance_Gate SHALL fail and report the missing source, attribute, geometry mapping, or card.
6. WHEN a deterministic fixture cycle or simulation completes, THE System SHALL classify the result outside the First_Acceptance_Gate.
7. IF a First_Acceptance_Gate input contains a Deterministic_Fixture, simulated resource, or skipped required real operation, THEN THE First_Acceptance_Gate SHALL reject the input as unvalidated.
8. WHEN Arduino Nano ESP32 fixtures run, THE System SHALL process the fixtures through the same schemas, ports, evidence states, and matching rules used for Raspberry Pi 5.
9. THE First_Acceptance_Gate SHALL exclude Arduino Nano ESP32 completion from its pass conditions.
10. THE System SHALL keep Raspberry Pi 5 and Arduino Nano ESP32 names and component lists in versioned fixtures or catalog data rather than production control-flow conditions.

### Requirement 9: Safe public operations and global paid-AI consumption

**User Story:** As the project owner, I want public and local operations to proceed under fixed safety controls and paid AI to share one enforced limit, so that routine evidence acquisition is not blocked and external cost remains bounded.

#### Acceptance Criteria

1. WHEN Public_HTTPS_Retrieval is requested, THE Documentation_Service SHALL admit the operation without requiring per-operation user approval, review manifest, monetary approval, or attempt reservation.
2. WHEN Local_STEP_GLB_Conversion is requested, THE CAD_Converter SHALL admit the operation without requiring budget authorization, monetary approval, or attempt reservation.
3. WHEN Public_HTTPS_Retrieval runs, THE Documentation_Service SHALL enforce Network_Safety_Controls for HTTPS, SSRF, DNS resolution, destination IP classification, redirects, response size, duration, and concurrency.
4. IF a retrieved or converted Artifact fails checksum, integrity, or configured content validation, THEN THE System SHALL quarantine the Artifact and append an Operational_Record for the failure.
5. WHEN a paid Gemini or other paid external AI operation is requested, THE System SHALL admit the operation without requiring per-call user approval or a per-call manifest.
6. WHEN a paid Gemini or other paid external AI operation is requested, THE System SHALL evaluate projected aggregate consumption against the server-side Global_Consumption_Limit and Cost_Ledger before contacting the provider.
7. IF projected aggregate consumption exceeds the Global_Consumption_Limit, THEN THE System SHALL reject the paid external AI operation before contacting the provider and record `global_limit_rejected`.
8. WHEN a paid external AI operation finishes, THE System SHALL append a Cost_Ledger_Record containing provider-reported usage and calculated cost when available, explicit unknown values when unavailable, and the remaining Global_Consumption_Limit.
9. WHEN concurrent paid external AI operations update the Cost_Ledger, THE System SHALL serialize limit checks and ledger updates so that aggregate consumption remains within the Global_Consumption_Limit.
10. THE System SHALL calculate paid external AI cost from configured provider rates and reported usage rather than operation duration.
11. THE System SHALL keep credentials in backend secret configuration and redact credentials from Source_Records, Operational_Records, Cost_Ledger_Records, reports, and frontend responses.
12. WHEN the System writes catalog or ledger data, THE System SHALL enforce SQL_Integrity_Controls.
13. WHEN Public_HTTPS_Retrieval or Local_STEP_GLB_Conversion completes, THE System SHALL preserve source provenance and append an Operational_Record with the operation result.
14. WHEN a prior Resource_Attempt or conversion attempt failed, THE System SHALL preserve the failure as immutable evidence and admit a new valid retry under current safety controls.
15. WHEN a successful operation exists for the same Idempotency_Key and valid inputs, THE System SHALL reuse the successful result without duplicating retrieval, conversion, or paid external AI work.

### Requirement 10: Deterministic and real validation

**User Story:** As a developer, I want deterministic validation separated from real tests, so that routine checks remain reproducible and every reported result identifies the resources actually used.

#### Acceptance Criteria

1. THE deterministic validation suite SHALL use Deterministic_Fixtures and local fake adapters for documentation retrieval, Artifact storage, CAD conversion, global consumption handling, and viewer data.
2. THE deterministic validation suite SHALL cover official-source priority, retrieval failure without false absence, checksum mismatch, unknown attributes, contradictions, partial geometry, conversion failure, false Catalog_Match rejection, valid reuse, reanalysis versioning, and Global_Consumption_Limit rejection.
3. WHEN deterministic validation runs, THE System SHALL perform zero network requests and consume zero paid-service credits.
4. WHEN a Raspberry Pi 5 Real_E2E_Run is requested, THE System SHALL admit the run without requiring a Preflight_Manifest, manifest review, per-run budget authorization, attempt reservation, or per-run user approval.
5. WHEN a Raspberry Pi 5 Real_E2E_Run uses Public_HTTPS_Retrieval, Local_STEP_GLB_Conversion, or paid external AI, THE System SHALL apply the runtime controls defined in Requirement 9 for each applicable operation.
6. WHERE optional preflight capture is enabled, THE System SHALL produce a Preflight_Manifest as a reproducibility or debugging artifact without using the Preflight_Manifest as a runtime admission gate.
7. WHILE an optional Preflight_Manifest is missing, incomplete, unreviewed, mismatched, expired, or records a blocking observation, THE System SHALL evaluate Real_E2E_Run admission from current runtime safety controls and the Global_Consumption_Limit.
8. WHEN a Real_E2E_Run completes, THE System SHALL record which steps used real resources, simulated resources, Deterministic_Fixtures, or skipped operations and the result of each step.
9. THE System SHALL report deterministic, simulated, fixture-based, skipped, and real validation results as distinct categories.
10. IF a result uses a simulated resource or Deterministic_Fixture, THEN THE System SHALL classify the result as simulated or fixture-based rather than real.
11. IF a required real integration step is simulated or skipped, THEN THE System SHALL report the real integration step as unvalidated.

### Requirement 11: Operational records, hooks, and validation deduplication

**User Story:** As an operator, I want one auditable validation path with reusable results, so that hooks and manual checks do not duplicate work or hide failures.

#### Acceptance Criteria

1. WHEN a documentation, retrieval, conversion, geometry, catalog, paid external AI, global consumption, hook, or validation operation runs, THE System SHALL append an Operational_Record with input fingerprint, start time, duration, result, warnings, failure details, and related Analysis_Version.
2. WHEN a hook runs, THE System SHALL append a Hook_Record with trigger, action, result, and duration.
3. THE hooks SHALL perform deterministic local checks and SHALL leave source code and external services unchanged.
4. WHEN validation is requested, THE validation workflow SHALL compute a Validation_Fingerprint before executing checks.
5. WHEN a successful Validation_Record exists for the same Validation_Fingerprint and required check set, THE validation workflow SHALL reuse the existing result and record a cache hit instead of executing duplicate checks.
6. WHEN a prior Validation_Record for the same Validation_Fingerprint and required check set records failure, THE validation workflow SHALL permit a new valid retry and link the new Validation_Record to the immutable prior Validation_Record.
7. WHEN concurrent validation requests have the same Validation_Fingerprint and required check set, THE validation workflow SHALL execute one validation and attach all requests to the resulting Validation_Record.
8. WHEN validation completes, THE validation workflow SHALL append one Validation_Record containing checks executed, pass and failure counts, duration, trigger, cache status, and final result.
9. WHEN a hook and a manual checkpoint request the same validation inputs, THE validation workflow SHALL route both requests through the same fingerprint cache and concurrency control.

## References

- Steering `.kiro/steering/architecture.md`, especially Modules C–G and sections 2, 4, 5, 7, 7.1, and 7.3.
- Existing Spec `.kiro/specs/visual-identification/requirements.md` for the Identification_Output boundary.
- Existing Bugfix Spec `.kiro/specs/visual-identification-reliability/bugfix.md` for applicable real-call safety, ledger, and deterministic-test constraints, subject to the owner-policy supersession recorded in this document.
