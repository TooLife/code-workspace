import { isForeignAbsolutePath } from "@code-workspace/runtime";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function git(args: string[], cwd?: string): Promise<string> {
  const command = cwd ? ["-C", cwd, ...args] : args;
  return new Promise((resolve, reject) =>
    execFile(
      "git",
      command,
      {
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdout, stderr) =>
        error
          ? reject(new Error(String(stderr || error.message).trim()))
          : resolve(String(stdout).trim()),
    ),
  );
}

function cloneable(value: string) {
  if (!value || /[\s\x00-\x1f\x7f]/.test(value)) return false;
  if (path.isAbsolute(value) && fs.existsSync(value)) return true;
  if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^/].+/.test(value) && !value.includes("::")) return true;
  try {
    const url = new URL(value);
    return (
      ["https:", "ssh:"].includes(url.protocol) &&
      Boolean(url.hostname) &&
      url.pathname.length > 1 &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "ssh:" || !url.username)
    );
  } catch {
    return false;
  }
}

/** Use the configured directory, or clone the remote into the workbench cache. */
export async function ensureRepositorySource(
  parent: string,
  repo: { id: string; alias: string; path?: string | null; remoteUrl?: string | null },
  log: (line: string) => void,
): Promise<string> {
  const local = String(repo.path || "").trim();
  if (local && !isForeignAbsolutePath(local) && fs.existsSync(local)) return local;
  const remote = String(repo.remoteUrl || "").trim();
  if (!cloneable(remote) || !/^[A-Za-z0-9._-]+$/.test(repo.id))
    throw new Error(repo.alias + " 没有可用的本地来源或远程地址");
  const cache = path.join(parent, ".workbench", "remote-sources", repo.id);
  if (fs.existsSync(path.join(cache, ".git"))) {
    if ((await git(["remote", "get-url", "origin"], cache)) !== remote)
      throw new Error(
        repo.alias + " 的本机缓存来源与共享远端配置不同，请先在本机核对缓存，不会复用其他来源",
      );
    log("拉取远程：" + repo.alias);
    await git(["fetch", "origin", "--prune"], cache);
  } else {
    if (fs.existsSync(cache)) throw new Error(repo.alias + " 的远程缓存目录已存在且不是 Git 仓库");
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    log("从远程克隆：" + repo.alias);
    try {
      await git(["clone", "--", remote, cache]);
    } catch (error) {
      fs.rmSync(cache, { recursive: true, force: true });
      throw error;
    }
  }
  if (await git(["branch", "--show-current"], cache)) await git(["checkout", "--detach"], cache);
  return cache;
}
