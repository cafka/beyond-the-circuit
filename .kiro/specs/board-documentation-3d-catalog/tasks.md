# Implementation Plan: Board Documentation, 3D, and Catalog

## Overview

This plan implements the approved single vertical Modules C–G Spec in TypeScript through the existing `shared`, `server`, and `web` workspaces. The execution precondition records that the current request supersedes the earlier Modules A–B priority and verifies that a compatible versioned Raspberry Pi 5 `IdentificationResult` exists before any documentation work. It reaches one real Raspberry Pi 5 cycle before any board expansion. Production orchestration remains board-neutral; board names, source locators, and component manifests live in versioned data or fixtures. By the user's delivery-priority change, unfinished exhaustive property-only tasks are optional and deferred so they do not block the first functional Raspberry Pi 5 cycle; they remain required after that cycle.

> **Precedence note — owner decision of 2 December 2026:** architecture section 7.3 and the replacement note in requirements.md supersede all earlier task instructions that require manifests, reviews, `Budget_Authorization`, `Attempt_Reservation`, or individual approval for public HTTPS retrieval or free local conversion. Optional preflight records are non-blocking reproducibility aids.

Unstarred tasks are required for the Raspberry Pi 5 `First_Acceptance_Gate`. Tasks marked with `*` are optional and begin only after that real gate. Routine implementation and validation use local deterministic fixtures, fake adapters, temporary SQLite databases, and a deny-all network guard. Public HTTPS retrieval and free local conversion require no per-operation authorization or reservation; paid AI uses the configurable global consumption limit and cost ledger. Updating this plan neither authorizes nor invokes a service.

Existing validation entry points and hooks must be reused: `scripts/punto-control.ps1`, `scripts/validar.ps1`, `scripts/verificar-specs.ps1`, and `.kiro/hooks/task-checks.json`. The implementation must not add a second hook that repeats the same typecheck, test, E2E, or Spec checks.

## Tasks

- [x] 1. Execution precondition and baseline checkpoint - Confirm the approved C–G starting state
  - Implement and run a deterministic local precondition check that emits a reviewable record confirming the current request supersedes the earlier Modules A–B priority, this single vertical Modules C–G Spec is approved for execution, and the exact Raspberry Pi 5 input is a present, checksummed, versioned `IdentificationResult` compatible with the supported downstream schema.
  - Fail closed before documentation discovery or feature edits when any confirmation is absent or incompatible; record the exact blocker without network access or service invocation.
  - Run the existing deterministic checkpoint before feature edits, retain its code/configuration fingerprint, test counts, and report as the comparison baseline, and do not overwrite the last successful record when a later check fails.
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: Introduction, 1.2, 1.3, 10.3, 11.4, 11.8, 11.9_

- [x] 2. Prepare the catalog module boundaries and deterministic test support
  - [x] 2.1 Add the required runtime and development dependencies and create package-local catalog directories
    - Add Three.js and its TypeScript support to `packages/web`; use the Node.js SQLite API behind the designed server connection port; add no CAD executable or network SDK at this step.
    - Create only the package layout from the design and module-local exports needed by later tasks.
    - _Requirements: 1.6, 4.3, 5.3_
  - [x] 2.2 Add shared deterministic test utilities
    - Add fake clock/ID generation, temporary path helpers, fixture checksum helpers, and a deny-all network guard without changing current tests.
    - Keep real suites outside routine `npm test` commands.
    - _Requirements: 10.1, 10.3_

- [x] 3. Define versioned contracts and strict schemas
  - [x] 3.1 Implement evidence, identity, source, artifact, and analysis schemas in `packages/shared/src/catalog`
    - Define strict Zod schemas, stable enums, explicit `null` unknowns, applicability scopes, schema versions, and the versioned technical-attribute path/unit registries.
    - Preserve model assertions, discarded candidates, accessories, contradictions, and the unchanged identification snapshot contract.
    - _Requirements: 1.1, 1.3, 1.4, 2.2-2.6, 3.1-3.4, 3.8, 4.1-4.3_
  - [x] 3.2 Implement geometry, component mapping, educational card, and viewer projection schemas
    - Model front/rear faces independently, accessories separately, partial/flat/unavailable representations, coverage, GLB references, mappings, localized cards, and evidence links.
    - _Requirements: 5.5-5.9, 6.1-6.8, 8.2-8.4_
  - [x] 3.3 Implement operation, preflight, authorization, ledger, validation, job, and HTTP schemas
    - Define stable operation/failure categories, idempotency payloads, complete versioned `Preflight_Manifest` and immutable review records, budget scopes, per-attempt reservations including explicit zero estimates, validation categories, `First_Acceptance_Gate` reports, and redacted API projections.
    - _Requirements: 2.7-2.8, 7.1-7.8, 9.1-9.8, 10.4-10.10, 11.1-11.9_
  - [x] 3.4 Write the property test for contract serialization
    - **Property 1: Contract serialization round trip**
    - Generate every public/persisted contract family and verify schema-versioned JSON round trips, explicit unknowns, and applicability.
    - **Validates: Requirements 3.1, 3.8, 4.3**

