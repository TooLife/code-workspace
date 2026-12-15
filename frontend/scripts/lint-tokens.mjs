import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../src");
const themePath = path.join(root, "design-system/theme.css");
// Match only valid CSS hex colors (3, 4, 6, or 8 hex digits) and rgb/rgba/hsl/hsla functions.
const color =
  /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F])|\b(?:rgba?|hsla?)\(/;
const clientLayerBypass = /["'][^"']*\.\.\/client\//;
const numberedTokenRe = /(--color-[a-z-]+-\d+)\s*:/g;
const colorVarDefRe = /(--color-[a-z0-9-]+)\s*:/g;
const colorVarUseRe = /var\((--color-[a-z0-9-]+)\)/g;

const colorFailures = [];
const bypassFailures = [];
const numberedTokenFailures = [];
const undefinedVarFailures = [];
const importantFailures = [];
const longNotFailures = [];

const themeText = fs.readFileSync(themePath, "utf8");
const definedColorTokens = new Set();
for (const match of themeText.matchAll(colorVarDefRe)) {
  definedColorTokens.add(match[1]);
}
for (const match of themeText.matchAll(numberedTokenRe)) {
  numberedTokenFailures.push(match[1]);
}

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

    for (const match of text.matchAll(colorVarUseRe)) {
      if (!definedColorTokens.has(match[1])) {
        undefinedVarFailures.push(`${rel}: ${match[1]}`);
      }
    }

    if (entry.name.endsWith(".css")) {
      const lines = text.split("\n");
      lines.forEach((line, idx) => {
        if (line.includes("!important")) {
          importantFailures.push(`${rel}:${idx + 1}`);
        }
      });
      const selectorBlocks = text.match(/[^{}]*:not\([^)]*\)[^{}]*\{/g) || [];
      for (const block of selectorBlocks) {
        const count = (block.match(/:not\(/g) || []).length;
        if (count >= 5) {
          longNotFailures.push(`${rel}: ${count}x :not()`);
        }
      }
    }
  }
}

walk(root);

let failed = false;
if (colorFailures.length) {
  console.error("色值只能写在 design-system：\n" + colorFailures.join("\n"));
  failed = true;
}
if (bypassFailures.length) {
  console.error("禁止浏览器页面直接引用 frontend/client 本机模块：\n" + bypassFailures.join("\n"));
  failed = true;
}
if (numberedTokenFailures.length) {
  console.error(
    `禁止在 design-system/theme.css 中使用流水号色值令牌（发现 ${numberedTokenFailures.length} 个）：\n` +
      numberedTokenFailures.slice(0, 12).join("\n") +
      (numberedTokenFailures.length > 12
        ? `\n... 其余 ${numberedTokenFailures.length - 12} 个`
        : ""),
  );
  failed = true;
}
if (undefinedVarFailures.length) {
  console.error(
    "引用了未在 design-system/theme.css 定义的色值变量：\n" + undefinedVarFailures.join("\n"),
  );
  failed = true;
}
if (importantFailures.length) {
  console.error(
    `禁止在样式表中使用 !important（发现 ${importantFailures.length} 处）：\n` +
      importantFailures.join("\n"),
  );
  failed = true;
}
if (longNotFailures.length) {
  console.error("禁止使用过长的 :not() 覆写链（>= 5 项）：\n" + longNotFailures.join("\n"));
  failed = true;
}
if (failed) process.exit(1);
