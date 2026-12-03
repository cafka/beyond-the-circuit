import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  AnalysisAcceptedResponseSchema,
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  type ValidationRecord,
  type ValidationRequestAttachment,
  type ViewerProjection,
} from "@btc/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { AnalysisIngestor } from "../src/catalog/application";
import {
  catalogAnalysisRoutes,
  registerArtifactRoutes,
  registerCatalogReadRoutes,
  registerValidationRoutes,
  type ViewerProjectionInput,
} from "../src/catalog/api";
import { InMemoryArtifactStore } from "../src/catalog/infrastructure/artifacts";
import {
  ArtifactMetadataRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type PersistedAnalysisVersion,
  type TemporaryCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";

const FIXTURE_PATH = fileURLToPath(new URL(
  "../../../.kiro/specs/board-documentation-3d-catalog/inputs/raspberry-pi-5-identification-result.v1.json",
  import.meta.url,
));
const NOW = "2026-12-20T10:00:00.000Z";
const SHA256 = "a".repeat(64);
const FINGERPRINT = "b".repeat(64);
const CHECK_SET_HASH = "c".repeat(64);
const apps: FastifyInstance[] = [];
const databases: TemporaryCatalogDatabase[] = [];

const SCOPE = {
  manufacturer: "Example Devices",
  family: "Orbit",
  commercial_model: "Orbit Board",
  physical_variant: null,
  sku: null,
  pcb_revision: "A1",
  software_identifier: null,
  valid_from: null,
  valid_to: null,
} as const;
const ENTRY = {
  schema_version: "1.0",
  id: "catalog-1",
  applicability: SCOPE,
  active_analysis_version_id: "analysis-2",
  created_at: NOW,
} as const;
const VERSIONS: PersistedAnalysisVersion[] = [
  {
    id: "analysis-1",
    catalogEntryId: ENTRY.id,
    predecessorId: null,
    schemaVersion: "1.0",
    rulesVersion: "rules-1",
    status: "superseded",
    createdAt: NOW,
    publishedAt: NOW,
    supersedeReason: null,
  },
  {
    id: "analysis-2",
    catalogEntryId: ENTRY.id,
    predecessorId: "analysis-1",
    schemaVersion: "1.0",
    rulesVersion: "rules-2",
    status: "published",
    createdAt: NOW,
    publishedAt: NOW,
    supersedeReason: "New evidence",
  },
];

async function identificationFixture(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(FIXTURE_PATH, "utf8")) as Record<string, unknown>;
}

function projection(analysisVersionId: string, locale: "es" | "en"): ViewerProjection {
  return {
    schema_version: "1.0",
    catalog_entry_id: ENTRY.id,
    analysis_version_id: analysisVersionId,
    geometry_record_id: "geometry-1",
    locale,
    glb_artifact: { id: "artifact-active", checksum: SHA256, media_type: "model/gltf-binary" },
    available_faces: ["front", "rear"],
    face_roots: { front: "front-root", rear: "rear-root" },
    accessory_roots: [],
    mappings: [],
    components: [],
    cards: [],
    coverage: {
      schema_version: "1.0",
      faces: {
        front: { face: "front", state: "complete", supported_region_ids: ["front"], unknown_region_ids: [], evidence_ids: ["ev-front"] },
        rear: { face: "rear", state: "complete", supported_region_ids: ["rear"], unknown_region_ids: [], evidence_ids: ["ev-rear"] },
      },
      components: {
        manifest_id: null,
        manifest_component_count: null,
        supported_component_ids: [],
        omitted_component_ids: [],
        unknown_component_ids: [],
      },
    },
  };
}

function validationRecord(): ValidationRecord {
  return {
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: "validation-cached",
    operational_record_id: "operation-validation-cached",
    fingerprint: FINGERPRINT,
    check_set_hash: CHECK_SET_HASH,
    request_ids: ["request-cached"],
    checks: [{
      check_id: "catalog-contracts",
      category: "deterministic",
      result: "passed",
      failure: null,
      duration_ms: 4,
    }],
    pass_count: 1,
    failure_count: 0,
    duration_ms: 4,
    triggers: ["api"],
    cache_status: "hit",
    result: "passed",
    prior_record_id: "validation-prior",
    forced_authorization_id: null,
    created_at: NOW,
  };
}

function byteStream(value: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* (): AsyncGenerator<Uint8Array> {
    yield value;
  })();
}

