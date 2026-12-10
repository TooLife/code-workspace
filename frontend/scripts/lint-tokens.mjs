import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../src");
// Match only valid CSS hex colors (3, 4, 6, or 8 hex digits) and rgb/rgba/hsl/hsla functions.
const color =
  /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F])|\b(?:rgba?|hsla?)\(/;
const clientLayerBypass = /["'][^"']*\.\.\/client\//;
const colorFailures = [];
const bypassFailures = [];

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "design-system") continue;
      walk(full);
      continue;
    }
    if (!/\.(tsx|ts|css)$/.test(entry.name)) continue;
    const text = fs.readFileSync(full, "utf8");
    const rel = path.relative(root, full);
    if (color.test(text)) colorFailures.push(rel);
    if (clientLayerBypass.test(text)) bypassFailures.push(rel);
  }
}

walk(root);
if (colorFailures.length) {
  console.error("色值只能写在 design-system：\n" + colorFailures.join("\n"));
  process.exit(1);
}
if (bypassFailures.length) {
  console.error("禁止浏览器页面直接引用 frontend/client 本机模块：\n" + bypassFailures.join("\n"));
  process.exit(1);
}
