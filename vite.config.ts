import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1" },
  // Loaded from disk, so one large chunk costs no download time.
  build: { chunkSizeWarningLimit: 5000 },
});
