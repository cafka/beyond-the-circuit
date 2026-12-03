import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

/** Focused deterministic catalog UI checks; exhaustive property suites stay deferred. */
export default defineConfig({
  plugins: [react()],
  test: {
    include: [
      "test/catalog*.test.{ts,tsx}",
      "test/three-js-viewer.test.tsx",
    ],
    exclude: ["test/**/*.property.test.{ts,tsx}", "node_modules/**"],
    environment: "jsdom",
    setupFiles: ["test/setup.ts"],
  },
});
