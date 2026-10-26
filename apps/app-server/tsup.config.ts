import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  platform: "node",
  outDir: "dist",
  sourcemap: true,
  clean: true,
  removeNodeProtocol: false,
  external: ["@napi-rs/keyring"],
});
