import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { directoryPickerCommand } from "../packages/runtime/src/index.ts";
import { buildServer } from "./helpers/server.mjs";
import { attachAssistant } from "./helpers/assistant.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("directory picker uses fixed platform commands and passes initial path without a shell", () => {
  const initialPath = "/Users/test/My Workspaces";
  const mac = directoryPickerCommand("darwin", initialPath);
  const windows = directoryPickerCommand("win32", "C:\\Workspaces");
  const linux = directoryPickerCommand("linux", "/home/test/workspaces");

  assert.equal(mac.command, "osascript");
  assert.equal(mac.shell, false);
  assert.equal(mac.env.CWM_PICKER_INITIAL, initialPath);
  assert.equal(windows.command, "powershell.exe");
  assert.equal(windows.shell, false);
  assert.equal(linux.command, "zenity");
  assert.deepEqual(linux.args.slice(0, 2), ["--file-selection", "--directory"]);
});

test("directory picker API returns an existing selected directory and treats cancel as no content", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-picker-api-"));
  const parent = path.join(root, "managed");
  const selected = path.join(root, "selected");
  fs.mkdirSync(parent);
  fs.mkdirSync(selected);
  let nextSelection = selected;
  const app = await buildServer({
    parent,
    projectRoot,
    settingsFile: path.join(root, "settings.json"),
    auth: false,
    watch: false,
    pickDirectory: async () => nextSelection,
  });

  const assistant = await attachAssistant(app, parent, {
    pickDirectory: async () => nextSelection,
  });
  const success = await assistant.local("POST", "/directories/select", { initialPath: parent });
  assert.equal(success.statusCode, 200);
  assert.equal(success.json().path, selected);

  nextSelection = null;
  const cancelled = await assistant.local("POST", "/directories/select", {});
  assert.equal(cancelled.statusCode, 204);

  const invalid = await assistant.local("POST", "/directories/select", {
    initialPath: "relative/path",
  });
  assert.equal(invalid.statusCode, 400);
  await assistant.app.close();
  await app.close();
});

test("settings UI renders input and select button inside one path picker component", () => {
  const source = fs.readFileSync(
    path.join(projectRoot, "apps", "web", "src", "shared", "ui", "PathPicker.tsx"),
    "utf8",
  );
  assert.match(source, /function PathPicker/);
  assert.match(source, /className="path-picker"[^]*<input[^]*<button[^]*选择目录/);
});