async function mount(): Promise<FastifyInstance> {
  const database = createTemporaryCatalogDatabase({ prefix: "btc-catalog-routes" });
  databases.push(database);
  runCatalogMigrations(database.connection);

  const artifactStore = new InMemoryArtifactStore(4_096);
  const artifactMetadata = new ArtifactMetadataRepository(database.connection);
  for (const artifact of [
    { id: "artifact-active", content: new TextEncoder().encode("glTF-active"), state: "active" as const },
    { id: "artifact-quarantined", content: new TextEncoder().encode("glTF-quarantined"), state: "quarantined" as const },
  ]) {
    const stored = await artifactStore.put(byteStream(artifact.content), { maxBytes: 4_096 });
    artifactMetadata.save({
      schema_version: "1.0",
      id: artifact.id,
      sha256: stored.sha256,
      byte_size: stored.byteSize,
      media_type: "model/gltf-binary",
      store_key: stored.storeKey,
      state: artifact.state,
      created_at: NOW,
      quarantine_reason: artifact.state === "quarantined" ? "integrity_failure" : null,
    });
    if (artifact.state === "active") await artifactStore.markActive(stored.storeKey);
    else await artifactStore.quarantine(stored.storeKey, "integrity_failure");
  }

  const app = Fastify({ logger: false });
  apps.push(app);
  app.register(catalogAnalysisRoutes, {
    connection: database.connection,
    analysisIngestor: new AnalysisIngestor(database.connection, { now: () => NOW }),
    reanalysisService: { create: async () => { throw new Error("Reanalysis is outside this integration path"); } },
    reanalysisRulesVersion: "rules-route-1",
    reanalysisAdapters: [],
    now: () => NOW,
    nextCorrelationId: () => "analysis-correlation",
  });

  await registerCatalogReadRoutes(app, {
    catalogRepository: {
      getEntry: (id) => id === ENTRY.id ? ENTRY : null,
      getVersion: (id) => VERSIONS.find((version) => version.id === id) ?? null,
      listVersions: (id) => id === ENTRY.id ? VERSIONS : [],
    },
    evidenceRepository: {
      listClaims: () => [{
        analysisVersionId: "analysis-2",
        attribute: {
          schema_version: "1.0",
          id: "attribute-1",
          entity_id: "board-1",
          path: "identity.manufacturer",
          value: "Example Devices",
          value_type: "string",
          unit: null,
          state: "officially_verified",
          quality: "direct_exact",
          applicability: SCOPE,
          evidence_ids: ["evidence-1"],
          derivation: null,
        },
        evidenceRecords: [{
          schema_version: "1.0",
          id: "evidence-1",
          attribute_id: "attribute-1",
          origin: "source",
          source_id: "source-1",
          artifact_id: null,
          polarity: "supports",
          source_pointer: "Authorization: Bearer should-not-leak",
          applicability: SCOPE,
          observed_value: "token=should-not-leak",
        }],
      }],
      listContradictions: () => [],
    },
    sourceRepository: {
      listByAnalysis: () => [{
        source: {
          schema_version: "1.0",
          id: "source-1",
          analysis_version_id: "analysis-2",
          publisher: "Example Devices",
          official: true,
          locator: "file:///C:/private/source.pdf?token=should-not-leak",
          resource_kind: "product_page",
          publication_date: null,
          applicability: SCOPE,
          created_at: NOW,
          accessed_at: null,
          retrieval_result: null,
        },
        attempts: [],
      }],
    },
    provenanceRepository: {
      listByAnalysis: () => [{
        schema_version: "1.0",
        id: "provenance-1",
        analysis_version_id: "analysis-2",
        kind: "normalization",
        source_ids: ["source-1"],
        source_locators: ["file:///C:/private/source.pdf"],
        resource_attempt_ids: [],
        artifact_ids: [],
        artifact_checksums: [],
        transformations: [{
          id: "transform-1",
          kind: "normalize",
          tool_id: "normalizer",
          tool_version: "1",
          parameters: { token: "should-not-leak" },
          input_checksums: [],
          output_checksum: null,
          created_at: NOW,
        }],
        adapters: [],
        created_at: NOW,
      }],
    },
    viewerProjectionService: {
      build: (request) => projection(request.analysisVersionId, request.locale),
    },
    loadViewerProjectionInput: () => ({} as ViewerProjectionInput),
  });
  await registerArtifactRoutes(app, { connection: database.connection, artifactStore });

  const pendingRequest: ValidationRequestAttachment = {
    schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
    id: "request-pending",
    fingerprint: FINGERPRINT,
    check_set_hash: CHECK_SET_HASH,
    trigger: "api",
    requested_at: NOW,
    validation_record_id: null,
  };
  let validationRequests = 0;
  await registerValidationRoutes(app, {
    coordinator: {
      request: async () => validationRequests++ === 0
        ? { status: "cached", record: validationRecord() }
        : { status: "in_progress", validationId: pendingRequest.id },
    },
    repository: {
      getById: () => null,
      getRequest: (id) => id === pendingRequest.id ? pendingRequest : null,
    },
    deterministicCheckIds: new Set(["catalog-contracts"]),
    nextCorrelationId: () => "validation-correlation",
    nextRequestId: () => "request-created",
  });

  await app.ready();
  return app;
}

const validationRequest = {
  schema_version: CATALOG_OPERATIONS_SCHEMA_VERSION,
  fingerprint: FINGERPRINT,
  check_set_hash: CHECK_SET_HASH,
  required_check_ids: ["catalog-contracts"],
  trigger: "api",
  forced_authorization_id: null,
};

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const database of databases.splice(0)) database.close();
});

