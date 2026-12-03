import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

/** Recorrido integral: interfaz en jsdom contra el backend real (Fastify) con proveedores simulados. */
export default defineConfig({
  plugins: [react()],
  test: {
    include: ["test-e2e/**/*.e2e.test.{ts,tsx}"],
    environment: "jsdom",
    setupFiles: ["test/setup.ts"],
    testTimeout: 30_000,
  },
});
