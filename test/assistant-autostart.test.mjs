import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  windowsLauncherScript,
  windowsTaskXml,
  writeWindowsLauncher,
  wscriptPath,
} from "../apps/assistant/src/autostart.ts";

const node = "C:\\Program Files\\nodejs\\node.exe";
const entry =
  "C:\\Users\\someone\\AppData\\Roaming\\npm\\node_modules\\cwm-assistant\\dist\\main.js";
const directory = "C:\\Users\\someone\\.cwm-assistant";

test("the Windows launcher runs the daemon hidden and waits for it", () => {
  const script = windowsLauncherScript(node, entry, directory);
  // wscript is what the task starts; the daemon itself is a child, so the task sees one process.
  assert.match(script, /Set shell = CreateObject\("WScript\.Shell"\)/);
  // Style 0 is the hidden window: without it the console node inherits is visible.
  assert.match(script, /code = shell\.Run\(/);
  // Waiting keeps the task "running" while the daemon lives, so RestartOnFailure still applies;
  // handing the code back means a crash reads as a failed task rather than a finished one.
  assert.match(script, /code = shell\.Run\(.*, 0, True\)/);
  assert.match(script, /WScript\.Quit code/);
  // cwd must not be the package: a live cwd there blocks npm's rename during an upgrade.
  assert.match(script, /shell\.CurrentDirectory = "C:\\Users\\someone\\\.cwm-assistant"/);
  assert.doesNotMatch(script, /node_modules\\cwm-assistant"\r\n/);
});

test("paths with spaces and quotes survive both the VBS and the task XML", () => {
  const spaced = 'C:\\Program Files\\my "tools"\\node.exe';
  const script = windowsLauncherScript(spaced, entry, directory);
  // VBS only knows doubled quotes; every path stays inside one quoted argument.
  assert.match(script, /"""C:\\Program Files\\my ""tools""\\node\.exe""/);
  const task = windowsTaskXml({
    user: "someone",
    launcher: "C:\\a b\\start.vbs",
    wscript: "C:\\Windows\\System32\\wscript.exe",
  });
  assert.match(task, /<Command>C:\\Windows\\System32\\wscript\.exe<\/Command>/);
  assert.match(task, /<Arguments>&quot;C:\\a b\\start\.vbs&quot;<\/Arguments>/);
});

test("the task starts wscript, logs on as the user, and has no runtime limit", () => {
  const task = windowsTaskXml({
    user: "someone",
    launcher: "C:\\Users\\someone\\.cwm-assistant\\assistant-start.vbs",
    wscript: "C:\\Windows\\System32\\wscript.exe",
  });
  assert.doesNotMatch(task, /node\.exe/);
  assert.match(task, /<LogonTrigger><Enabled>true<\/Enabled>/);
  assert.match(task, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(task, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(task, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  // schtasks rejects the file unless it carries the UTF-16 byte-order mark.
  assert.equal(task.charCodeAt(0), 0xfeff);
});

test("wscript is resolved under SystemRoot with Windows separators", () => {
  assert.equal(wscriptPath({ SystemRoot: "C:\\Windows" }), "C:\\Windows\\System32\\wscript.exe");
  assert.equal(wscriptPath({ SystemRoot: "D:\\Win\\" }), "D:\\Win\\System32\\wscript.exe");
  assert.equal(wscriptPath({ windir: "C:\\WINNT" }), "C:\\WINNT\\System32\\wscript.exe");
  assert.equal(wscriptPath({}), "C:\\Windows\\System32\\wscript.exe");
});

test("the launcher is written as UTF-16 so a non-ASCII profile path still starts", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-launcher-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "assistant-start.vbs");
  const script = windowsLauncherScript(
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Users\\张三\\AppData\\Roaming\\npm\\node_modules\\cwm-assistant\\dist\\main.js",
    "C:\\Users\\张三\\.cwm-assistant",
  );
  writeWindowsLauncher(file, script);
  const bytes = fs.readFileSync(file);
  // WSH reads an unbom'd script as ANSI; without the BOM the Chinese profile path is mojibake.
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(bytes.toString("utf16le").replace(/^\uFEFF/, ""), script);
  assert.match(bytes.toString("utf16le"), /C:\\Users\\张三\\\.cwm-assistant/);
});
