#!/usr/bin/env node
import { fileURLToPath } from "node:url";

// Node 24 LTS is the supported target. 22.13 is the floor because the bundle reaches
// `node:sqlite` without a flag only from that release on.
//
// The import of cli.ts is dynamic on purpose: ESM hoists static imports, so a top-level
// `import "./cli.ts"` would load node:sqlite before this check could run and fail with
// ERR_UNKNOWN_BUILTIN_MODULE instead of the message below.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error("Workspace 助手需要 Node.js 22.13 或更高版本（推荐 24 LTS）。");
  process.exitCode = 1;
} else {
  const { cli } = await import("./cli.ts");
  cli(process.argv.slice(2), fileURLToPath(import.meta.url)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
