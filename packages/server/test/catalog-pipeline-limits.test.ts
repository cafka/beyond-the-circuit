import { describe, expect, it } from "vitest";
import { clampLimitsToStore } from "../src/catalog/application/genericCatalogPipeline";

describe("clampLimitsToStore", () => {
  it("never requests more bytes than the artifact store accepts", () => {
    const store = 64 * 1024 * 1024;
    const limits = clampLimitsToStore(store);
    expect(limits.response_bytes).toBeLessThanOrEqual(store);
    expect(limits.decompressed_bytes).toBeLessThanOrEqual(store);
    expect(limits.converter_output_bytes).toBeLessThanOrEqual(store);
  });

  it("keeps the base limits when the store is larger", () => {
    const limits = clampLimitsToStore(1024 * 1024 * 1024);
    expect(limits.decompressed_bytes).toBe(100 * 1024 * 1024);
    expect(limits.converter_output_bytes).toBe(500 * 1024 * 1024);
  });
});