- [x] 4. Build SQLite migrations and aggregate repositories
  - [x] 4.1 Implement the SQLite connection port and migrations `001_catalog_core` and `002_artifacts_and_evidence`
    - Enable foreign keys, WAL, busy timeout, explicit transactions, migration checksums, and an exclusive migration lock.
    - Create temporary-database support for deterministic tests; production startup must reject altered applied migrations.
    - _Requirements: 1.1-1.4, 2.5-2.7, 3.1-3.8, 4.1-4.2_
  - [x] 4.2 Implement migrations `003_geometry_and_education` and `004_operations_and_validation`
    - Add geometry, mappings, cards, jobs, transitions, idempotency, versioned preflight manifests and immutable reviews, budget authorizations, attempt reservations, credits, operational records, and validation coordination tables from the design.
    - Enforce immutable published versions, reviewed manifest checksums, and append-only audit records through repository APIs.
    - _Requirements: 5.1-5.9, 6.1-6.8, 7.5-7.8, 9.1-9.8, 10.4-10.7, 11.1-11.9_
  - [x] 4.3 Implement analysis, evidence, source, provenance, and artifact metadata repositories
    - Return validated domain aggregates rather than SQL rows and accept explicit transaction contexts.
    - Preserve the original identification payload and all prior claims/failures.
    - _Requirements: 1.1-1.4, 2.3-2.7, 3.1-3.8, 4.1-4.6_
  - [x] 4.4 Implement geometry, education, catalog, and immutable-version repositories
    - Persist mappings, cards, active projections, catalog pointers, predecessors, and supersede reasons without mutating published analyses.
    - _Requirements: 5.4-5.9, 6.1-6.8, 7.3-7.8_
  - [x] 4.5 Implement job, idempotency, operation, preflight, budget, credit, and validation repositories
    - Add lease acquisition/recovery, append-only transitions, immutable versioned manifest/review persistence, atomic attempt-reservation primitives including zero estimates, and validation single-flight primitives.
    - _Requirements: 7.5-7.8, 9.1-9.7, 10.4-10.7, 11.1-11.9_
  - [x] 4.6 Write deterministic SQLite repository integration tests
    - Exercise ordered migrations, changed-checksum rejection, foreign keys, rollback, immutable version reads, append-only audit behavior, leases, and concurrent reservation primitives with temporary databases.
    - _Requirements: 3.6, 3.8, 4.1, 4.6, 7.5-7.8, 9.7, 11.7-11.8_

- [x] 5. Implement the content-addressed artifact store
  - [x] 5.1 Implement `ArtifactStore`, `LocalArtifactStore`, and an in-memory contract-test store
    - Stream into private temporary files, enforce byte limits, hash with SHA-256, atomically rename by checksum, reuse equal bytes, and expose opaque store keys only.
    - Keep the configured root outside the web root and SQLite.
    - _Requirements: 2.6, 4.2-4.4_
  - [x] 5.2 Coordinate pending activation, integrity verification, quarantine, and partial failures with metadata
    - Prevent failed or mismatched bytes from becoming active; invalidate dependent projections; add a bounded unlinked-pending sweeper.
    - _Requirements: 4.4-4.6, 5.9, 7.4_
  - [x] 5.3 Write the property test for content addressing and safe activation
    - **Property 9: Artifact storage is content-addressed and activation-safe**
    - Generate equal/unequal streams, expected checksum mismatches, and split storage/metadata outcomes against the store contract.
    - **Validates: Requirements 2.6, 4.4, 4.5, 4.6**

- [x] 6. Implement operational recording, redaction, and authorization
  - [x] 6.1 Implement the shared operational recorder and secret sanitizer
    - Append bounded SQLite records for documentation, retrieval, conversion, geometry, catalog, hooks, validation, and publication; send only sanitized summaries to the existing JSONL `Registro`.
    - Include correlation IDs, fingerprints, checksums, warnings, and failure categories, but never bytes, local paths, authorization headers, query secrets, or configured secret values.
    - _Requirements: 9.8, 11.1-11.3_
  - [x] 6.2 Implement `BudgetGuard` and the atomic SQLite credit ledger
    - Before every real network operation, including discovery, inspection, DNS-dependent access, free queries, and zero-cost downloads, and before every paid or credit-consuming external operation, validate the applicable `Budget_Authorization` and atomically reserve one attempt plus its conservative amount, including explicit zero, under `BEGIN IMMEDIATE`.
    - Match operation kind, exact resource/locator, adapter or converter identity/version, formats, validity, limits, and remaining attempts before any connection or external processing; append settlement records and retain unknown usage according to configuration.
    - _Requirements: 9.1-9.7, 10.6-10.7_
  - [ ]* 6.3 Write the property test for authorization and ledger conservation
    - **Property 20: Every real operation is authorized, reserved, and ledger-conserving**
    - Generate concurrent real-network, free/zero-cost, paid/credit-consuming, and settlement sequences; verify no adapter, retriever, provider, or external converter invocation precedes a valid authorization-bound reservation and no sequence exceeds authorized totals.
    - **Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5, 9.7**
  - [x] 6.4 Write the property test for usage-based cost
    - **Property 21: Cost depends on rates and usage, not duration**
    - Vary duration independently from provider usage and versioned rates.
    - **Validates: Requirements 9.6**
  - [ ] 6.5 Write the property test for secret boundaries
    - **Property 22: Secrets never cross persistence or API boundaries**
    - Generate credentials in supported redactable fields and verify persisted records, diagnostics, reports, and frontend contracts contain none of them.
    - **Validates: Requirements 9.8**

