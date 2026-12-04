import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactLifecycleCoordinator,
  GlbValidator,
  type GlbValidationLimits,
  type GlbValidationRequest,
} from "../src/catalog/application";
import { InMemoryArtifactStore } from "../src/catalog/infrastructure/artifacts";
import {
  ArtifactMetadataRepository,
  createTemporaryCatalogDatabase,
  runCatalogMigrations,
  type TemporaryCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";

const NOW = "2026-12-06T12:00:00.000Z";
const LIMITS: GlbValidationLimits = {
  maxBytes: 16_384,
  maxNodes: 16,
  maxMeshes: 8,
  maxMaterials: 8,
  maxBuffers: 1,
  maxBufferViews: 8,
  maxAccessors: 8,
  maxPrimitives: 16,
  maxTriangles: 1_000,
  maxTextures: 8,
  maxImages: 8,
  maxDimensionMm: 1_000,
};
const databases: TemporaryCatalogDatabase[] = [];

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* (): AsyncGenerator<Uint8Array> { yield bytes; })();
}

function glb(json: object | string, binary?: Uint8Array): Uint8Array {
  const source = typeof json === "string" ? json : JSON.stringify(json);
  const jsonBytes = Buffer.from(source, "utf8");
  const jsonLength = Math.ceil(jsonBytes.byteLength / 4) * 4;
  const binaryLength = binary === undefined ? 0 : Math.ceil(binary.byteLength / 4) * 4;
  const total = 12 + 8 + jsonLength + (binary === undefined ? 0 : 8 + binaryLength);
  const output = Buffer.alloc(total, 0);
  output.writeUInt32LE(0x46546c67, 0);
  output.writeUInt32LE(2, 4);
  output.writeUInt32LE(total, 8);
  output.writeUInt32LE(jsonLength, 12);
  output.writeUInt32LE(0x4e4f534a, 16);
  output.fill(0x20, 20, 20 + jsonLength);
  jsonBytes.copy(output, 20);
  if (binary !== undefined) {
    const offset = 20 + jsonLength;
    output.writeUInt32LE(binaryLength, offset);
    output.writeUInt32LE(0x004e4942, offset + 4);
    Buffer.from(binary).copy(output, offset + 8);
  }
  return Uint8Array.from(output);
}

function validDocument() {
  return {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, 2] }],
    nodes: [
      { name: "front-root", children: [1] },
      { name: "processor" },
      { name: "rear-root" },
    ],
  };
}

function request(overrides: Partial<GlbValidationRequest> = {}): GlbValidationRequest {
  return {
    validationId: "glb-validation-1",
    artifactId: "glb-candidate-1",
    roots: { faces: { front: "front-root", rear: "rear-root" }, accessories: [] },
    mappings: [{ componentId: "component-processor", nodeName: "processor", face: "front" }],
    dimensions: {
      evidence: { x: 85, y: 56, z: null },
      manifest: { x: 85.2, y: 55.9, z: null },
      evidenceIds: ["evidence-width", "evidence-height"],
      absoluteToleranceMm: 0.5,
      relativeTolerance: 0.01,
    },
    provenance: {
      conversionProvenanceId: "conversion-provenance-1",
      mappingManifestId: "mapping-manifest-1",
      evidenceIds: ["evidence-width", "evidence-height"],
    },
    ...overrides,
  };
}

async function harness(bytes: Uint8Array, limitOverrides: Partial<GlbValidationLimits> = {}) {
  const database = createTemporaryCatalogDatabase({ prefix: "btc-glb-validator" });
  databases.push(database);
  runCatalogMigrations(database.connection);
  const store = new InMemoryArtifactStore({ maxArtifactBytes: 32_768, now: () => new Date(NOW) });
  const lifecycle = new ArtifactLifecycleCoordinator({
    store,
    connection: database.connection,
    maxSweepBatch: 4,
    now: () => new Date(NOW),
  });
  await lifecycle.storeAndActivate({
    schemaVersion: "1.0",
    artifactId: "glb-candidate-1",
    mediaType: "model/gltf-binary",
    createdAt: NOW,
    bytes: stream(bytes),
    expectation: { maxBytes: bytes.byteLength, expectedSha256: sha256(bytes) },
  });
  return {
    database,
    validator: new GlbValidator({
      id: "builtin-glb-validator",
      version: "1.0",
      store,
      lifecycle,
      limits: { ...LIMITS, ...limitOverrides },
      allowedExtensions: [],
      maxDiagnostics: 4,
      maxDiagnosticBytes: 120,
      now: () => new Date(NOW),
    }),
  };
}

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

