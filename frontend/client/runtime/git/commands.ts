import { spawn } from "node:child_process";
import { gitExecution } from "./context.ts";

export class GitCommandError extends Error {
  readonly exitCode: number | null;
  stdout = "";

  constructor(message: string, exitCode: number | null) {
    super(message);
    this.name = "GitCommandError";
    this.exitCode = exitCode;
  }
}

/**
 * Git for Windows still caps paths at MAX_PATH unless told otherwise, and deep Java package
 * trees exceed it. `-c core.longpaths=true` makes git handle the `\\?\` prefix itself, so it works
 * without the machine-wide LongPathsEnabled policy. Harmless elsewhere, but only added on Windows.
 */
export function longPathArgs(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? ["-c", "core.longpaths=true"] : [];
}

/** The git subcommand, skipping the leading -c/-C pairs the callers prepend. */
function commandName(args: string[]) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-c" || arg === "-C") {
      index += 1;
      continue;
    }
    if (!arg.startsWith("-")) return arg;
  }
  return "git";
}

/** Execute Git directly: never interpolate arguments into a shell command. */
export function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; onLog?: (line: string) => void } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const execution = gitExecution.getStore();
    execution?.signal?.throwIfAborted();
    const child = spawn(execution?.executable || "git", [...longPathArgs(), "-C", cwd, ...args], {
      signal: execution?.signal,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    let stdout = "",
      stderr = "",
      pending = "";
    let failure: Error | undefined;
    const stop = (message: string) => {
      if (failure) return;
      failure = new GitCommandError(message, null);
      child.kill("SIGKILL");
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      reject(failure);
    };
    const timer = setTimeout(
      () => stop(`Git 操作超时：${commandName(args)}`),
      options.timeoutMs ?? 120_000,
    );
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (failure) return;
      stdout += chunk;
      if (stdout.length > 1024 * 1024) stop("Git 输出超过限制");
    });
    child.stderr.on("data", (chunk: string) => {
      if (failure) return;
      stderr += chunk;
      pending += chunk;
      const lines = pending.split(/[\r\n]+/);
      pending = lines.pop() ?? "";
      for (const line of lines) if (line) options.onLog?.(line);
      if (stderr.length > 1024 * 1024) stop("Git 输出超过限制");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (pending) options.onLog?.(pending);
      if (failure) return reject(failure);
      if (code !== 0)
        return reject(
          Object.assign(
            new GitCommandError(stderr.trim() || `Git ${args[0]} 失败（退出码 ${code}）`, code),
            { stdout: stdout.trimEnd() },
          ),
        );
      resolve(stdout.trimEnd());
    });
  });
}

/** A missing ref is expected; launch errors and timeouts are not. */
export async function tryGit(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await runGit(cwd, args);
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode !== null) return undefined;
    throw error;
  }
}
