import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // La suite de integración real está separada y nunca corre con `npm test`.
    exclude: ["test/integracion-real/**", "node_modules/**"],
    environment: "node",
  },
});