describe("GlbValidator", () => {
  it("returns the sole viewer-eligible artifact reference with bounded metadata and provenance", async () => {
    const bytes = glb(validDocument());
    const { validator } = await harness(bytes);

    const result = await validator.validate(request());

    expect(result).toMatchObject({
      ok: true,
      activeArtifact: { id: "glb-candidate-1", checksum: sha256(bytes), media_type: "model/gltf-binary" },
      metadata: {
        validatorId: "builtin-glb-validator",
        validatorVersion: "1.0",
        byteSize: bytes.byteLength,
        counts: { nodes: 3, meshes: 0, buffers: 0 },
        mappingCount: 1,
        diagnosticsTruncated: false,
      },
      provenance: {
        conversionProvenanceId: "conversion-provenance-1",
        mappingManifestId: "mapping-manifest-1",
        result: "validated",
      },
      diagnostics: [],
    });
  });

  it("validates the explicit viewer scene sentinel against every default-scene root", async () => {
    const document = validDocument();
    const { validator } = await harness(glb(document));

    const result = await validator.validate(request({
      roots: { faces: { front: "__btc_gltf_scene_root__" }, accessories: [] },
      mappings: [{ componentId: "component-processor", nodeName: "processor", face: "front" }],
    }));

    expect(result.ok).toBe(true);
    expect(result.metadata.roots.faces.front).toBe("__btc_gltf_scene_root__");
  });

  it("rejects and quarantines every external or embedded URI", async () => {
    const document = { ...validDocument(), images: [{ uri: "https://untrusted.invalid/texture.png" }] };
    const { database, validator } = await harness(glb(document));

    const result = await validator.validate(request());

    expect(result).toMatchObject({ ok: false, diagnostics: [{ code: "external_resource_rejected" }] });
    expect(new ArtifactMetadataRepository(database.connection).getById("glb-candidate-1"))
      .toMatchObject({ state: "quarantined", quarantine_reason: "external_resource_rejected" });
  });

  it.each([
    {
      label: "malformed declared length",
      make: () => {
        const bytes = glb(validDocument());
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(8, bytes.byteLength + 4, true);
        return bytes;
      },
      code: "glb_length_mismatch",
    },
    {
      label: "non-finite node transform",
      make: () => glb('{"asset":{"version":"2.0"},"nodes":[{"name":"front-root","children":[1]},{"name":"processor","translation":[1e400,0,0]},{"name":"rear-root"}]}'),
      code: "node_transform_non_finite",
    },
  ])("rejects $label", async ({ make, code }) => {
    const { validator } = await harness(make());

    const result = await validator.validate(request());

    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(code);
  });

  it("enforces resource and evidence-dimension limits", async () => {
    const { validator } = await harness(glb(validDocument()), { maxNodes: 2 });

    const result = await validator.validate(request({
      dimensions: {
        evidence: { x: 85, y: 56, z: null },
        manifest: { x: 120, y: 56, z: null },
        evidenceIds: ["evidence-width"],
        absoluteToleranceMm: 0.5,
        relativeTolerance: 0.01,
      },
    }));

    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code))
      .toEqual(expect.arrayContaining(["nodes_limit_exceeded", "dimension_mismatch"]));
  });

  it("rejects duplicate mapping nodes and mappings outside their disjoint face root", async () => {
    const { validator } = await harness(glb(validDocument()));

    const result = await validator.validate(request({
      mappings: [
        { componentId: "component-processor", nodeName: "processor", face: "rear" },
        { componentId: "component-second", nodeName: "processor", face: "front" },
      ],
    }));

    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code))
      .toEqual(expect.arrayContaining(["mapping_node_duplicate", "mapping_outside_face_root"]));
  });

  it("rejects overlapping face and accessory root subtrees", async () => {
    const document = validDocument();
    document.nodes[0]!.children = [1, 2];
    const { validator } = await harness(glb(document));

    const result = await validator.validate(request());

    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain("root_overlap");
  });
});
