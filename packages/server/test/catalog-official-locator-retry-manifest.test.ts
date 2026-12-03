import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  BudgetAuthorizationSchema,
  PreflightManifestSchema,
  PreflightReviewRequestSchema,
  PreflightReviewSchema,
} from "@btc/shared";
import { describe, expect, it } from "vitest";
import { calculatePreflightManifestChecksum } from "../src/catalog/application";

const ROOT = resolve(import.meta.dirname, "../../..");
const RUNNER_PATH = resolve(
  ROOT,
  "packages/server/scripts/catalog-official-locator-discovery.ts",
);
const MANIFEST_PATH = resolve(
  ROOT,
  "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-2.candidate.v1.json",
);
const REVIEW_REQUEST_PATH = resolve(
  ROOT,
  "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-2.review-request.v1.json",
);
const REVIEW_PATH = resolve(
  ROOT,
  "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-2.review.v1.json",
);
const AUTHORIZATION_PATH = resolve(
  ROOT,
  "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-2.authorization.v1.json",
);
const PRIOR_RESULT_PATH = resolve(
  ROOT,
  "data/preflight/raspberry-pi-5/task-19.6-official-locator-discovery.retry-1.result.v1.json",
);
const EXACT_RESOURCES = [
  "https://www.raspberrypi.com/products/raspberry-pi-5/",
  "https://www.raspberrypi.com/documentation/computers/raspberry-pi.html",
] as const;