- [ ] 7. Implement ingestion, identity verification, and evidence normalization
  - [x] 7.1 Implement `AnalysisIngestor` and versioned job transitions
    - Validate supported `IdentificationResult` versions, store an unchanged snapshot, create isolated entities/jobs, and fail without a job for unsupported versions.
    - Preserve candidates, provenance, unknowns, contradictions, discarded candidates, state, query records, and accessories.
    - _Requirements: 1.1-1.4, 7.8_
  - [x] 7.2 Implement `IdentityVerifier` with distinct identity dimensions
    - Normalize only for comparison, preserve source spelling, keep manufacturer/family/model/variant/SKU/revision/software ID separate, and prohibit accessories from satisfying board identity.
    - _Requirements: 1.4-1.5, 2.2-2.4_
  - [x] 7.3 Implement `EvidenceNormalizer`, `EvidenceResolver`, inference rules, and contradiction resolution
    - Keep all claims, resolve by applicability and evidence class, create explicit unknown/contradicted active views, exclude contradictions from verified geometry/cards, and append resolution history.
    - _Requirements: 2.3-2.4, 3.1-3.8_
  - [ ]* 7.4 Write the property test for uncertainty-preserving ingestion
    - **Property 2: Downstream ingestion preserves uncertainty and separation**
    - **Validates: Requirements 1.1, 1.4, 1.5**
  - [ ]* 7.5 Write the property test for missing or unsupported identification input
    - **Property 3: Missing or unsupported identification input is non-mutating**
    - **Validates: Requirements 1.2, 1.3**
  - [ ]* 7.6 Write the property test for identity dimensions
    - **Property 5: Identity dimensions remain distinct**
    - **Validates: Requirements 2.2, 1.5**
  - [ ]* 7.7 Write the property test for conservative evidence resolution
    - **Property 6: Per-attribute evidence resolution is conservative**
    - **Validates: Requirements 2.3, 2.4, 3.2, 3.3, 3.4, 3.5**
  - [ ]* 7.8 Write the property test for append-only contradiction resolution
    - **Property 7: Contradiction resolution is append-only**
    - **Validates: Requirements 3.6, 7.6**
  - [ ]* 7.9 Write the property test for local completeness
    - **Property 8: Completeness is local**
    - **Validates: Requirements 3.7**

- [x] 8. Implement official-source planning, adapters, and safe retrieval
  - [x] 8.1 Implement `DocumentationPlanner`, `SourceAdapter`, and source-inspection contracts
    - Plan official adapters before optional non-official phases for each resource kind; allow parallel official candidates only within a phase; persist candidates and exact applicability.
    - _Requirements: 2.1-2.5, 8.7_
  - [x] 8.2 Implement configurable official-publisher adapters and Raspberry Pi fixture descriptors through the generic path
    - Keep publisher domains, selectors, resource kinds, board scopes, and source locators in versioned adapter data/fixtures, not board-name branches.
    - Return generic `SourceCandidate` and `SourceFindings` contracts and do not treat discovery as verification.
    - _Requirements: 1.6, 2.1-2.5, 8.10_
  - [x] 8.3 Implement the authorization-bound `ResourceRetriever` HTTP adapter
    - Require an applicable `Budget_Authorization` and atomic `Attempt_Reservation` for the exact operation and conservative amount, including explicit zero, before DNS resolution, connection, redirect, or any other real network access.
    - Enforce adapter-produced HTTPS locators, publisher allow-lists, DNS/IP checks before requests and redirects, SSRF blocking, redirect/time/size/decompression/concurrency limits, media sniffing, bounded diagnostics, and safe locator storage.
    - Record every attempt and distinguish HTTP, timeout, denial, invalid, interrupted, size, security, and authorization failures.
    - _Requirements: 2.5-2.8, 9.1-9.3, 9.8, 11.1_
  - [x] 8.4 Implement source finding normalization and provenance links
    - Convert inspected official/non-official findings into scoped claims, preserve source pointers and original values, and link source, attempt, artifact, adapter version, and checksum.
    - _Requirements: 2.3-2.7, 3.1-3.5_
  - [ ]* 8.5 Write the property test for official-first scheduling
    - **Property 4: Official discovery always precedes non-official retrieval**
    - **Validates: Requirements 2.1**
  - [x] 8.6 Write deterministic safe-retrieval adapter tests
    - Use local fakes, not network sockets, to cover redirects, blocked addresses, byte/decompression limits, media mismatch, sanitized locators, exact failure categories, and retained source candidates.
    - _Requirements: 2.5-2.8, 9.1, 9.8, 10.1-10.3_

