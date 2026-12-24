import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the API runs separately (npm run dev in backend/). In production the API serves
// the built files itself, so the app always calls its own origin.
const api = process.env.API_URL ?? "http://localhost:4000";

export default defineConfig({
  plugins: [react()],
  server: { proxy: { "/api": api, "/docs": api, "/health": api } },
  build: { outDir: "dist", chunkSizeWarningLimit: 700 },
});
