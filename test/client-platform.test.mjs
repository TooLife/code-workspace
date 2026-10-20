import test from "node:test";
import assert from "node:assert/strict";
import { clientWorkspace, toolsForBrowser } from "../apps/web/src/shared/lib/client-platform.ts";

const macFile = "/Users/jason/Documents/code-workspace/cw-demo/cw-demo.code-workspace";

test("a workspace is local only when its directory is inside the account workbench root", () => {
  const root = "/Users/jason/Documents/code-workspace";
  const loaded = clientWorkspace({ kind: "local", filePath: macFile }, root);
  assert.equal(loaded.kind, "local");
  assert.equal(loaded.filePath, macFile);
  const elsewhere = clientWorkspace(
    { kind: "local", filePath: macFile, storedPath: macFile },
    "C:\\Users\\jason-winwin\\Documents\\code-workspaces",
  );
  assert.equal(elsewhere.kind, "virtual");
  assert.equal(elsewhere.filePath, "");
  const windowsFile =
    "C:\\Users\\jason-winwin\\Documents\\code-workspaces\\cw-demo\\cw-demo.code-workspace";
  assert.equal(
    clientWorkspace(
      { kind: "virtual", filePath: "", storedPath: windowsFile },
      "C:\\Users\\jason-winwin\\Documents\\code-workspaces",
    ).kind,
    "local",
  );
  assert.equal(
    clientWorkspace({ kind: "local", filePath: macFile }, "/Users/jason/other").kind,
    "virtual",
  );
});

test("tool commands from the service machine are hidden in a browser on another system", () => {
  const tools = {
    vscode: "/Applications/Visual Studio Code.app",
    cursor: "/Users/jason/.local/bin/cursor",
    codex: "codex",
  };
  const shown = toolsForBrowser(tools, "darwin", "windows");
  assert.equal(shown.vscode, "");
  assert.equal(shown.cursor, "");
  assert.equal(shown.codex, "codex");
  assert.equal(toolsForBrowser(tools, "darwin", "posix").vscode, tools.vscode);
});

test("a workspace without a directory stays virtual", () => {
  assert.equal(
    clientWorkspace({ kind: "virtual", filePath: "" }, "/Users/jason/Documents/code-workspace")
      .kind,
    "virtual",
  );
});
