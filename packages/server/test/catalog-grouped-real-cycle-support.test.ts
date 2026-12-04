import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  SourceRecordSchema,
  type SourceCandidate,
} from "@btc/shared";
import { calculateRequestHeaderProfileChecksum, validatePublicHtmlRequestHeaderProfile } from "../src/catalog/infrastructure/retrieval/requestHeaderProfile";
import { isSafeCadConversionIdentifier } from "../src/catalog/infrastructure/conversion/cadConverter";
import {
  GROUPED_RESOURCES,
  parseMatchingRequestProfile,
  projectGroupedRetrievalPolicies,
} from "../scripts/catalog-grouped-real-cycle";
import {
  buildPythonOcpConverterArguments,
  extractStepEntries,
  groupedPublicationCoverage,
  mapVerifiableComponents,
  normalizeDocumentedFacts,
  parseGlbNamedMeshNodes,
  parseGlbRenderMetrics,
  parseGlbSceneMetadata,
  planOperationFamily,
  projectGroupedConversionOutputIds,
  projectGroupedPythonConverter,
  projectGroupedSourceCandidate,
  PYTHON_OCP_PACKAGE_VERSION,
} from "../src/catalog/application/groupedRealCycleSupport";

function authorizedProfile() {
  const draft = {
    schema_version: "btc-request-header-profile/1.0" as const,
    id: "raspberry-pi-public-resources",
    version: "1.0.0",
    publisher: "Raspberry Pi Ltd",
    purpose: "public_html_discovery" as const,
    approval: { status: "project_owner_approved" as const, approved_for: "Raspberry Pi Ltd" },
    headers: {
      "user-agent": "BeyondTheCircuit/0.1 (+local educational catalog; no credentials)",
      accept: "text/html,application/pdf,application/zip;q=0.9,*/*;q=0.1",
      "accept-language": "en,es;q=0.8",
      "accept-encoding": "gzip, deflate, br",
    },
  };
  return validatePublicHtmlRequestHeaderProfile({
    ...draft,
    profile_sha256: calculateRequestHeaderProfileChecksum(draft),
  });
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedZip(name: string, payload: Uint8Array): Uint8Array {
  const filename = Buffer.from(name);
  const local = Buffer.alloc(30 + filename.length + payload.length);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(payload), 14);
  local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(payload.length, 22); local.writeUInt16LE(filename.length, 26);
  filename.copy(local, 30); Buffer.from(payload).copy(local, 30 + filename.length);
  const central = Buffer.alloc(46 + filename.length);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc32(payload), 16);
  central.writeUInt32LE(payload.length, 20); central.writeUInt32LE(payload.length, 24); central.writeUInt16LE(filename.length, 28); filename.copy(central, 46);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(local.length, 16);
  return Uint8Array.from(Buffer.concat([local, central, end]));
}