- [ ] 9. Checkpoint - Validate ingestion, persistence, artifacts, and source planning
  - Route the checkpoint through the existing validation entry point and fingerprint cache; do not run a duplicate hook validation.
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 11.9_

- [x] 10. Implement CAD discovery, conversion, GLB validation, and fallback geometry
  - [x] 10.1 Implement CAD discovery/status reduction and geometry source selection
    - Distinguish candidate, retrieval failure, conversion failure, usable, and completed no-resource search; prefer applicable integrity-valid official CAD while retaining documented fallback inputs.
    - _Requirements: 2.7-2.8, 5.1-5.2, 5.9_
  - [x] 10.2 Implement the backend `CadConverter` port and isolated process adapter
    - Accept stored artifact IDs/checksums and allow-listed formats/parameters only; invoke configured executables without a shell; enforce working-directory and resource limits; record bounded diagnostics and complete provenance.
    - Require an applicable `Budget_Authorization` and atomic `Attempt_Reservation`, including explicit zero when applicable, before any real network-backed or paid/credit-consuming external conversion begins.
    - Tests use a fake converter; this task installs or invokes no real converter.
    - _Requirements: 5.2-5.4, 9.1-9.3, 11.1_
  - [x] 10.3 Implement `GlbValidator`
    - Validate GLB structure, buffers, finite transforms, external-resource absence, extension/resource limits, unique mapping nodes, disjoint roots, and dimensional consistency before activation.
    - _Requirements: 5.1, 5.4, 5.9, 6.1-6.2, 8.3_
  - [x] 10.4 Implement `PartialGeometryBuilder`
    - Build deterministic flat/outline/unavailable parts only from admissible evidence; keep unknown heights volumeless, mark unsupported regions, and separate front, rear, and accessory roots.
    - Emit a manifest for later mapping validation.
    - _Requirements: 5.5-5.8, 6.5_
  - [ ]* 10.5 Write the property test for CAD absence semantics
    - **Property 10: CAD absence is never inferred from failure**
    - **Validates: Requirements 2.7, 2.8, 5.2**
  - [ ]* 10.6 Write the property test for geometry source priority
    - **Property 11: Geometry source selection prefers usable official CAD**
    - **Validates: Requirements 5.1, 5.9**
  - [ ]* 10.7 Write the property test for evidence-backed fallback detail
    - **Property 12: Fallback geometry contains only supported detail**
    - **Validates: Requirements 5.5, 5.6, 5.7, 5.8**
  - [ ]* 10.8 Write the property test for conversion records
    - **Property 13: Conversion records are reproducible**
    - **Validates: Requirements 5.3, 5.4, 11.1**

- [x] 11. Implement component mapping, educational content, and viewer projections
  - [x] 11.1 Implement versioned key-component manifests and validated mesh mappings
    - Validate non-empty manifests, component/entity identity, face, part, evidence, and exactly one GLB node per selectable mapping; reject unmapped selection and accessory substitution.
    - _Requirements: 6.2, 6.5, 8.2-8.4, 8.7_
  - [x] 11.2 Implement `EducationalCardCompiler`
    - Compile Spanish/English cards from active claims; partition official, non-official, inferred, contradicted, and unknown sections; preserve protected technical tokens and all source/applicability links.
    - _Requirements: 6.2-6.7, 8.3-8.4_
  - [x] 11.3 Implement `ViewerProjection`
    - Project only active integrity-valid GLB artifacts, independent face roots, validated mappings, components/cards, explicit coverage, and unavailable geometry states.
    - _Requirements: 5.7-5.9, 6.1-6.8_
  - [ ]* 11.4 Write the property test for mapping uniqueness
    - **Property 14: Component mappings resolve uniquely**
    - **Validates: Requirements 6.2, 8.4**
  - [ ]* 11.5 Write the property test for educational evidence truth
    - **Property 15: Educational projections preserve evidence truth**
    - **Validates: Requirements 6.3, 6.4, 6.5, 6.7**

- [x] 12. Implement catalog matching, publication, and reanalysis
  - [x] 12.1 Implement `CatalogMatcher`
    - Require verified manufacturer/model, equal present discriminators, explicit encompassing scope, readable schema/rules, valid artifacts, and no relevant unresolved contradiction; record every rejection/invalidation reason.
    - _Requirements: 7.1-7.4, 7.8_
  - [x] 12.2 Implement transactional `CatalogPublisher`
    - Publish one immutable analysis version atomically, activate only complete valid artifacts/projections, and leave the prior active version intact on failure.
    - _Requirements: 4.6, 5.9, 7.3, 7.5-7.6_
  - [x] 12.3 Implement `ReanalysisService`
    - Create a successor from current sources, checksums, schemas, rules, adapters, contradictions, and integrity; reuse unchanged bytes by checksum and never overwrite predecessors, failures, or discarded candidates.
    - _Requirements: 7.4-7.8_
  - [ ]* 12.4 Write the property test for sound catalog matching
    - **Property 17: Catalog matching is sound and invalidatable**
    - **Validates: Requirements 7.1, 7.2, 7.3, 7.4**
  - [ ]* 12.5 Write the property test for isolated reanalysis history
    - **Property 18: Reanalysis preserves isolation and history**
    - **Validates: Requirements 7.5, 7.6, 7.7, 7.8**

