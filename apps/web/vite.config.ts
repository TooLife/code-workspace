import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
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
