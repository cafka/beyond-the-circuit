import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import fc from "fast-check";
import {
  BudgetAuthorizationSchema,
  PreflightManifestSchema,
  SourceRecordSchema,
  type SourceCandidate,
} from "@btc/shared";
import { calculateRequestHeaderProfileChecksum, validatePublicHtmlRequestHeaderProfile } from "../src/catalog/infrastructure/retrieval/requestHeaderProfile";
import {
  GROUPED_RESOURCES,
  parseMatchingRequestProfile,
  projectGroupedRetrievalPolicies,
} from "../scripts/catalog-grouped-real-cycle";
import { extractStepEntries, mapVerifiableComponents, normalizeDocumentedFacts, projectGroupedSourceCandidate } from "../src/catalog/application/groupedRealCycleSupport";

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

describe("grouped real-cycle support", () => {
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

  it("projects exact HTML, ZIP, and PDF policies across all five reviewed resources", () => {
    const root = resolve(import.meta.dirname, "../../..");
    const data = resolve(root, "data/preflight/raspberry-pi-5");
    const manifest = PreflightManifestSchema.parse(JSON.parse(readFileSync(
      resolve(data, "task-19.6-grouped-cad-cycle.manifest.v1.json"), "utf8",
    )));
    const authorization = BudgetAuthorizationSchema.parse(JSON.parse(readFileSync(
      resolve(data, "task-19.6-grouped-cad-cycle.authorization.v1.json"), "utf8",
    )));

    const policies = projectGroupedRetrievalPolicies(
      manifest,
      authorization,
      authorizedProfile(),
      GROUPED_RESOURCES,
    );

    expect(policies.map((policy) => ({
      key: policy.key,
      expected: policy.expectedMediaType,
      accepted: policy.acceptedMediaTypes,
      profile: policy.authorizationRequestHeaderProfile?.sha256 ?? null,
    }))).toEqual(GROUPED_RESOURCES.map((resource) => ({
      key: resource.key,
      expected: resource.media,
      accepted: [resource.media],
      profile: authorization.request_header_profiles[0]!.sha256,
    })));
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

  it("rejects traversal paths for every generated STEP payload", () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), (payload) => {
      expect(() => extractStepEntries(storedZip("../board.step", payload), { maxArchiveBytes: 1_000_000, maxTotalBytes: 1_000_000 })).toThrow(/traversal/);
    }), { numRuns: 100 });
  });
});
