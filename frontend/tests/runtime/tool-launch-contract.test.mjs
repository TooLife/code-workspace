import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const compact = (source) => source.replace(/\s+/g, " ");

test("Grok Build, VS Code, and Antigravity runtime launch contracts stay clean", () => {
  const launch = compact(
    fs.readFileSync(path.join(frontendDir, "client/runtime/tools/launch.ts"), "utf8"),
  );
  const commands = compact(
    fs.readFileSync(path.join(frontendDir, "client/runtime/tools/commands.ts"), "utf8"),
  );
  const contracts = compact(
    fs.readFileSync(path.join(frontendDir, "client/runtime/contracts.ts"), "utf8"),
  );
  const routes = compact(fs.readFileSync(path.join(frontendDir, "client/local-routes.ts"), "utf8"));
  const settings = compact(
    fs.readFileSync(path.join(frontendDir, "src/pages/settings/SettingsPage.tsx"), "utf8"),
  );
  const detail = compact(
    fs.readFileSync(path.join(frontendDir, "src/pages/workbench/WorkspaceDetailPage.tsx"), "utf8"),
  );
  assert.doesNotMatch(commands, /Antigravity IDE\.app|antigravity-ide/);
  assert.match(contracts, /"cursor-agent"/);
  assert.match(commands, /"cursor-agent": "cursor"/);
  assert.match(commands, /"grok-build": "grokBuild"/);
  assert.match(commands, /"grok-cli": "grokCli"/);
  assert.match(commands, /export function detectIdeAvailability/);
  assert.match(
    launch,
    /ide === "codex" \? \["app", workingDirectory\] : grokBuild \? \["--glass", workspaceFile\] : \["--new-window", workspaceFile\]/,
  );
  assert.match(launch, /\["-a", command, "--args", "--glass", workspaceFile\]/);
  assert.doesNotMatch(launch, /"--glass",\s*"--new-window"/);
  assert.doesNotMatch(launch, /--classic/);
  assert.match(launch, /"grok-cli": "grok"/);
  assert.doesNotMatch(launch, /"--chat"/);
  assert.doesNotMatch(launch, /"cursor-agent": "cursor-agent"/);
  assert.match(routes, /resolveToolCommandForIde\(body\.ide, state\.tools\)/);
  assert.match(routes, /toolAvailability: detectIdeAvailability\(state\.tools\)/);
  assert.match(routes, /mount\?\.workspaceFile && fs\.existsSync\(mount\.workspaceFile\)/);
  assert.doesNotMatch(routes, /state\.tools\[body\.ide\]/);
  assert.doesNotMatch(settings, /"cursor-agent"\s*:/);
  assert.match(detail, /id: "cursor-agent", label: "Cursor Agent"/);
  assert.match(detail, /id: "grok-build", label: "Grok Build"/);
  assert.match(detail, /id: "grok-cli", label: "Grok Build 终端"/);
  assert.match(detail, /sortToolsByAvailability/);
});
