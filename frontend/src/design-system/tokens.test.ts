import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tokens } from "./tokens.ts";

function toCamel(kebab: string): string {
  return kebab.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

describe("design-system dual-source token parity", () => {
  it("keeps theme.css and tokens.ts 1:1 synchronized", () => {
    const cssPath = path.resolve(import.meta.dirname, "theme.css");
    const css = fs.readFileSync(cssPath, "utf8");
    const cssTokens = new Map<string, string>();
    for (const match of css.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      cssTokens.set(toCamel(match[1]), match[2].trim());
    }
    const tsEntries = Object.entries(tokens);
    expect(cssTokens.size).toBe(tsEntries.length);
    for (const [key, value] of tsEntries) {
      expect(cssTokens.get(key)).toBe(value);
    }
    for (const [key, value] of cssTokens.entries()) {
      expect((tokens as Record<string, string>)[key]).toBe(value);
    }
  });
});