function jsonGlb(document: object): Uint8Array {
  const json = Buffer.from(JSON.stringify(document));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const bytes = Buffer.alloc(20 + jsonLength, 0x20);
  bytes.writeUInt32LE(0x46546c67, 0);
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(jsonLength, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  json.copy(bytes, 20);
  return Uint8Array.from(bytes);
}

function metricGlb(): Uint8Array {
  return jsonGlb({
    asset: { version: "2.0" },
    nodes: [{ mesh: 0 }, { mesh: 0 }],
    meshes: [{ primitives: [
      { attributes: { POSITION: 0 } },
      { mode: 5, indices: 1, attributes: { POSITION: 0 } },
    ] }],
    accessors: [{ count: 9 }, { count: 5 }],
    materials: [{}, {}], textures: [{}], images: [{}], buffers: [{ byteLength: 0 }], animations: [{}],
  });
}

describe("grouped real-cycle support", () => {
  it("derives exact render-cost metrics from GLB accessors without constructing a scene", () => {
    const bytes = metricGlb();
    expect(parseGlbRenderMetrics(bytes)).toEqual({
      fileBytes: bytes.byteLength,
      nodes: 2,
      meshes: 1,
      primitives: 2,
      triangles: 6,
      materials: 2,
      textures: 1,
      images: 1,
      buffers: 1,
      animations: 1,
      estimatedDrawCalls: 4,
    });
  });
  it("selects only a unique named common ancestor and otherwise uses the explicit scene sentinel", () => {
    const named = parseGlbSceneMetadata(jsonGlb({
      asset: { version: "2.0" }, scene: 1,
      scenes: [{ nodes: [4] }, { name: "CAD", nodes: [0] }],
      nodes: [
        { name: "assembly", children: [1, 2] },
        { name: "part-a", mesh: 0 },
        { name: "part-b", mesh: 1 },
        { name: "unused", mesh: 2 },
        { name: "other-scene", mesh: 3 },
      ],
      meshes: [{ primitives: [] }, { primitives: [] }, { primitives: [] }, { primitives: [] }],
    }));
    expect(named).toMatchObject({
      defaultSceneIndex: 1,
      defaultSceneName: "CAD",
      sceneRootNodeIndices: [0],
      renderableMeshNodeIndices: [1, 2],
      resolvedRootName: "assembly",
      usesSceneRootSentinel: false,
    });
    expect(named.nodeParents).toEqual([null, 0, 0, null, null]);

    const multipleRoots = parseGlbSceneMetadata(jsonGlb({
      asset: { version: "2.0" }, scene: 0,
      scenes: [{ nodes: [0, 1] }],
      nodes: [{ name: "first", mesh: 0 }, { name: "second", mesh: 1 }],
      meshes: [{ primitives: [] }, { primitives: [] }],
    }));
    expect(multipleRoots.resolvedRootName).toBe("__btc_gltf_scene_root__");
    expect(multipleRoots.usesSceneRootSentinel).toBe(true);
    expect(parseGlbNamedMeshNodes(jsonGlb({
      asset: { version: "2.0" }, scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: "Assembly", children: [1, 2] }, { name: " USB C ", mesh: 0 }, { name: "USB C", mesh: 1 }],
      meshes: [{ primitives: [] }, { primitives: [] }],
    }))).toEqual([
      { index: 1, name: " USB C ", normalizedName: "usb c" },
      { index: 2, name: "USB C", normalizedName: "usb c" },
    ]);
  });

  it("reuses an identical existing request profile", () => {
    const expected = authorizedProfile();
    expect(parseMatchingRequestProfile(JSON.stringify(expected, null, 2), expected)).toEqual(expected);
  });

  it("fails closed when an existing request profile differs", () => {
    const expected = authorizedProfile();
    const changed = { ...expected, headers: { ...expected.headers, accept: "text/html" } };
    const mismatched = validatePublicHtmlRequestHeaderProfile({
      ...changed,
      profile_sha256: calculateRequestHeaderProfileChecksum(changed),
    });
    expect(() => parseMatchingRequestProfile(JSON.stringify(mismatched), expected)).toThrow(/differs from the exact authorized/);
  });

  it("projects exact public HTML, ZIP, and PDF policies from local configuration", () => {
    const headerProfile = authorizedProfile();
    const policies = projectGroupedRetrievalPolicies(headerProfile, GROUPED_RESOURCES);

    expect(policies.map((policy) => ({
      key: policy.key,
      expected: policy.expectedMediaType,
      accepted: policy.acceptedMediaTypes,
      profile: policy.policyRequestHeaderProfile?.sha256 ?? null,
    }))).toEqual(GROUPED_RESOURCES.map((resource) => ({
      key: resource.key,
      expected: resource.media,
      accepted: [resource.media],
      profile: headerProfile.profile_sha256,
    })));
  });

  it("projects the configured logical converter onto pinned Python OCP command arguments", () => {
    const runtime = { executablePath: "C:/Python/python.exe", launcherArguments: [] as const, packageVersion: PYTHON_OCP_PACKAGE_VERSION };
    const configuration = {
      converter: {
        id: "btc-opencascade-step-glb",
        version: "1.0.0",
        allowed_input_formats: ["step"],
        output_format: "glb",
      },
    } as const;
    const projection = projectGroupedPythonConverter(configuration, runtime);
    const arguments_ = buildPythonOcpConverterArguments({
      launcherArguments: projection.launcherArguments,
      converterScriptPath: "C:/repo/convert-step.py",
      inputPath: "C:/private/input.step",
      outputPath: "C:/private/candidate.glb",
      inputFormat: "step",
      inputSha256: "a".repeat(64),
    });

    expect(projection).toMatchObject({
      id: configuration.converter.id,
      version: configuration.converter.version,
      executableId: "cadquery-ocp",
      executableVersion: "7.9.3.1.1",
      outputFormat: "glb",
    });
    expect(arguments_).toEqual([
      "C:/repo/convert-step.py", "--input", "C:/private/input.step", "--output", "C:/private/candidate.glb",
      "--input-format", "step", "--expected-source-sha256", "a".repeat(64),
      "--receipt", "C:/private/candidate.glb.receipt.json",
    ]);
  });

  it("projects grouped discovery candidates into strict persisted sources without losing discovery evidence", () => {
    const candidate: SourceCandidate = {
      schema_version: "1.0",
      id: "source-product-page",
      publisher: "Raspberry Pi Ltd",
      official: true,
      locator: "https://pip.raspberrypi.com/categories/892-raspberry-pi-5",
      resource_kind: "product_page",
      publication_date: null,
      applicability: {
        manufacturer: "Raspberry Pi",
        family: "Raspberry Pi",
        commercial_model: "Raspberry Pi 5",
        physical_variant: null,
        sku: null,
        pcb_revision: null,
        software_identifier: null,
        valid_from: null,
        valid_to: null,
      },
      discovery_basis: ["Exact official resource explicitly authorized by project owner"],
    };

    const projected = projectGroupedSourceCandidate({
      candidate,
      analysisVersionId: "analysis-task-19-6",
      createdAt: "2026-12-03T20:00:00.000Z",
    });

    expect(projected.candidate.discovery_basis).toEqual(candidate.discovery_basis);
    expect(projected.source).not.toHaveProperty("discovery_basis");
    expect(SourceRecordSchema.parse(projected.source)).toEqual(projected.source);
  });

  it("extracts a bounded CRC-valid STEP entry", () => {
    const step = Buffer.from("ISO-10303-21;END-ISO-10303-21;");
    const result = extractStepEntries(storedZip("cad/board.step", step), { maxArchiveBytes: 1_000_000, maxTotalBytes: 1_000_000 });
    expect(result).toHaveLength(1);
    expect(Buffer.from(result[0]!.bytes)).toEqual(step);
  });

  it("normalizes only explicit documented tokens and maps unique matching CAD nodes", () => {
    const facts = normalizeDocumentedFacts({ productBrief: "Raspberry Pi 5 uses BCM2712 and RP1.", mechanical: "Board 85 mm x 56 mm", rp1: "RP1 peripherals" });
    expect(facts.map((fact) => fact.id)).toEqual(["bcm2712", "rp1", "board_dimensions"]);
    expect(mapVerifiableComponents(["PCB", "IC BCM2712", "RP1"], facts)).toEqual([
      { componentId: "component-rpi5-bcm2712", officialName: "BCM2712", nodeName: "IC BCM2712", factId: "bcm2712" },
      { componentId: "component-rpi5-rp1", officialName: "RP1", nodeName: "RP1", factId: "rp1" },
    ]);
  });

  it("allocates a new retry ID after a historical non-retriable failed attempt", () => {
    const historical = {
      operationId: "download-product-page",
      result: "http_error",
      reusableArtifact: false,
      failure: { retryable: false },
    };

    expect(planOperationFamily({
      baseOperationId: "download-product-page",
      attempts: [historical],
      occupiedOperationIds: [historical.operationId],
      remainingAttempts: 2,
    })).toEqual({
      action: "attempt",
      operationId: "download-product-page-retry-1",
      retryNumber: 1,
    });
  });

  it("continues historical colon retries with safe converter request identifiers", () => {
    const baseOperationId = "task-19-6-cad-conversion-0123456789abcdef";
    const plan = planOperationFamily({
      baseOperationId,
      attempts: [{ operationId: `${baseOperationId}:retry:1`, result: "failed", reusableArtifact: false }],
      occupiedOperationIds: [baseOperationId, `${baseOperationId}:retry:1`],
      remainingAttempts: 1,
    });

    expect(plan).toEqual({
      action: "attempt",
      operationId: `${baseOperationId}-retry-2`,
      retryNumber: 2,
    });
    if (plan.action !== "attempt") throw new Error("Expected a retry attempt");

    const projected = projectGroupedConversionOutputIds({ idSeed: "0123456789abcdef", retryNumber: plan.retryNumber });
    const checkedByAssertRequest = {
      analysisVersionId: "task-19-6-analysis-0123456789abcdef-1",
      operationId: plan.operationId,
      correlationId: "task-19-6-grouped-cad-cycle",
      inputArtifactId: "artifact-step-1-fedcba9876543210",
      outputArtifactId: projected.outputArtifactId,
      provenanceId: projected.provenanceId,
      artifactLinkId: projected.artifactLinkId,
    };

    expect(projected).toEqual({
      outputArtifactId: "artifact-rpi5-real-glb-0123456789abcdef-retry-2",
      provenanceId: "provenance-cad-conversion-0123456789abcdef-retry-2",
      artifactLinkId: "link-cad-conversion-0123456789abcdef-retry-2",
    });
    expect(Object.values(checkedByAssertRequest).every(isSafeCadConversionIdentifier)).toBe(true);
    expect("a".repeat(64)).toMatch(/^[0-9a-f]{64}$/);
    expect([
      "source-cad_zip-0123456789abcdef",
      "attempt-download-cad_zip-0123456789abcdef",
      "btc-opencascade-step-glb",
      "1.0.0",
      "cadquery-ocp",
      PYTHON_OCP_PACKAGE_VERSION,
      "1.0",
      "step",
      "glb",
    ].every(isSafeCadConversionIdentifier)).toBe(true);
  });

  it("allows partial publication when the product page fails but the STEP path succeeds", () => {
    expect(groupedPublicationCoverage({
      resources: [
        { key: "product_page", required: false, status: "failed", operationId: "download-product-page", artifactId: null, failure: { category: "http_error", code: "403", message: "Forbidden" } },
        { key: "cad_zip", required: true, status: "downloaded", operationId: "download-cad", artifactId: "artifact-cad", failure: null },
        { key: "product_brief", required: false, status: "failed", operationId: null, artifactId: null, failure: { category: "timeout", code: null, message: "Timed out" } },
      ],
      stepExtracted: true,
      converted: true,
      validated: true,
      mappingsComplete: false,
      cardsComplete: false,
    })).toEqual({
      canPublish: true,
      coverage: "partial",
      unavailableResources: ["product_page", "product_brief"],
      unavailableComponents: ["component-rpi5-broadcom-2712zpkfsb00c1t"],
      unavailableCards: ["verified-required-component-card"],
    });
  });

  it("reuses a successful exact artifact without planning a new reservation", () => {
    expect(planOperationFamily({
      baseOperationId: "download-cad",
      attempts: [{ operationId: "download-cad:retry:2", result: "ok", reusableArtifact: true }],
      occupiedOperationIds: ["download-cad", "download-cad:retry:1", "download-cad:retry:2"],
      remainingAttempts: 0,
    })).toEqual({ action: "reuse", operationId: "download-cad:retry:2", retryNumber: 2 });
  });

  it("rejects traversal paths for every generated STEP payload", () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), (payload) => {
      expect(() => extractStepEntries(storedZip("../board.step", payload), { maxArchiveBytes: 1_000_000, maxTotalBytes: 1_000_000 })).toThrow(/traversal/);
    }), { numRuns: 100 });
  });
});
