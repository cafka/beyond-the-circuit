import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  OfficialPublisherDescriptorSchema,
  type BudgetAuthorization,
  type OfficialPublisherDescriptor,
  type PreflightManifest,
  type PreflightReview,
  type SourceCandidate,
  type SourceRecord,
} from "@btc/shared";
import {
  BudgetGuard,
  OperationalRecorder,
  parseBudgetAuthorization,
  parsePreflightManifest,
  parsePreflightReview,
} from "../src/catalog/application";
import { ArtifactLifecycleCoordinator } from "../src/catalog/application/artifactLifecycleCoordinator";
import { LocalArtifactStore } from "../src/catalog/infrastructure/artifacts";
import {
  ConfigurableOfficialPublisherAdapter,
  extractOfficialHtmlLocators,
  OFFICIAL_LOCATOR_KINDS,
} from "../src/catalog/infrastructure/retrieval/adapters";
import {
  HttpResourceRetriever,
  NodeDnsResolver,
  NodeHttpsTransport,
  SystemRetrievalClock,
} from "../src/catalog/infrastructure/retrieval/httpResourceRetriever";
import {
  BudgetRepository,
  CreditRepository,
  OperationRepository,
  PreflightRepository,
  SourceRepository,
  openMigratedCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";
import { bindAdapterProducedResourceLocator, type RetrievalResult } from "../src/catalog/ports";

const ROOT = resolve(import.meta.dirname, "../../..");
const MANIFEST_PATH = resolve(ROOT, "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-2.candidate.v1.json");
const REVIEW_PATH = resolve(ROOT, "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-2.review.v1.json");
const AUTHORIZATION_PATH = resolve(ROOT, "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-2.authorization.v1.json");
const DESCRIPTOR_PATH = resolve(ROOT, "fixtures/catalog/raspberry-pi-5/official-publisher-descriptor.v1.json");
const IDENTIFICATION_PATH = resolve(ROOT, ".kiro/specs/board-documentation-3d-catalog/inputs/raspberry-pi-5-identification-result.v1.json");
const PHOTOGRAPH_PATH = resolve(ROOT, "pruebas-reales/fotos/4.png");
const RESULT_PATH = resolve(ROOT, "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-2.result.v1.json");
const NEXT_MANIFEST_PATH = resolve(ROOT, "data/preflight/raspberry-pi-5/task-19.6-downstream-official-resources.retry-2.candidate.v1.json");
const EXPECTED_MANIFEST_SHA256 = "67ec7cecc46660929d90838eeb521e49d7dc296487cbe903d268c177e08e70dc";
const EXPECTED_DESCRIPTOR_SHA256 = "403b6ac9e28017ce31c2d34d79541bf5f1c7c1ec7d911297cc827264e7bb8850";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  throw new TypeError("Value is not canonical JSON");
}

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function parseOfficialPublisherDescriptor(text: string): OfficialPublisherDescriptor {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error("Official adapter descriptor must be one direct JSON object", { cause: error });
  }
  const parsed = OfficialPublisherDescriptorSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "descriptor"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Official adapter descriptor does not match its strict contract: ${issues}`);
  }
  return parsed.data;
}

function assertDiscoveryRuntimeScope(
  manifest: PreflightManifest,
  authorization: BudgetAuthorization,
  descriptor: OfficialPublisherDescriptor,
): void {
  const adapterIdentity = `${descriptor.adapter.id}@${descriptor.adapter.version}`;
  const manifestAdapters = [...new Set(
    manifest.resources.map((resource) => `${resource.source_adapter_id}@${resource.source_adapter_version}`),
  )];
  const manifestPublishers = [...new Set(manifest.resources.map((resource) => resource.publisher))];
  if (!sameJson(manifestAdapters, [adapterIdentity])
    || !sameJson(authorization.adapter_ids_and_versions, manifestAdapters)) {
    throw new Error("Official adapter descriptor identity does not exactly match the reviewed discovery manifest");
  }
  if (!sameJson(manifestPublishers, [descriptor.publisher.name])
    || !sameJson(authorization.official_publishers, manifestPublishers)) {
    throw new Error("Official publisher descriptor does not exactly match the reviewed discovery manifest");
  }
  const descriptorProfile = descriptor.request_header_profile;
  const manifestProfiles = [...new Map(manifest.resources.flatMap((resource) => resource.request_header_profile === undefined
    ? []
    : [[`${resource.request_header_profile.id}@${resource.request_header_profile.version}:${resource.request_header_profile.sha256}`, resource.request_header_profile] as const])).values()];
  if (descriptorProfile === undefined
    || !sameJson(manifestProfiles, [{ id: descriptorProfile.id, version: descriptorProfile.version, sha256: descriptorProfile.profile_sha256 }])
    || !sameJson(authorization.request_header_profiles, manifestProfiles)) {
    throw new Error("Request header profile does not exactly match the descriptor, manifest, and authorization scope");
  }
  if (manifest.converter !== undefined || authorization.converter_id_and_version !== null) {
    throw new Error("Discovery-only scope must preserve the reviewed absence of a CAD converter");
  }
  if (!sameJson(authorization.isolation, manifest.isolation)) {
    throw new Error("Runtime isolation controls do not exactly match the reviewed discovery manifest");
  }
  if (manifest.resources.some((resource) => resource.accepted_media_types.length !== 1)) {
    throw new Error("Each reviewed discovery resource must encode exactly one runtime media format");
  }
  const expectedOperationKind = { discover: "documentation_discovery", inspect: "source_inspection", download: "resource_retrieval" } as const;
  if (manifest.resources.length !== manifest.operations.length || manifest.resources.some((resource) => {
    const matches = manifest.operations.filter((operation) =>
      operation.operation_kind === expectedOperationKind[resource.operation_kind]
      && operation.exact_resource === resource.exact_locator);
    return matches.length !== 1;
  })) {
    throw new Error("Reviewed discovery resources and operations must form an exact one-to-one scope");
  }
}

function assertDiscoveryAdmission(manifest: PreflightManifest, review: PreflightReview, authorization: BudgetAuthorization, now: string): void {
  if (manifest.manifest_sha256 !== EXPECTED_MANIFEST_SHA256 || manifest.stage !== "discovery_only" || manifest.state !== "ready" || manifest.blocking_conditions.length > 0) {
    throw new Error("The exact ready discovery manifest was not supplied");
  }
  if (Date.parse(now) < Date.parse(manifest.valid_from) || Date.parse(now) >= Date.parse(manifest.valid_until)) throw new Error("Discovery manifest is outside its validity interval");
  if (review.decision !== "approved" || review.manifest_id !== manifest.id || review.manifest_version !== manifest.version || review.manifest_sha256 !== manifest.manifest_sha256) {
    throw new Error("Review does not approve the exact immutable discovery manifest");
  }
  if (authorization.kind !== "real_network" || authorization.state !== "active" || Date.parse(authorization.created_at) <= Date.parse(review.reviewed_at)) {
    throw new Error("A subsequent active real-network authorization is required");
  }
  if (Date.parse(now) < Date.parse(authorization.valid_from) || Date.parse(now) >= Date.parse(authorization.valid_until)) throw new Error("Authorization is outside its validity interval");
  if (authorization.preflight_manifest_id !== manifest.id || authorization.preflight_manifest_version !== manifest.version || authorization.preflight_manifest_sha256 !== manifest.manifest_sha256 || authorization.reviewed_by_review_id !== review.id) {
    throw new Error("Authorization does not reference the reviewed manifest checksum");
  }
  const expectedResources = manifest.operations.map((operation) => operation.exact_resource).sort();
  const expectedKinds = [...new Set(manifest.operations.map((operation) => operation.operation_kind))].sort();
  const expectedAdapters = [...new Set(manifest.resources.map((resource) => `${resource.source_adapter_id}@${resource.source_adapter_version}`))].sort();
  const expectedHeaderProfiles = [...new Map(manifest.resources.flatMap((resource) => resource.request_header_profile === undefined
    ? []
    : [[`${resource.request_header_profile.id}@${resource.request_header_profile.version}:${resource.request_header_profile.sha256}`, resource.request_header_profile] as const])).values()];
  const expectedFormats = [...new Set(manifest.resources.flatMap((resource) => resource.accepted_media_types))].sort();
  if (!sameJson([...authorization.exact_resources].sort(), expectedResources)
    || !sameJson([...authorization.operation_kinds].sort(), expectedKinds)
    || !sameJson([...authorization.adapter_ids_and_versions].sort(), expectedAdapters)
    || !sameJson(authorization.request_header_profiles, expectedHeaderProfiles)
    || !sameJson([...authorization.allowed_formats].sort(), expectedFormats)
    || !sameJson(authorization.isolation, manifest.isolation)
    || !sameJson(authorization.limits, manifest.limits)
    || authorization.max_attempts !== manifest.required_attempt_count
    || !sameJson(authorization.max_amounts, manifest.conservative_totals)
    || authorization.converter_id_and_version !== null
    || authorization.official_only !== true
    || !sameJson(authorization.official_publishers, ["Raspberry Pi Ltd"])) {
    throw new Error("Authorization does not exactly match the reviewed discovery scope");
  }
}

function publisherPoliciesFromManifest(manifest: PreflightManifest): Array<{
  publisher: string;
  allowedHostnames: string[];
  allowedPorts: number[];
}> {
  const policies = new Map<string, { hostnames: Set<string>; ports: Set<number> }>();
  for (const resource of manifest.resources) {
    const locator = new URL(resource.exact_locator);
    const policy = policies.get(resource.publisher) ?? { hostnames: new Set<string>(), ports: new Set<number>() };
    policy.hostnames.add(locator.hostname);
    policy.ports.add(locator.port === "" ? 443 : Number(locator.port));
    policies.set(resource.publisher, policy);
  }
  return [...policies].map(([publisher, policy]) => ({
    publisher,
    allowedHostnames: [...policy.hostnames],
    allowedPorts: [...policy.ports],
  }));
}

async function verifyLocalFile(path: string, expected: string, label: string): Promise<Uint8Array> {
  const bytes = Uint8Array.from(await readFile(path));
  if (sha256(bytes) !== expected) throw new Error(`${label} checksum mismatch`);
  return bytes;
}

async function collectBytes(input: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input) { chunks.push(chunk); size += chunk.byteLength; }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

function sourceFromCandidate(candidate: SourceCandidate, analysisVersionId: string, createdAt: string): SourceRecord {
  return {
    schema_version: candidate.schema_version,
    id: candidate.id,
    analysis_version_id: analysisVersionId,
    publisher: candidate.publisher,
    official: candidate.official,
    locator: candidate.locator,
    resource_kind: candidate.resource_kind,
    publication_date: candidate.publication_date,
    applicability: candidate.applicability,
    created_at: createdAt,
    accessed_at: null,
    retrieval_result: null,
  };
}

async function main(): Promise<void> {
  const now = new Date().toISOString();
  const [manifestText, reviewText, authorizationText, descriptorBytes] = await Promise.all([
    readFile(MANIFEST_PATH, "utf8"), readFile(REVIEW_PATH, "utf8"), readFile(AUTHORIZATION_PATH, "utf8"), readFile(DESCRIPTOR_PATH),
  ]);
  const manifest = parsePreflightManifest(manifestText);
  const review = parsePreflightReview(reviewText);
  const authorization = parseBudgetAuthorization(authorizationText);
  const descriptor = parseOfficialPublisherDescriptor(descriptorBytes.toString("utf8"));
  assertDiscoveryAdmission(manifest, review, authorization, now);
  assertDiscoveryRuntimeScope(manifest, authorization, descriptor);
  if (sha256(descriptorBytes) !== EXPECTED_DESCRIPTOR_SHA256) throw new Error("Official adapter descriptor checksum mismatch");
  await Promise.all([
    verifyLocalFile(IDENTIFICATION_PATH, manifest.identification_result.sha256, "IdentificationResult"),
    verifyLocalFile(PHOTOGRAPH_PATH, manifest.photographs[0]!.sha256, "Photograph"),
  ]);

  await mkdir(dirname(manifest.storage.catalog_database_path), { recursive: true });
  await mkdir(manifest.storage.artifact_root, { recursive: true });
  await mkdir(manifest.storage.private_working_root, { recursive: true });
  const connection = openMigratedCatalogDatabase({ filename: manifest.storage.catalog_database_path });
  try {
    const previousAttempts = connection.prepare("SELECT COUNT(*) AS count FROM attempt_reservations WHERE authorization_id = ?").get([authorization.id]);
    if (previousAttempts !== undefined && Number(previousAttempts.count) !== 0) throw new Error("Authorization already has reserved attempts; refusing duplicate network execution");

    const preflights = new PreflightRepository(connection);
    const persistedManifest = preflights.getManifest(manifest.id, manifest.version);
    if (persistedManifest === null) preflights.saveManifest(manifest);
    else if (!sameJson(persistedManifest, manifest)) throw new Error("Persisted preflight manifest does not match the exact reviewed manifest");
    const persistedReview = preflights.getReview(review.id);
    if (persistedReview === null) preflights.appendReview(review);
    else if (!sameJson(persistedReview, review)) throw new Error("Persisted preflight review does not match the exact approved review");
    const budgets = new BudgetRepository(connection);
    const persistedAuthorization = budgets.getAuthorization(authorization.id);
    if (persistedAuthorization === null) budgets.saveAuthorization(authorization);
    else if (!sameJson(persistedAuthorization, authorization)) throw new Error("Persisted authorization does not match the exact approved scope");

    const analysisVersionId = `task-19-6-discovery-${randomUUID()}`;
    connection.prepare(
      "INSERT INTO analysis_versions(id, schema_version, rules_version, status, created_at) VALUES (?, '1.0', 'task-19.6-discovery-v1', 'processing', ?)",
    ).run([analysisVersionId, now]);

    const adapter = new ConfigurableOfficialPublisherAdapter(descriptor);
    const identityScope = {
      schema_version: "1.0" as const,
      rules_version: "identity-verification/1.0" as const,
      analysis_version_id: analysisVersionId,
      board_entity_id: "board-rpi5-task-19-6",
      verification: "provisional" as const,
      applicability: {
        manufacturer: "Raspberry Pi", family: "Raspberry Pi", commercial_model: "Raspberry Pi 5",
        physical_variant: null, sku: null, pcb_revision: null, software_identifier: null, valid_from: null, valid_to: null,
      },
      dimensions: [], verified_dimensions: [], provisional_dimensions: [], unknown_dimensions: [], contradictions: [], decisive_contradictions: [],
      accessories: [], excluded_accessory_assertion_ids: [], inapplicable_source_assertion_ids: [],
    };
    const controller = new AbortController();
    const productCandidates = await adapter.discover({
      plan_id: "task-19-6-product", analysis_version_id: analysisVersionId, resource_kind: "product_page", phase: "official", identity_scope: identityScope,
    }, controller.signal);
    const documentationCandidates = await adapter.discover({
      plan_id: "task-19-6-docs", analysis_version_id: analysisVersionId, resource_kind: "schematic", phase: "official", identity_scope: identityScope,
    }, controller.signal);
    const rawCandidates = [productCandidates[0], documentationCandidates[0]];
    if (rawCandidates.some((candidate) => candidate === undefined)) throw new Error("Official adapter did not produce both exact authorized locators");
    if (rawCandidates[0]!.locator !== manifest.resources[0]!.exact_locator || rawCandidates[1]!.locator !== manifest.resources[1]!.exact_locator) {
      throw new Error("Official adapter locators do not match the exact authorization");
    }
    const candidates = rawCandidates.map((candidate) => ({
      ...candidate!,
      id: `${candidate!.id}:run:${analysisVersionId}`,
    }));

    const sources = new SourceRepository(connection);
    const sourceRecords = candidates.map((candidate) => sources.save(sourceFromCandidate(candidate, analysisVersionId, now)));
    const recorder = new OperationalRecorder({ repository: new OperationRepository(connection) });
    const nextId = () => `task-19-6-${randomUUID()}`;
    const guard = new BudgetGuard({ connection, recorder, now: () => new Date().toISOString(), nextId });
    const store = await LocalArtifactStore.create({
      root: manifest.storage.artifact_root,
      webRoot: resolve(ROOT, "packages/web"),
      sqlitePath: manifest.storage.catalog_database_path,
      maxArtifactBytes: manifest.limits.decompressed_bytes,
    });
    const lifecycle = new ArtifactLifecycleCoordinator({ store, connection, maxSweepBatch: 10 });
    const retriever = new HttpResourceRetriever({
      connection,
      budgetGuard: guard,
      artifactLifecycle: lifecycle,
      recorder,
      dnsResolver: new NodeDnsResolver(),
      transport: new NodeHttpsTransport(),
      clock: new SystemRetrievalClock(),
      nextId,
      publisherPolicies: publisherPoliciesFromManifest(manifest),
      hardLimits: manifest.limits,
    });

    const results: RetrievalResult[] = [];
    for (let index = 0; index < sourceRecords.length; index += 1) {
      const source = sourceRecords[index]!;
      const resource = manifest.resources[index]!;
      const expectedOperationKind = resource.operation_kind === "discover"
        ? "documentation_discovery"
        : resource.operation_kind === "inspect" ? "source_inspection" : "resource_retrieval";
      const operation = manifest.operations.find((item) =>
        item.operation_kind === expectedOperationKind && item.exact_resource === resource.exact_locator);
      if (operation === undefined) throw new Error(`Reviewed operation is missing for ${resource.exact_locator}`);
      const candidate = candidates[index]!;
      const slug = index === 0 ? "product" : "documentation";
      results.push(await retriever.retrieve({
        source,
        adapterLocator: bindAdapterProducedResourceLocator({ candidate, source, adapterId: adapter.id, adapterVersion: adapter.version }),
        requestHeaderProfile: adapter.request_header_profile,
        authorization: {
          authorizationId: authorization.id,
          conservativeAmount: operation.conservative_amount,
          currencyOrCredit: operation.currency_or_credit,
          isolation: authorization.isolation,
          limits: authorization.limits,
          format: resource.accepted_media_types[0]!,
          requestHeaderProfile: resource.request_header_profile ?? null,
        },
        operationKind: operation.operation_kind,
        operationId: `${analysisVersionId}-${slug}-get`,
        correlationId: analysisVersionId,
        analysisVersionId,
        attemptId: `${analysisVersionId}-${slug}-attempt`,
        artifactId: `${analysisVersionId}-${slug}-html`,
        provenanceId: `${analysisVersionId}-${slug}-provenance`,
        artifactLinkId: `${analysisVersionId}-${slug}-artifact-link`,
        acceptedMediaTypes: resource.accepted_media_types,
      }, controller.signal));
    }

    const retrievedArtifacts: Array<Record<string, unknown>> = [];
    const extracted = [] as Array<ReturnType<typeof extractOfficialHtmlLocators>[number] & { discovered_from: string; artifact_sha256: string }>;
    const inspectionResults: Array<Record<string, unknown>> = [];
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      if (!result.ok) continue;
      const artifactRead = await store.open(result.artifact.store_key);
      const bytes = await collectBytes(artifactRead.bytes);
      const findings = extractOfficialHtmlLocators({
        html: bytes,
        baseLocator: result.source.locator,
        publisherDomains: ["raspberrypi.com"],
      });
      for (const finding of findings) extracted.push({ ...finding, discovered_from: result.source.locator, artifact_sha256: result.artifact.sha256 });
      const inspected = await adapter.inspect({ identity_scope: identityScope, source: result.source, artifact: result.artifact }, controller.signal);
      inspectionResults.push({ source_id: result.source.id, result: inspected.result, verification: inspected.verification, warnings: inspected.warnings });
      recorder.record({
        id: nextId(), analysisVersionId, kind: "source_inspection", inputFingerprint: sha256(`${result.artifact.sha256}:${adapter.id}@${adapter.version}`),
        correlationId: "task-19-6-official-locator-discovery", startedAt: new Date().toISOString(), durationMs: 0, result: "succeeded",
        checksums: { artifact: result.artifact.sha256 }, metadata: { source_id: result.source.id, extracted_locator_count: findings.length, adapter_id: adapter.id, adapter_version: adapter.version },
      });
      retrievedArtifacts.push({ id: result.artifact.id, sha256: result.artifact.sha256, byte_size: result.artifact.byte_size, media_type: result.artifact.media_type, state: result.artifact.state, source_locator: result.source.locator });
    }

    const deduplicated = new Map<string, (typeof extracted)[number]>();
    for (const finding of extracted) {
      const existing = deduplicated.get(finding.exact_locator);
      deduplicated.set(finding.exact_locator, existing === undefined ? finding : {
        ...existing,
        kinds: [...new Set([...existing.kinds, ...finding.kinds])].sort(),
        source_pointer: `${existing.source_pointer},${finding.source_pointer}`,
        link_text: `${existing.link_text} | ${finding.link_text}`.slice(0, 1_000),
      });
    }
    const exactLocators = [...deduplicated.values()].sort((left, right) => left.exact_locator.localeCompare(right.exact_locator));
    const coveredKinds = new Set(exactLocators.flatMap((finding) => finding.kinds));
    const missingKinds = OFFICIAL_LOCATOR_KINDS.filter((kind) => !coveredKinds.has(kind));
    const blockers = [
      ...missingKinds.map((kind) => `EXACT_OFFICIAL_${kind.toUpperCase()}_LOCATOR_UNRESOLVED`),
      "EXTRACTED_LOCATOR_MEDIA_TYPES_AND_APPLICABILITY_UNVERIFIED",
      "EXTRACTED_DOWNSTREAM_RESOURCES_NOT_RETRIEVED_OR_INSPECTED",
      ...manifest.known_downstream_blocking_conditions.filter((item) => !item.startsWith("FULL_GATE_EXACT_DOWNSTREAM_RESOURCE_LOCATORS_UNRESOLVED")),
    ];
    const nextManifestWithoutChecksum = {
      schema_version: "btc-downstream-resource-preflight-candidate/1.0",
      id: "rpi5-downstream-official-resources-task-19.6-retry-2",
      version: 1,
      state: "blocked_pending_user_review",
      approval_status: "pending_user_approval",
      created_at: new Date().toISOString(),
      source_discovery_manifest_id: manifest.id,
      source_discovery_manifest_sha256: manifest.manifest_sha256,
      source_authorization_id: authorization.id,
      adapter: {
        id: adapter.id,
        version: adapter.version,
        descriptor_sha256: EXPECTED_DESCRIPTOR_SHA256,
        request_header_profile: manifest.resources[0]?.request_header_profile ?? null,
      },
      retrieved_artifacts: retrievedArtifacts,
      exact_extracted_locators: exactLocators,
      proposed_operations: exactLocators.map((finding) => ({
        method: "GET",
        exact_resource: finding.exact_locator,
        resource_kinds: finding.kinds,
        accepted_media_types: finding.media_type_hint === null ? [] : [finding.media_type_hint],
        required_attempts: 1,
        conservative_amount: 0,
        currency_or_credit: "USD",
        status: "not_authorized",
      })),
      blockers,
      acceptance_gate_eligible: false,
    };
    const nextManifest = { ...nextManifestWithoutChecksum, manifest_sha256: sha256(canonicalJson(nextManifestWithoutChecksum)) };
    await writeFile(NEXT_MANIFEST_PATH, `${JSON.stringify(nextManifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });

    const credits = new CreditRepository(connection).listByAuthorization(authorization.id);
    const reservations = connection.prepare(
      "SELECT id, operation_id, operation_kind, exact_resource, reserved_amount, currency_or_credit, attempt_number, state, created_at FROM attempt_reservations WHERE authorization_id = ? ORDER BY attempt_number",
    ).all([authorization.id]);
    const resultDocument = {
      schema_version: "btc-official-locator-discovery-result/1.0",
      id: "task-19.6-official-locator-discovery-retry-2-result",
      created_at: new Date().toISOString(),
      manifest_id: manifest.id,
      manifest_sha256: manifest.manifest_sha256,
      authorization_id: authorization.id,
      analysis_version_id: analysisVersionId,
      http_results: results.map((result) => ({
        exact_resource: result.safeLocator,
        resolved_locator: result.resolvedLocator,
        http_status: result.httpStatus,
        result: result.attempt.result,
        request_header_profile: result.attempt.request_header_profile ?? null,
        failure: result.attempt.failure,
        redirect_count: result.redirectCount,
        artifact_id: result.artifact?.id ?? null,
        artifact_sha256: result.artifact?.sha256 ?? null,
      })),
      retrieved_artifacts: retrievedArtifacts,
      inspection_results: inspectionResults,
      extracted_exact_locators: exactLocators,
      reservations,
      credits: credits.map((credit) => ({ kind: credit.kind, reservation_id: credit.reservation_id, reserved_amount: credit.reserved_amount, charged_amount: credit.charged_amount, released_amount: credit.released_amount, remaining_amount: credit.remaining_amount, remaining_attempts: credit.remaining_attempts })),
      conservative_cost: { amount: 0, currency_or_credit: "USD", provider_usage: "not_reported", settlement_policy: "retain_zero_reservation" },
      next_manifest_path: NEXT_MANIFEST_PATH,
      next_manifest_sha256: nextManifest.manifest_sha256,
      blockers,
      acceptance_claimed: false,
    };
    await writeFile(RESULT_PATH, `${JSON.stringify(resultDocument, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    connection.prepare("UPDATE analysis_versions SET status = ? WHERE id = ?").run([results.every((result) => result.ok) ? "partial" : "blocked", analysisVersionId]);
    process.stdout.write(`${JSON.stringify({ result_path: RESULT_PATH, next_manifest_path: NEXT_MANIFEST_PATH, next_manifest_sha256: nextManifest.manifest_sha256, http_results: resultDocument.http_results, artifacts: retrievedArtifacts, extracted: exactLocators, attempts: reservations.length, cost: resultDocument.conservative_cost, blockers })}\n`);
  } finally {
    connection.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`DISCOVERY FAILED CLOSED: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
});
