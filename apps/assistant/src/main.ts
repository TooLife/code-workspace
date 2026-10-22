#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { cli } from "./cli.ts";

if (Number(process.versions.node.split(".")[0]) !== 24) {
  console.error("CWM 助手首版需要 Node.js 24 LTS。");
  process.exitCode = 1;
} else {
  cli(process.argv.slice(2), fileURLToPath(import.meta.url)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
