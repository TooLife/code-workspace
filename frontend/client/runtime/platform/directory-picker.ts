import { spawn } from "node:child_process";
import path from "node:path";

export interface DirectoryPickerCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
  shell: false;
}

export function directoryPickerCommand(
  platform: NodeJS.Platform,
  initialPath: string,
): DirectoryPickerCommand {
  if (platform === "darwin") {
    return {
      command: "osascript",
      args: [
        "-e",
        'set startPath to system attribute "CWM_PICKER_INITIAL"',
        "-e",
        'set selectedFolder to choose folder with prompt "选择工作目录" default location POSIX file startPath',
        "-e",
        "POSIX path of selectedFolder",
      ],
      env: { CWM_PICKER_INITIAL: initialPath },
      shell: false,
    };
  }
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-STA",
        "-Command",
        [
          "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
          "Add-Type -AssemblyName System.Windows.Forms",
          "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
          "$dialog.SelectedPath = $env:CWM_PICKER_INITIAL",
          "if ($dialog.ShowDialog() -eq 'OK') { Write-Output $dialog.SelectedPath } else { exit 1 }",
        ].join("; "),
      ],
      env: { CWM_PICKER_INITIAL: initialPath },
      shell: false,
    };
  }
  return {
    command: "zenity",
    args: ["--file-selection", "--directory", `--filename=${initialPath}${path.sep}`],
    env: {},
    shell: false,
  };
}

export function openDirectoryPicker(initialPath: string): Promise<string | null> {
  const specification = directoryPickerCommand(process.platform, initialPath);
  return new Promise((resolve, reject) => {
    const child = spawn(specification.command, specification.args, {
      shell: specification.shell,
      env: { ...process.env, ...specification.env },
      windowsHide: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      const selected = stdout.trim();
      if (code === 0 && selected) return resolve(path.resolve(selected));
      if (!selected && (code === 1 || code === 130)) return resolve(null);
      reject(new Error(stderr.trim() || "系统目录选择器不可用"));
    });
  });
}
