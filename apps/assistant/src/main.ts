#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { cli } from "./cli.ts";

// Node 24 LTS is the supported target, but anything at or above the engine floor works:
// the assistant only needs built-in fetch, AbortSignal.timeout and readline/promises.
if (Number(process.versions.node.split(".")[0]) < 22) {
  console.error("CWM 助手需要 Node.js 22 或更高版本（推荐 24 LTS）。");
  process.exitCode = 1;
} else {
  cli(process.argv.slice(2), fileURLToPath(import.meta.url)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
