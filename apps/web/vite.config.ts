import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 4173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:46321",
        // Keep the page Host so the API can require Origin to match Host.
        changeOrigin: false,
      },
    },
  },
});
