import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("repository detail query stays disabled on the repository list route", () => {
  const source = fs.readFileSync(path.join(root, "apps", "web", "src", "App.tsx"), "utf8");
  assert.match(source, /queryKey:\s*\["repository"[^\n]+enabled:\s*Boolean\(id\)/);
  assert.doesNotMatch(source, /`\/repositories\/\$\{id \|\| "none"\}`/);
});