describe("task 19.6 retry-2 discovery proposal", () => {
  it("is checksum-bound, exact, zero-cost, and pending owner approval", async () => {
    const manifest = PreflightManifestSchema.parse(JSON.parse(await readFile(MANIFEST_PATH, "utf8")));
    const reviewRequest = PreflightReviewRequestSchema.parse(
      JSON.parse(await readFile(REVIEW_REQUEST_PATH, "utf8")),
    );

    expect(calculatePreflightManifestChecksum(manifest)).toBe(manifest.manifest_sha256);
    expect(manifest).toMatchObject({
      id: "rpi5-official-locator-discovery-task-19.6-retry-2",
      stage: "discovery_only",
      state: "ready",
      required_attempt_count: 2,
      conservative_totals: [{ amount: 0, currency_or_credit: "USD" }],
      blocking_conditions: [],
    });
    expect(manifest.operations).toEqual(EXACT_RESOURCES.map((exact_resource) => ({
      operation_kind: "documentation_discovery",
      method: "GET",
      exact_resource,
      required_attempts: 1,
      conservative_amount: 0,
      currency_or_credit: "USD",
    })));
    expect(manifest.resources.map((resource) => resource.request_header_profile)).toEqual([
      {
        id: "raspberry-pi-public-html",
        version: "1.0.0",
        sha256: "8e94ec4fea02218970a2a4bca8ad4a8e391643da96b489f9dc9c82235e50d91f",
      },
      {
        id: "raspberry-pi-public-html",
        version: "1.0.0",
        sha256: "8e94ec4fea02218970a2a4bca8ad4a8e391643da96b489f9dc9c82235e50d91f",
      },
    ]);
    expect(reviewRequest).toMatchObject({
      manifest_id: manifest.id,
      manifest_version: manifest.version,
      manifest_sha256: manifest.manifest_sha256,
      status: "pending_user_approval",
      decision: null,
      authorization_fields_to_approve: {
        operation_kinds: ["documentation_discovery"],
        methods: ["GET"],
        exact_resources: EXACT_RESOURCES,
        request_header_profiles: [{
          id: "raspberry-pi-public-html",
          version: "1.0.0",
          sha256: "8e94ec4fea02218970a2a4bca8ad4a8e391643da96b489f9dc9c82235e50d91f",
        }],
        max_attempts: 2,
        max_amounts: [{ amount: 0, currency_or_credit: "USD" }],
      },
    });
  });

  it("binds the approved review and separate authorization to the exact retry-2 scope", async () => {
    const manifest = PreflightManifestSchema.parse(JSON.parse(await readFile(MANIFEST_PATH, "utf8")));
    const review = PreflightReviewSchema.parse(JSON.parse(await readFile(REVIEW_PATH, "utf8")));
    const authorization = BudgetAuthorizationSchema.parse(
      JSON.parse(await readFile(AUTHORIZATION_PATH, "utf8")),
    );

    expect(review).toEqual({
      schema_version: "1.0",
      id: "rpi5-official-locator-discovery-task-19.6-retry-2-review",
      manifest_id: manifest.id,
      manifest_version: manifest.version,
      manifest_sha256: manifest.manifest_sha256,
      decision: "approved",
      reviewed_by: "project-owner",
      reviewed_at: "2026-12-03T20:47:22.805Z",
    });
    expect(authorization).toMatchObject({
      id: "rpi5-official-locator-discovery-task-19.6-retry-2-authorization",
      kind: "real_network",
      state: "active",
      preflight_manifest_id: manifest.id,
      preflight_manifest_version: manifest.version,
      preflight_manifest_sha256: manifest.manifest_sha256,
      reviewed_by_review_id: review.id,
      operation_kinds: ["documentation_discovery"],
      exact_resources: EXACT_RESOURCES,
      adapter_ids_and_versions: ["official-publisher-raspberry-pi@1.0.0"],
      request_header_profiles: [{
        id: "raspberry-pi-public-html",
        version: "1.0.0",
        sha256: "8e94ec4fea02218970a2a4bca8ad4a8e391643da96b489f9dc9c82235e50d91f",
      }],
      official_publishers: ["Raspberry Pi Ltd"],
      official_only: true,
      converter_id_and_version: null,
      allowed_formats: ["text/html"],
      isolation: manifest.isolation,
      limits: manifest.limits,
      max_attempts: 2,
      max_amounts: [{ amount: 0, currency_or_credit: "USD" }],
      valid_from: manifest.valid_from,
      valid_until: manifest.valid_until,
      authorized_by: "project-owner",
    });
    expect(Date.parse(authorization.created_at)).toBeGreaterThan(Date.parse(review.reviewed_at));
    expect(manifest.operations).toHaveLength(authorization.max_attempts);
    expect(manifest.operations.every((operation) => operation.method === "GET")).toBe(true);
  });

  it("keeps the direct runner bound only to retry-2 input and output files", async () => {
    const runner = await readFile(RUNNER_PATH, "utf8");

    expect(runner).not.toContain("task-19.6-official-locator-discovery.retry-1");
    expect(runner).not.toContain("task-19.6-downstream-official-resources.retry-1");
    for (const suffix of [
      "candidate.v1.json",
      "review.v1.json",
      "authorization.v1.json",
      "result.v1.json",
    ]) {
      expect(runner).toContain(`task-19.6-official-locator-discovery.retry-2.${suffix}`);
    }
    expect(runner).toContain(
      "task-19.6-downstream-official-resources.retry-2.candidate.v1.json",
    );
  });

  it("retains the exhausted prior result as a separate immutable record", async () => {
    const prior = JSON.parse(await readFile(PRIOR_RESULT_PATH, "utf8")) as {
      http_results: Array<{ result: string; http_status: number | null; artifact_id: string | null }>;
      reservations: unknown[];
      retrieved_artifacts: unknown[];
      extracted_exact_locators: unknown[];
      blockers: string[];
      conservative_cost: { amount: number; currency_or_credit: string };
    };

    expect(prior.http_results).toHaveLength(2);
    expect(prior.http_results.every((result) =>
      result.result === "access_denied" && result.http_status === 403 && result.artifact_id === null,
    )).toBe(true);
    expect(prior.reservations).toHaveLength(2);
    expect(prior.retrieved_artifacts).toEqual([]);
    expect(prior.extracted_exact_locators).toEqual([]);
    expect(prior.blockers).toContain("EXACT_OFFICIAL_CAD_LOCATOR_UNRESOLVED");
    expect(prior.blockers).not.toContain(expect.stringContaining("NO_OFFICIAL_RESOURCE_FOUND"));
    expect(prior.conservative_cost).toEqual({
      amount: 0,
      currency_or_credit: "USD",
      provider_usage: "not_reported",
      settlement_policy: "retain_zero_reservation",
    });
  });
});
