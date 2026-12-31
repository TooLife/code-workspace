import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPrivateFile } from "./private-file.mjs";

import {
  loadWorkbenchSettings,
  saveWorkbenchSettings,
  scanWorkspacePaths,
} from "../../client/runtime/index.ts";

test("global settings persist paths and tool overrides outside the workspace root", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-"));
  const settingsFile = path.join(home, ".code-workspace-manager", "settings.json");
  const value = {
    parentFolder: path.join(home, "workspaces"),
    catalogFile: path.join(home, "catalogs", "repos.yaml"),
    workspaceSources: [path.join(home, "legacy")],
    tools: {
      vscode: "/opt/bin/code",
      cursor: "",
      grokBuild: "",
      grokCli: "",
      idea: "",
      claude: "claude",
      codex: "codex",
      cursorCli: "",
      opencode: "",
    },
  };

  saveWorkbenchSettings(settingsFile, value);

  assert.deepEqual(loadWorkbenchSettings(settingsFile, "/fallback"), value);
  assertPrivateFile(settingsFile);
});

test("external workspace scan accepts arbitrary names and resolves relative folders from the workspace file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-import-"));
  const nested = path.join(root, "legacy", "team-a");
  const repo = path.join(nested, "repo-core");
  fs.mkdirSync(repo, { recursive: true });
  const workspaceFile = path.join(nested, "payment-platform.code-workspace");
  fs.writeFileSync(
    workspaceFile,
    JSON.stringify({
      folders: [{ name: "repo-core", path: "repo-core" }],
      settings: { "codeWorkspace.description": "Imported workspace" },
    }),
  );

  const records = scanWorkspacePaths([path.join(root, "legacy")], 3);

  assert.equal(records.length, 1);
  assert.equal(records[0].slug, "payment-platform");
  assert.equal(records[0].repositories[0].folderPath, repo);
  assert.equal(records[0].repositories[0].pathExists, true);
  assert.equal(records[0].repositories[0].alias, "repo-core");
});
