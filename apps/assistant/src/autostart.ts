import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const xml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** A VBS string literal: the only escape is a doubled quote. */
const vbs = (value: string) => '"' + value.replaceAll('"', '""') + '"';

/**
 * Write the launcher where WSH will read it correctly.
 *
 * wscript decodes a script without a byte-order mark as ANSI, so a profile such as `C:\Users\张三`
 * turns into mojibake and node is never started. UTF-16LE with a BOM is the form it always reads
 * as Unicode, and it is what Windows itself writes for such files.
 */
export function writeWindowsLauncher(file: string, script: string) {
  fs.writeFileSync(file, "\uFEFF" + script, { encoding: "utf16le" });
}

/**
 * The launcher the Windows task runs instead of node itself.
 *
 * A task action of `node.exe` makes Task Scheduler hand the daemon a console, so a terminal window
 * titled with the node path appears at every logon and stays for the process's whole life. wscript is
 * a GUI-subsystem executable, so it shows nothing; window style 0 hides anything node might raise,
 * and waiting (True) keeps the task "running" while the daemon is up, which is what lets the task's
 * RestartOnFailure still apply. The exit code travels back for the same reason: a daemon that dies
 * must look like a failed task, not a completed one.
 */
export function windowsLauncherScript(nodePath: string, entry: string, directory: string): string {
  const quote = (value: string) => '"' + value + '"';
  const command = [quote(nodePath), quote(entry), "serve", "--state-dir", quote(directory)].join(
    " ",
  );
  return [
    "' Starts the Workspace assistant with no console window. Written by cwm-assistant.",
    'Set shell = CreateObject("WScript.Shell")',
    // The state directory, never the package: a live cwd inside the package blocks npm's rename.
    "shell.CurrentDirectory = " + vbs(directory),
    "code = shell.Run(" + vbs(command) + ", 0, True)",
    "WScript.Quit code",
    "",
  ].join("\r\n");
}

/** The task definition: logon trigger, least privilege, and the hidden launcher as its action. */
export function windowsTaskXml(options: {
  user: string;
  launcher: string;
  wscript: string;
}): string {
  return `\uFEFF<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(options.user)}</UserId></LogonTrigger></Triggers><Principals><Principal id="Author"><UserId>${xml(options.user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings><Actions Context="Author"><Exec><Command>${xml(options.wscript)}</Command><Arguments>${xml(vbs(options.launcher))}</Arguments></Exec></Actions></Task>`;
}

/** wscript lives in System32; SystemRoot is the only place Windows guarantees it. */
export function wscriptPath(env: NodeJS.ProcessEnv = process.env): string {
  // Built by hand: path.join on a POSIX host (tests, a source run) would emit mixed separators.
  const systemRoot = (env.SystemRoot || env.windir || "C:\\Windows").replace(/[\\/]+$/, "");
  return systemRoot + "\\System32\\wscript.exe";
}

/** Start the registered user service without spawning a competing daemon. */
export async function startAutostart() {
  if (process.platform === "darwin")
    await execute("launchctl", ["kickstart", `gui/${process.getuid!()}/com.cwm.assistant`]);
  else if (process.platform === "win32")
    await execute("schtasks.exe", ["/Run", "/TN", "CWM Assistant"]);
  else throw new Error("自启动仅支持 Windows 和 macOS");
}

/** Disable future launches without terminating the process handling the request. */
export async function disableAutostart() {
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid!()}/com.cwm.assistant`;
    await execute("launchctl", ["disable", domain]);
    fs.rmSync(path.join(os.homedir(), "Library", "LaunchAgents", "com.cwm.assistant.plist"), {
      force: true,
    });
  } else if (process.platform === "win32") {
    await execute("schtasks.exe", ["/Delete", "/TN", "CWM Assistant", "/F"]);
  } else throw new Error("自启动仅支持 Windows 和 macOS");
}
export async function configureAutostart(enable: boolean, directory: string, entry: string) {
  if (process.platform === "darwin") {
    const file = path.join(os.homedir(), "Library", "LaunchAgents", "com.cwm.assistant.plist");
    const domain = `gui/${process.getuid!()}`;
    try {
      await execute("launchctl", ["bootout", domain + "/com.cwm.assistant"]);
    } catch {}
    if (!enable) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>com.cwm.assistant</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(entry)}</string><string>serve</string></array>
<key>EnvironmentVariables</key><dict><key>CWM_ASSISTANT_HOME</key><string>${xml(directory)}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${xml(path.join(directory, "assistant.log"))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(directory, "assistant.log"))}</string>
</dict></plist>`,
      { mode: 0o600 },
    );
    await execute("launchctl", ["enable", domain + "/com.cwm.assistant"]);
    await execute("launchctl", ["bootstrap", domain, file]);
  } else if (process.platform === "win32") {
    const task = "CWM Assistant";
    if (!enable) {
      await execute("schtasks.exe", ["/Delete", "/TN", task, "/F"]);
      return;
    }
    const user = os.userInfo().username;
    const launcher = path.join(directory, "assistant-start.vbs");
    writeWindowsLauncher(launcher, windowsLauncherScript(process.execPath, entry, directory));
    const file = path.join(directory, "autostart.xml");
    fs.writeFileSync(file, windowsTaskXml({ user, launcher, wscript: wscriptPath() }), {
      encoding: "utf16le",
    });
    await execute("schtasks.exe", ["/Create", "/TN", task, "/XML", file, "/F"]);
    await execute("schtasks.exe", ["/Run", "/TN", task]);
  } else throw new Error("自启动仅支持 Windows 和 macOS");
}