- [x] 13. Expose strict Fastify catalog endpoints
  - [x] 13.1 Implement analysis creation, status, and reanalysis routes
    - Add `POST /api/catalog/analyses`, `GET /api/catalog/analyses/:id`, and `POST /api/catalog/analyses/:id/reanalysis` with strict contracts, stable errors, correlation IDs, and request-hash-aware idempotency.
    - _Requirements: 1.1-1.2, 7.5-7.8, 11.1_
  - [x] 13.2 Implement catalog entry, viewer, and evidence routes
    - Return active or requested immutable versions, face/locale projections, evidence classes, contradictions, scopes, source links, and allowed provenance without local paths or secrets.
    - _Requirements: 3.1-3.7, 6.1-6.8, 7.6, 9.8_
  - [x] 13.3 Implement the controlled artifact route
    - Stream only active allow-listed media with range support, checksum ETag, `nosniff`, safe disposition/cache headers, and stable pending/quarantine errors.
    - _Requirements: 4.2, 4.5-4.6, 5.9, 9.8_
  - [x] 13.4 Implement validation request/status routes
    - Expose deterministic validation only; prevent browsers from creating authorizations, supplying retrieval URLs/converter commands, or forcing real checks.
    - _Requirements: 9.1-9.3, 10.4-10.7, 11.4-11.9_
  - [x] 13.5 Write deterministic Fastify contract and integration tests
    - Cover strict payload rejection, unsupported input versions, idempotency conflict/replay, immutable version reads, artifact states, redaction, and validation cache/in-progress responses.
    - _Requirements: 1.2, 4.5-4.6, 7.5-7.8, 9.8, 10.1-10.3, 11.5-11.9_

- [x] 14. Build the React and Three.js catalog experience
  - [x] 14.1 Implement the catalog API client and `BoardCatalogView` state shell
    - Manage catalog/version, face, component, locale, progress, warnings, partial coverage, and panel state from strict shared contracts.
    - _Requirements: 6.1-6.8_
  - [x] 14.2 Implement `ThreeJSViewer` resource loading and lifecycle
    - Fetch GLB only from the controlled endpoint, verify checksum before display, resolve only validated mappings, isolate highlights, and dispose renderer/controls/geometries/materials/textures on change or unmount.
    - _Requirements: 4.5, 5.9, 6.1-6.2_
  - [x] 14.3 Implement accessible selection and face interaction
    - Make the DOM component list the primary keyboard control; expose labels/live updates; preserve selected catalog/component context across face changes; display geometry-unavailable state when needed.
    - _Requirements: 6.2, 6.6, 6.8_
  - [x] 14.4 Implement educational cards, evidence panel, source links, localization, and coverage notices
    - Show evidence-state sections and applicability without inventing omitted facts; preserve official names, identifiers, units, and codes.
    - _Requirements: 6.3-6.7_
  - [ ]* 14.5 Write the property test for face switching
    - **Property 16: Face switching preserves catalog context**
    - Test the pure view-state reducer independently of WebGL.
    - **Validates: Requirements 6.8**
  - [x] 14.6 Write deterministic React interaction and accessibility tests
    - Use Testing Library, a renderer seam, and a local validated GLB fixture to cover keyboard selection, labels, live updates, cards, source scope, coverage, face changes, unmapped meshes, checksum failure, and cleanup.
    - _Requirements: 6.1-6.8, 10.1-10.3_
  - [ ]* 14.7 Add a small local visual-regression suite
    - Run only when the deterministic renderer is available; do not make visual snapshots a substitute for evidence, mapping, or accessibility assertions.
    - _Requirements: 6.1-6.2_

- [ ] 15. Implement the Raspberry Pi 5 deterministic readiness checks and simulated pre-gate
  - [x] 15.1 Add the versioned Raspberry Pi 5 fixture set and key-component manifest
    - Store the representative `IdentificationResult`, front/rear fixture artifacts, official-source findings, expected evidence, component IDs, and versioned manifest in `fixtures/catalog/raspberry-pi-5`; keep names and lists out of production control flow.
    - Use only local fixture bytes at this stage and record fixture checksums/source scope.
    - _Requirements: 8.6-8.7, 8.10, 10.1_
  - [ ]* 15.2 Implement the generic coverage readiness evaluator and itemized simulated pre-gate report
    - Report ready only with evidence-backed front/rear faces and, for every manifest component, applicable official evidence, exactly one validated selectable mapping, and one card; report every missing category without invoking or claiming real acceptance.
    - _Requirements: 8.3-8.7, 10.9-10.10_
  - [ ]* 15.3 Write generated tests for exact simulated pre-gate manifest coverage
    - Generate missing and complete fixture coverage combinations and verify the readiness report is exact while always remaining categorized as simulated and outside real acceptance.
    - _Requirements: 8.3-8.7, 10.9-10.10_
  - [ ]* 15.4 Implement the named deterministic scenario matrix
    - Cover official-first planning, retrieval failure without false absence, checksum mismatch, unknown attributes, contradiction, partial geometry, conversion failure, false match rejection, valid reuse, reanalysis versioning, and budget rejection.
    - _Requirements: 10.1-10.3_
  - [ ]* 15.5 Write the property test for truthful validation categories
    - **Property 24: Real-validation reporting is truthful**
    - **Validates: Requirements 10.8, 10.9, 10.10**

