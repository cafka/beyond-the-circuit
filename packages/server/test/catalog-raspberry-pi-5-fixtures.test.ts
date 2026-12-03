import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EntityRecordSchema,
  EvidenceRecordSchema,
  IdentificationResultSchema,
  KeyComponentManifestSchema,
  OfficialPublisherDescriptorSchema,
  SourceFindingsSchema,
  TechnicalAttributeSchema,
} from "@btc/shared";
import { describe, expect, it } from "vitest";

const FIXTURE_ROOT = new URL("../../../fixtures/catalog/raspberry-pi-5/", import.meta.url);
const TASK_1_IDENTIFICATION_SHA256 = "57f300435ed9874abd02ed9a24fa751655c43e70f5573503abf0547b9f70b593";

interface FixtureFileRecord {
  readonly path: string;
  readonly role: string;
  readonly sha256: string;
  readonly byte_size: number;
  readonly media_type: string;
  readonly source_scope: string;
}

interface FixtureSet {
  readonly schema_version: string;
  readonly fixture_set_version: string;
  readonly validation_category: string;
  readonly real_retrieval_evidence: boolean;
  readonly first_acceptance_gate_eligible: boolean;
  readonly component_selection: {
    readonly component_id: string;
    readonly function: null;
    readonly face: null;
    readonly position_mm: null;
    readonly height_mm: null;
    readonly official_verification_pending: boolean;
    readonly mapping_omitted: boolean;
  };
  readonly files: readonly FixtureFileRecord[];
}

interface EntityFixture {
  readonly entities: readonly unknown[];
}

interface ExpectedEvidenceFixture {
  readonly validation_category: string;
  readonly real_retrieval_evidence: boolean;
  readonly first_acceptance_gate_eligible: boolean;
  readonly attributes: readonly unknown[];
  readonly evidence_records: readonly unknown[];
  readonly component_mesh_mappings: readonly unknown[];
  readonly educational_cards: readonly unknown[];
}

function readBytes(relativePath: string): Buffer {
  return readFileSync(fileURLToPath(new URL(relativePath, FIXTURE_ROOT)));
}

function loadJson<T>(relativePath: string): T {
  return JSON.parse(readBytes(relativePath).toString("utf8")) as T;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("Raspberry Pi 5 deterministic fixture set", () => {
  it("loads versioned contracts, exact task-1 input, and checksummed simulated artifacts", () => {
    const fixtureSet = loadJson<FixtureSet>("fixture-set.v1.json");

    expect(fixtureSet).toMatchObject({
      schema_version: "1.0",
      fixture_set_version: "1.0.0",
      validation_category: "deterministic_simulated",
      real_retrieval_evidence: false,
      first_acceptance_gate_eligible: false,
    });

    for (const file of fixtureSet.files) {
      const bytes = readBytes(file.path);
      expect(bytes.byteLength, file.path).toBe(file.byte_size);
      expect(sha256(bytes), file.path).toBe(file.sha256);
      expect(file.source_scope.length, file.path).toBeGreaterThan(0);
    }

    const identificationBytes = readBytes("identification-result.v1.json");
    expect(sha256(identificationBytes)).toBe(TASK_1_IDENTIFICATION_SHA256);
    expect(IdentificationResultSchema.parse(JSON.parse(identificationBytes.toString("utf8")))).toMatchObject({
      id: "fff03199-2bf0-4636-af38-b49c3b0e51c0",
      identidad: { fabricante: "Raspberry Pi", modelo_comercial: "Raspberry Pi 5" },
    });

    OfficialPublisherDescriptorSchema.parse(loadJson("official-publisher-descriptor.v1.json"));
    const findings = SourceFindingsSchema.parse(loadJson("official-source-findings.v1.json"));
    const manifest = KeyComponentManifestSchema.parse(loadJson("key-component-manifest.v1.json"));
    const entities = loadJson<EntityFixture>("entities.v1.json").entities.map((entity) => EntityRecordSchema.parse(entity));
    const expected = loadJson<ExpectedEvidenceFixture>("expected-evidence.v1.json");
    expected.attributes.forEach((attribute) => TechnicalAttributeSchema.parse(attribute));
    expected.evidence_records.forEach((evidence) => EvidenceRecordSchema.parse(evidence));

    expect(findings).toMatchObject({ verification: "not_performed" });
    expect(findings.warnings.join(" ")).toMatch(/deterministic simulated/i);
    expect(entities.map((entity) => entity.id)).toContain(manifest.entries[0]?.component_id);
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]).toMatchObject({ required_face: "either", required_evidence_state: "officially_verified" });
    expect(fixtureSet.component_selection).toEqual({
      component_id: manifest.entries[0]?.component_id,
      function: null,
      face: null,
      position_mm: null,
      height_mm: null,
      official_verification_pending: true,
      mapping_omitted: true,
    });
    expect(expected).toMatchObject({
      validation_category: "deterministic_simulated",
      real_retrieval_evidence: false,
      first_acceptance_gate_eligible: false,
      component_mesh_mappings: [],
      educational_cards: [],
    });
    expect(fixtureSet.files.filter(({ role }) => role === "front_local_artifact" || role === "rear_local_artifact")).toHaveLength(2);
  });
});
