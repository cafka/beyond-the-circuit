import { defineConfig } from "vitest/config";

/** Focused deterministic catalog checks; exhaustive property suites stay deferred. */
export default defineConfig({
  test: {
    include: [
      "test/catalog-package-commands.test.ts",
      "test/catalog-real-e2e-preflight.test.ts",
      "test/deterministic-support.test.ts",
      "test/catalog-analysis-orchestrator.test.ts",
      "test/catalog-artifact-lifecycle.test.ts",
      "test/catalog-documentation-planner.test.ts",
      "test/catalog-http-resource-retriever.test.ts",
      "test/catalog-cad-geometry-source-selector.integration.test.ts",
      "test/catalog-viewer-projection.integration.test.ts",
      "test/catalog-routes.integration.test.ts",
      "test/catalog-startup.test.ts",
      "test/catalog-raspberry-pi-5-fixtures.test.ts",
    ],
    exclude: [
      "test/**/*.property.test.ts",
      "test/integracion-real/**",
      "node_modules/**",
    ],
    environment: "node",
  },
});
