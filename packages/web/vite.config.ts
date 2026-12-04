import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // En desarrollo, el frontend llama al backend local; la clave nunca llega al navegador.
    proxy: { "/api": "http://127.0.0.1:3000", "/library-assets": "http://127.0.0.1:3000" },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
