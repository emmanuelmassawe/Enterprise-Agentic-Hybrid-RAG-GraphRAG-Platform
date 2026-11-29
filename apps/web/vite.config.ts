import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    // Dev only: the browser calls the gateway directly (agent.md §4.7);
    // no Vercel server proxy. Vite dev server is just for local preview.
    port: 5173,
  },
});