- [ ] 16. Consolidate validation, hooks, and operational logs
  - [ ]* 16.1 Implement `ValidationCoordinator` fingerprinting, cache reuse, and single-flight execution
    - Hash code revision, relevant configuration, Spec versions, fixture/migration checksums, and check set; reuse only exact successful results; join exact in-progress work; require authorization for forced repeats.
    - _Requirements: 11.4-11.9_
  - [ ]* 16.2 Record hook requests, validation requests, cache hits, trigger sets, and one final result
    - Append SQLite `HookRecord`/`ValidationRecord` data and sanitized JSONL summaries with exact checks, counts, duration, warnings, failures, and related versions.
    - _Requirements: 11.1-11.2, 11.5-11.9_
  - [ ]* 16.3 Route existing checkpoint and hook entry points through the coordinator
    - Update `scripts/punto-control.ps1`, `scripts/validar.ps1`, and existing hook commands to share one fingerprint/cache path; preserve current deterministic checks and reports; add no duplicate hook or second validation pipeline.
    - _Requirements: 10.3, 11.3-11.9_
  - [ ]* 16.4 Write the property test for exact validation deduplication
    - **Property 25: Validation fingerprints deduplicate exact work**
    - **Validates: Requirements 11.4, 11.5, 11.6, 11.7, 11.9**
  - [ ]* 16.5 Write the property test for validation aggregation
    - **Property 26: Validation result aggregation is exact**
    - **Validates: Requirements 11.8**
  - [ ]* 16.6 Write deterministic validation-coordinator and hook integration tests
    - Cover cache hit, changed fixture/config/code fingerprint, concurrent joins, failed-result non-reuse, forced authorization, hook/manual convergence, read-only hooks, and zero network/credits.
    - _Requirements: 10.3, 11.2-11.9_

- [ ] 17. Wire the required vertical slice together
  - [x] 17.1 Implement the application orchestration from ingestion through publication
    - Connect matching, official-first discovery, retrieval, normalization, identity verification, CAD/fallback, GLB validation, cards, publication, job transitions, authorization, and operational records through ports and generic state rules.
    - Ensure retryable/blocked/partial/failed states retain exact causes and never convert failure into absence or verification; every real network or paid/credit-consuming operation must pass authorization and reserve its exact attempt, including explicit zero, before external work.
    - _Requirements: 1.1-1.6, 2.1-2.8, 3.1-3.8, 4.1-4.6, 5.1-5.9, 7.1-7.8, 9.1-9.8, 11.1_
  - [x] 17.2 Wire migrations, repositories, artifact storage, adapters, services, and catalog routes into Fastify startup
    - Run verified migrations before catalog traffic; load credentials only in backend adapter configuration; keep real adapters disabled without authorization.
    - _Requirements: 4.1-4.6, 5.3, 9.1, 9.8_
  - [x] 17.3 Wire the React catalog route to the Fastify contracts and artifact endpoint
    - Connect progress, viewer, cards, evidence, locale, face state, and error/partial states without client-side evidence inference.
    - _Requirements: 6.1-6.8_
  - [x] 17.4 Add package commands for deterministic catalog validation and opt-in real E2E
    - Keep deterministic catalog checks in routine validation; place the real suite in a separate fail-closed command excluded from `npm test`, current hooks, and automatic checkpoints.
    - _Requirements: 9.1, 10.1-10.10, 11.3_
  - [ ]* 17.5 Implement and run the deterministic simulated Raspberry Pi 5 E2E through the completed vertical slice
    - After tasks 17.1-17.3 are complete, create and execute one test through React, Fastify, SQLite, the artifact store, fake sources, and a fake converter.
    - Verify the local fixture cycle reaches publication, both viewer faces, every manifest mapping/card, immutable catalog versioning, and operational recording; emit one itemized simulated pre-gate readiness result with zero network attempts and zero credits, distinct from the separately authorized real E2E.
    - _Requirements: 8.6-8.7, 10.1-10.3, 10.9-10.10, 11.1_

- [ ] 18. Checkpoint - Pass the deterministic Raspberry Pi 5 readiness check
  - Use the consolidated validation coordinator once, preserve the pre-feature baseline and new fingerprinted result, and confirm deterministic/simulated/real/skipped categories remain separate and no deterministic or simulated result claims real acceptance.
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 10.9_

