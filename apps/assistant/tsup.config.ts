import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  platform: "node",
  target: "node24",
  removeNodeProtocol: false,
  outDir: "dist",
  clean: true,
  sourcemap: true,
  noExternal: ["@code-workspace/runtime", "@code-workspace/contracts", "@code-workspace/core"],
});
