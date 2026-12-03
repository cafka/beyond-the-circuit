import { defineConfig } from "vitest/config";

/** Focused deterministic catalog checks; exhaustive property suites stay deferred. */
export default defineConfig({
  test: {
    include: ["test/catalog*.test.ts"],
    exclude: ["test/**/*.property.test.ts", "node_modules/**"],
    environment: "node",
  },
});
