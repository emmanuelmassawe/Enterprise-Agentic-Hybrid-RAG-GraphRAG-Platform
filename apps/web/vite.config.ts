import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    // Dev only: the browser calls the gateway directly (agent.md §4.7);
    // no Vercel server proxy. Preview requires its exact HTTPS origin in CORS.
    port: 5173,
    host: "0.0.0.0",
    allowedHosts: [".e2b.app"],
  },
});
