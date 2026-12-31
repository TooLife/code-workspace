import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

export function assertPrivateFile(file) {
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    return;
  }
  // Windows 以 ACL 表达访问权限，mode 不区分组和其他用户。用 SID 避免依赖系统语言。
  const script = `
    $ErrorActionPreference = "Stop"
    $acl = [System.IO.File]::GetAccessControl($env:CWM_TEST_FILE)
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    foreach ($rule in $rules) {
      if ($rule.AccessControlType -eq "Allow" -and ($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::ReadData)) {
        $rule.IdentityReference.Value
      }
    }
  `;
  const readers = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, CWM_TEST_FILE: file },
      encoding: "utf8",
    },
  )
    .trim()
    .split(/\r?\n/);
  assert.ok(readers.some((sid) => sid.startsWith("S-1-")));
  // Everyone、Authenticated Users、内置 Users 和 Guests 不应直接获得文件读取权。
  for (const group of ["S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-32-546"]) {
    assert.ok(!readers.includes(group), `文件向 ${group} 授予了读取权限`);
  }
}
