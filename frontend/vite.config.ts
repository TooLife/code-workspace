import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const host = process.env.VITE_HOST?.trim() || "127.0.0.1";
const localTarget = process.env.VITE_LOCAL_TARGET || "http://127.0.0.1:4317";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host,
    port: 5173,
    allowedHosts: [".local"],
    proxy: {
      "/api": { target: localTarget, changeOrigin: true },
      "/health": { target: localTarget, changeOrigin: true },
      "/local": { target: localTarget, changeOrigin: true },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    include: ["src/**/*.test.{ts,tsx}", "tests/web/**/*.test.{ts,tsx}"],
  },
});