- [ ] 19. Implement the offline preflight and separately authorized real Raspberry Pi 5 E2E
  - [x] 19.1 Implement `RealE2EPreflightCoordinator`, the fail-closed real E2E command, and manifest/authorization parsers
    - Generate and validate the preflight entirely offline from local configuration and checksummed artifacts; require the real command to consume a reviewed immutable manifest plus a subsequent matching or narrower `Budget_Authorization`.
    - Revalidate the compatible versioned Raspberry Pi 5 `IdentificationResult`, manifest checksum, review, authorization scope, validity, limits, blockers, and per-operation reservation before any external access or processing; never invoke visual models again.
    - _Requirements: 1.2-1.3, 8.1-8.7, 9.1-9.8, 10.4-10.10_
  - [ ]* 19.2 Write the property test for exact offline preflight ordering
    - **Property 23: Offline preflight, review, and authorization are ordered and exact**
    - Generate omissions, wildcards, mismatches, expiry, post-review changes, broadened authorization, and blockers; verify rejection occurs before any connection or external processing.
    - **Validates: Requirements 10.4, 10.5, 10.6, 10.7**
  - [ ]* 19.3 Write the property test for real gate admission and complete coverage
    - **Property 19: Acceptance gate admits only the authorized real Raspberry Pi 5 run with complete coverage**
    - Verify `First_Acceptance_Gate` rejects deterministic, fixture, simulated, skipped, unauthorized, or partly real inputs and itemizes every missing face, source, attribute, mapping, card, or required real step.
    - **Validates: Requirements 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.9**
  - [x] 19.4 Write deterministic tests for the real runner, preflight, reservation, and real-run admission failures
    - With fakes, prove incomplete or unreviewed preflight and missing/mismatched authorization reject before adapters, and every admitted real network operation, including free/zero-cost access, creates its exact atomic reservation before DNS or connection.
    - Verify itemized real-acceptance failures and confirm secrets and credentials never enter manifests, records, or reports.
    - _Requirements: 8.2-8.7, 9.1-9.3, 9.8, 10.4-10.10_
  - [x] 19.5 Generate and review the required offline Raspberry Pi 5 preflight manifest before requesting real authorization
    - Produce a reviewable, immutable, checksummed manifest naming the exact photographs and compatible versioned `IdentificationResult`; exact sources, resources, and resource locators; source adapters and versions; converter identifier/version and allowed input/output formats; workspace, process, network-egress, and credential isolation; operation/resource limits; conservative per-operation and total costs or credits including explicit zero; required attempts; validity period; and blocking conditions.
    - Validate completeness offline with zero network/service/converter invocation, record the owner review against the exact manifest checksum, and stop without requesting or accepting `Budget_Authorization` if the review is absent/rejected, the manifest changes, expires, or has a blocker.
    - _Requirements: 10.4, 10.5, 10.7_
  - [-] 19.6 Execute the automated real Raspberry Pi 5 E2E and verify functional stages
    - Run public documentation/CAD retrieval and free local STEP-to-GLB conversion automatically under HTTPS, SSRF, integrity, provenance, process, and resource limits, without manifests, per-operation approvals, `Budget_Authorization`, or `Attempt_Reservation`.
    - Reuse checksum-valid sources and artifacts, preserve failures, and permit bounded valid retries; historical failures do not permanently block the cycle.
    - Verify conversion, GLB validation, browser visualization, rotation/zoom, component selection, educational cards, and catalog retrieval incrementally. Each stage may pass independently and remains explicitly separate from `First_Acceptance_Gate`.
    - Publish a real partial catalog when verified geometry is usable, listing missing evidence, mappings, or cards without inventing data.
    - Submit a result to `First_Acceptance_Gate` only after every definitive real evidence, face, mapping, card, integrity, provenance, and coverage criterion is satisfied; incremental success never implies gate approval.
    - Persist source attempts, checksums, provenance, operational records, immutable analysis versions, and the definitive gate result when one is actually evaluated.
    - _Requirements: 8.1-8.7, 9.1-9.8, 10.4-10.10, 11.1_

- [ ] 20. First acceptance checkpoint - Preserve the real Raspberry Pi 5 `First_Acceptance_Gate` result
  - Route deterministic checks through the existing consolidated validation path without repeating the real run. Preserve the real gate report, reviewed preflight, authorization, and reservations separately from cached deterministic validation.
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 8.2_

- [ ] 21. Add Arduino Nano ESP32 only after the real Raspberry Pi 5 `First_Acceptance_Gate`
  - [ ]* 21.1 Add versioned Arduino Nano ESP32 fixtures and manifest data
    - Reuse the same generic schemas, ports, repositories, evidence states, geometry rules, viewer projections, and readiness evaluator; add no board-name branch or adapter-only production contract.
    - _Requirements: 1.6, 8.8-8.10_
  - [ ]* 21.2 Add deterministic cross-board regression tests
    - Verify both fixture families use the same generic path, remain isolated before accepted matches, and cannot reuse artifacts/evidence across incompatible scope; Arduino completion must not alter the Raspberry Pi 5 `First_Acceptance_Gate` result.
    - _Requirements: 1.6, 7.1-7.8, 8.8-8.10, 10.1-10.3_

- [ ] 22. Final checkpoint - Confirm the accepted slice remains reproducible
  - Run one fingerprinted deterministic checkpoint after any selected optional work; preserve baseline, real first-acceptance, and final records as distinct results and do not rerun the real E2E without another reviewed preflight and explicit matching authorization.
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 10.6_

