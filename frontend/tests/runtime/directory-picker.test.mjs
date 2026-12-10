import test from "node:test";
import assert from "node:assert/strict";
import { directoryPickerCommand } from "../../client/runtime/platform/directory-picker.ts";

test("macOS and Windows both open a native folder dialog", () => {
  const mac = directoryPickerCommand("darwin", "/tmp/work");
  assert.equal(mac.command, "osascript");
  assert.match(mac.args.join("\n"), /choose folder/);
  assert.equal(mac.env.CWM_PICKER_INITIAL, "/tmp/work");

  const windows = directoryPickerCommand("win32", "C:\\work");
  assert.equal(windows.command, "powershell.exe");
  assert.ok(windows.args.includes("-STA"));
  assert.equal(windows.args.includes("-NonInteractive"), false);
  assert.match(windows.args.join("\n"), /FolderBrowserDialog/);
  assert.equal(windows.env.CWM_PICKER_INITIAL, "C:\\work");
});
