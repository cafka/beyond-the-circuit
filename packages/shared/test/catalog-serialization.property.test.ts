import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CATALOG_OPERATIONS_SCHEMA_VERSION,
  CATALOG_SCHEMA_VERSION,
} from "../src";
import {
  catalogContractFamiliesArbitrary,
  type ContractCase,
} from "./catalog-contract-arbitraries";

const APPLICABILITY_KEYS = [
  "manufacturer",
  "family",
  "commercial_model",
  "physical_variant",
  "sku",
  "pcb_revision",
  "software_identifier",
  "valid_from",
  "valid_to",
] as const;

type JsonObject = Record<string, unknown>;

type LocatedValue = Readonly<{
  path: string;
  value: unknown;
}>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function valueAtPath(value: unknown, path: string): unknown {
  if (path === "$") return value;
  const segments = path
    .slice(2)
    .split(".")
    .filter(Boolean);
  let current: unknown = value;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      current = current[Number(segment)];
    } else if (isObject(current)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function collectLocatedValues(
  value: unknown,
  predicate: (key: string, child: unknown) => boolean,
  path = "$",
  output: LocatedValue[] = [],
): LocatedValue[] {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      const childPath = `${path}.${index}`;
      if (predicate(String(index), child)) output.push({ path: childPath, value: child });
      collectLocatedValues(child, predicate, childPath, output);
    });
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${path}.${key}`;
      if (predicate(key, child)) output.push({ path: childPath, value: child });
      collectLocatedValues(child, predicate, childPath, output);
    }
  }
  return output;
}

function assertRoundTrip(contractCase: ContractCase): void {
  const parsed = contractCase.schema.parse(contractCase.value) as JsonObject;
  expect(parsed.schema_version, `${contractCase.contract} must be schema-versioned`).toBeDefined();
  expect(
    [CATALOG_SCHEMA_VERSION, CATALOG_OPERATIONS_SCHEMA_VERSION],
    `${contractCase.contract} must use a supported schema version`,
  ).toContain(parsed.schema_version);

  const serialized = JSON.stringify(parsed);
  const jsonValue: unknown = JSON.parse(serialized);
  const reparsed = contractCase.schema.parse(jsonValue);
  expect(reparsed, `${contractCase.contract} must survive its matching JSON/schema round trip`).toEqual(parsed);

  const explicitUnknowns = collectLocatedValues(parsed, (_key, child) => child === null);
  for (const unknown of explicitUnknowns) {
    expect(
      valueAtPath(jsonValue, unknown.path),
      `${contractCase.contract} must preserve explicit null at ${unknown.path}`,
    ).toBeNull();
  }

  const applicabilityScopes = collectLocatedValues(
    parsed,
    (key, child) =>
      (key === "applicability" || key === "required_source_scope") &&
      isObject(child) &&
      APPLICABILITY_KEYS.every((scopeKey) => Object.hasOwn(child, scopeKey)),
  );
  for (const locatedScope of applicabilityScopes) {
    const serializedScope = valueAtPath(jsonValue, locatedScope.path);
    expect(
      serializedScope,
      `${contractCase.contract} must preserve applicability at ${locatedScope.path}`,
    ).toEqual(locatedScope.value);
    expect(Object.keys(serializedScope as JsonObject).sort()).toEqual([...APPLICABILITY_KEYS].sort());
  }
}

describe("Feature: board-documentation-3d-catalog, Property 1: Contract serialization round trip", () => {
  it("round-trips every public/persisted contract family with explicit unknowns and applicability", () => {
    // **Validates: Requirements 3.1, 3.8, 4.3**
    fc.assert(
      fc.property(catalogContractFamiliesArbitrary, (contractCases) => {
        expect(new Set(contractCases.map(({ family }) => family)).size).toBeGreaterThanOrEqual(20);
        expect(
          contractCases.some(({ value }) => collectLocatedValues(value, (_key, child) => child === null).length > 0),
        ).toBe(true);
        expect(
          contractCases.some(({ value }) =>
            collectLocatedValues(
              value,
              (key, child) =>
                (key === "applicability" || key === "required_source_scope") && isObject(child),
            ).length > 0,
          ),
        ).toBe(true);

        for (const contractCase of contractCases) assertRoundTrip(contractCase);
      }),
      { numRuns: 100 },
    );
  });
});