## Notes

- Incremental functional checks for conversion, visualization, selection, and cards are recorded independently and do not approve `First_Acceptance_Gate`.

- Immediate reprioritization status: task 6.3 remains pending validation, and task 9 retains its failed/pending checkpoint status; both are optional/deferred and do not gate task 10.1 or the functional CAD/GLB/viewer critical path.
- Unstarred tasks are required. Tasks marked with `*` are optional and start only after task 20 records a passing real Raspberry Pi 5 `First_Acceptance_Gate`.
- Property tests use `fast-check`, at least 100 iterations, and the design tag `Feature: board-documentation-3d-catalog, Property N: ...`.
- Deterministic tests use local fixtures/fakes, temporary SQLite databases/artifact roots, fake time/IDs, and a deny-all network guard; they report readiness or simulated pre-gate status and never claim gate acceptance.
- The real E2E command is excluded from routine tests and hooks. Optional preflight records may aid reproducibility, but public retrieval and free local conversion are not blocked by manifests, reviews, or individual approval.
- Public HTTPS retrieval and free local conversion run under security and resource limits without per-operation authorization or reservation. Paid AI is governed only by the configurable global consumption limit and cost ledger.
- Source adapter selectors, converter executable, calibrated GLB limits, exact Raspberry Pi 5 manifest, and real rates remain versioned configuration/data decisions. They must not become board-specific orchestration branches.
- Checkpoints reuse the existing validation scripts and hooks. The validation coordinator prevents a hook and manual checkpoint from repeating identical work.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2.1"] },
    { "id": 2, "tasks": ["2.2"] },
    { "id": 3, "tasks": ["3.1", "3.2", "3.3"] },
    { "id": 4, "tasks": ["3.4"] },
    { "id": 5, "tasks": ["4.1"] },
    { "id": 6, "tasks": ["4.2"] },
    { "id": 7, "tasks": ["4.3", "4.4", "4.5"] },
    { "id": 8, "tasks": ["4.6"] },
    { "id": 9, "tasks": ["5.1", "6.1"] },
    { "id": 10, "tasks": ["5.2", "6.2"] },
    { "id": 11, "tasks": ["5.3", "6.4"] },
    { "id": 12, "tasks": ["7.1"] },
    { "id": 13, "tasks": ["7.2", "7.3"] },
    { "id": 14, "tasks": ["8.1"] },
    { "id": 15, "tasks": ["8.2", "8.3"] },
    { "id": 16, "tasks": ["8.4"] },
    { "id": 17, "tasks": ["8.6"] },
    { "id": 18, "tasks": ["10.1"] },
    { "id": 19, "tasks": ["10.2"] },
    { "id": 20, "tasks": ["10.3", "10.4"] },
    { "id": 21, "tasks": ["11.1", "11.2"] },
    { "id": 22, "tasks": ["11.3"] },
    { "id": 23, "tasks": ["12.1", "12.2"] },
    { "id": 24, "tasks": ["12.3"] },
    { "id": 25, "tasks": ["13.1", "13.2", "13.3", "13.4"] },
    { "id": 26, "tasks": ["13.5"] },
    { "id": 27, "tasks": ["14.1"] },
    { "id": 28, "tasks": ["14.2", "14.4"] },
    { "id": 29, "tasks": ["14.3"] },
    { "id": 30, "tasks": ["14.6"] },
    { "id": 31, "tasks": ["15.1", "16.1"] },
    { "id": 32, "tasks": ["15.2", "16.2"] },
    { "id": 33, "tasks": ["15.3", "16.3"] },
    { "id": 34, "tasks": ["15.4"] },
    { "id": 35, "tasks": ["16.6"] },
    { "id": 36, "tasks": ["17.1"] },
    { "id": 37, "tasks": ["17.2"] },
    { "id": 38, "tasks": ["17.3", "17.4"] },
    { "id": 39, "tasks": ["19.1"] },
    { "id": 40, "tasks": ["19.4"] },
    { "id": 41, "tasks": ["19.5"] },
    { "id": 42, "tasks": ["19.6"] },
    { "id": 43, "tasks": ["20"] },
    { "id": 44, "tasks": ["17.5"] },
    { "id": 45, "tasks": ["18"] },
    { "id": 46, "tasks": ["9"] },
    { "id": 47, "tasks": ["6.3", "6.5", "7.4", "8.5", "10.5", "11.4", "12.4", "14.5", "15.5", "16.4", "19.2"] },
    { "id": 48, "tasks": ["7.5", "10.6", "11.5", "12.5", "16.5", "19.3"] },
    { "id": 49, "tasks": ["7.6", "10.7", "14.7"] },
    { "id": 50, "tasks": ["7.7", "10.8"] },
    { "id": 51, "tasks": ["7.8"] },
    { "id": 52, "tasks": ["7.9"] },
    { "id": 53, "tasks": ["21.1"] },
    { "id": 54, "tasks": ["21.2"] },
    { "id": 55, "tasks": ["22"] }
  ]
}
```
