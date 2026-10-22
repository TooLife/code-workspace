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
    const file = path.join(directory, "autostart.xml");
    fs.writeFileSync(
      file,
      `\uFEFF<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(user)}</UserId></LogonTrigger></Triggers><Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings><Actions Context="Author"><Exec><Command>${xml(process.execPath)}</Command><Arguments>&quot;${xml(entry)}&quot; serve --state-dir &quot;${xml(directory)}&quot;</Arguments></Exec></Actions></Task>`,
      { encoding: "utf16le" },
    );
    await execute("schtasks.exe", ["/Create", "/TN", task, "/XML", file, "/F"]);
    await execute("schtasks.exe", ["/Run", "/TN", task]);
  } else throw new Error("自启动仅支持 Windows 和 macOS");
}
