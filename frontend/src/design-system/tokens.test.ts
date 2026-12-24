import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { darkTokens, tokens } from "./tokens.ts";

function toCamel(kebab: string): string {
  return kebab.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function parseBlockTokens(css: string, selector: string): Map<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockMatch = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!blockMatch) {
    throw new Error(`Missing CSS token block: ${selector}`);
  }
  const map = new Map<string, string>();
  for (const match of blockMatch[1].matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(toCamel(match[1]), match[2].trim());
  }
  return map;
}

describe("design-system dual-source token parity", () => {
  it("keeps light and dark blocks in theme.css 1:1 synchronized with tokens.ts", () => {
    const cssPath = path.resolve(import.meta.dirname, "theme.css");
    const css = fs.readFileSync(cssPath, "utf8");

    const lightCssTokens = parseBlockTokens(css, ":root");
    const darkCssTokens = parseBlockTokens(css, ':root[data-theme="dark"]');

    const lightTsEntries = Object.entries(tokens);
    expect(lightCssTokens.size).toBe(lightTsEntries.length);
    for (const [key, value] of lightTsEntries) {
      expect(lightCssTokens.get(key)).toBe(value);
    }
    for (const [key, value] of lightCssTokens.entries()) {
      expect((tokens as Record<string, string>)[key]).toBe(value);
    }

    const darkTsEntries = Object.entries(darkTokens);
    expect(darkCssTokens.size).toBe(darkTsEntries.length);
    expect(darkCssTokens.size).toBe(lightCssTokens.size);
    for (const [key, value] of darkTsEntries) {
      expect(darkCssTokens.get(key)).toBe(value);
    }
    for (const [key, value] of darkCssTokens.entries()) {
      expect((darkTokens as Record<string, string>)[key]).toBe(value);
    }
  });
});
