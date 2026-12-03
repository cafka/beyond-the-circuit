import { defineConfig } from "vitest/config";

/** Suite de integración con Gemini real. Bloqueada salvo política habilitada (tarea 12.2). */
export default defineConfig({
  test: {
    include: ["test/integracion-real/**/*.test.ts"],
    environment: "node",
    testTimeout: 120_000,
  },
});
