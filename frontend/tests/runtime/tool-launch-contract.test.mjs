import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const compact = (source) => source.replace(/\s+/g, " ");

test("Cursor Agent and Antigravity runtime launch contracts stay clean", () => {
  const launch = compact(
    fs.readFileSync(path.join(frontendDir, "client/runtime/tools/launch.ts"), "utf8"),
  );
  const commands = compact(
    fs.readFileSync(path.join(frontendDir, "client/runtime/tools/commands.ts"), "utf8"),
  );
  assert.doesNotMatch(commands, /Antigravity IDE\.app|antigravity-ide/);
  assert.match(launch, /ide === "cursor-agent" \? \[workingDirectory\]/);
  assert.doesNotMatch(launch, /"--chat"/);
  assert.doesNotMatch(launch, /"cursor-agent": "cursor-agent"/);
});
