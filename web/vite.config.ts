import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Backend (Fastify) listens on :4173; /api and /ws are proxied there in dev.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:4173",
        changeOrigin: true,
      },
      "/ws": {
        target: "ws://localhost:4173",
        ws: true,
      },
    },
  },
});
