import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    // Keep in sync with DEV_ORIGINS in src/backend/security.ts.
    port: 5180,
    strictPort: true,
  },
});