describe("catalog Fastify integration path", () => {
  it("keeps critical catalog route contracts deterministic and local", async () => {
    const app = await mount();
    const identification = await identificationFixture();
    const createBody = { schema_version: "1.0", identification_result: identification };
    const createHeaders = {
      "content-type": "application/json",
      "idempotency-key": "create-analysis-1",
      "x-correlation-id": "route-create-1",
    };

    const strictRejection = await app.inject({
      method: "POST",
      url: "/api/catalog/analyses",
      headers: createHeaders,
      payload: { ...createBody, retrieval_url: "https://example.invalid/resource" },
    });
    expect([strictRejection.statusCode, strictRejection.json().error.code]).toEqual([400, "invalid_contract"]);

    const unsupportedIdentification = structuredClone(identification);
    unsupportedIdentification.schema_version = "99.0";
    const unsupported = await app.inject({
      method: "POST",
      url: "/api/catalog/analyses",
      headers: { ...createHeaders, "idempotency-key": "unsupported-analysis" },
      payload: { schema_version: "1.0", identification_result: unsupportedIdentification },
    });
    expect([unsupported.statusCode, unsupported.json().error.code]).toEqual([422, "unsupported_identification_version"]);

    const created = await app.inject({ method: "POST", url: "/api/catalog/analyses", headers: createHeaders, payload: createBody });
    expect(created.statusCode).toBe(202);
    const accepted = AnalysisAcceptedResponseSchema.parse(created.json());
    const replay = await app.inject({ method: "POST", url: "/api/catalog/analyses", headers: createHeaders, payload: createBody });
    expect(replay.statusCode).toBe(202);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.json()).toEqual(created.json());

    const conflictingIdentification = structuredClone(identification);
    conflictingIdentification.id = "00000000-0000-4000-8000-000000000001";
    const conflict = await app.inject({
      method: "POST",
      url: "/api/catalog/analyses",
      headers: createHeaders,
      payload: { schema_version: "1.0", identification_result: conflictingIdentification },
    });
    expect([conflict.statusCode, conflict.json().error.code]).toEqual([409, "idempotency_conflict"]);
    expect(accepted.state).toBe("matching_catalog");

    const immutableEntry = await app.inject({
      method: "GET",
      url: "/api/catalog/entries/catalog-1?version=analysis-1",
    });
    expect(immutableEntry.statusCode).toBe(200);
    expect(immutableEntry.json()).toMatchObject({ selection: "requested", analysis_version: { id: "analysis-1" } });

    const immutableViewer = await app.inject({
      method: "GET",
      url: "/api/catalog/entries/catalog-1/viewer?version=analysis-1&face=rear&lang=en",
    });
    expect(immutableViewer.statusCode).toBe(200);
    expect(immutableViewer.json()).toMatchObject({
      analysis_version_id: "analysis-1",
      selected_face: "rear",
      viewer: { analysis_version_id: "analysis-1", available_faces: ["rear"], face_roots: { rear: "rear-root" } },
    });
    expect(immutableViewer.json().viewer.face_roots).not.toHaveProperty("front");

    const evidence = await app.inject({ method: "GET", url: "/api/catalog/entries/catalog-1/evidence" });
    expect(evidence.statusCode).toBe(200);
    expect(evidence.json().sources[0].locator).toBeNull();
    for (const secret of ["C:/private", "should-not-leak", "source_locators", "parameters"]) {
      expect(evidence.body).not.toContain(secret);
    }

    const activeArtifact = await app.inject({ method: "GET", url: "/api/artifacts/artifact-active" });
    expect(activeArtifact.statusCode).toBe(200);
    expect(activeArtifact.rawPayload).toEqual(Buffer.from("glTF-active"));
    expect(activeArtifact.headers["x-content-type-options"]).toBe("nosniff");
    const quarantinedArtifact = await app.inject({ method: "GET", url: "/api/artifacts/artifact-quarantined" });
    expect([quarantinedArtifact.statusCode, quarantinedArtifact.json().error.code]).toEqual([409, "artifact_quarantined"]);

    const cachedValidation = await app.inject({ method: "POST", url: "/api/catalog/validations", payload: validationRequest });
    expect(cachedValidation.statusCode).toBe(200);
    expect(cachedValidation.json()).toMatchObject({ status: "cached", validation: { cache_status: "hit", result: "passed" } });
    const joinedValidation = await app.inject({ method: "POST", url: "/api/catalog/validations", payload: validationRequest });
    expect(joinedValidation.statusCode).toBe(202);
    expect(joinedValidation.json()).toMatchObject({ status: "in_progress", validation_id: "request-pending" });
    const pendingValidation = await app.inject({ method: "GET", url: "/api/catalog/validations/request-pending" });
    expect(pendingValidation.statusCode).toBe(202);
    expect(pendingValidation.json()).toMatchObject({ status: "in_progress", validation_id: "request-pending" });
  });
});
