/**
 * 零外部依赖的跨平台双向 NDJSON JSON-RPC 2.0 over stdio 引擎。
 * 支撑 ACP（Agent Client Protocol）与其它双向 stdio Agent 协议：
 * - Client → Agent 请求（带超时与 ID 关联）与通知；
 * - Agent → Client 反向 RPC 请求（如 `session/request_permission`）与流式通知（`session/update`）；
 * - 跨 macOS / Windows 优雅关闭子进程树（Windows taskkill / POSIX SIGTERM→SIGKILL）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type JsonRpcId = number | string;

type PendingRequest = {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type JsonRpcRequestHandler = (params: unknown) => Promise<unknown> | unknown;
export type JsonRpcNotificationHandler = (method: string, params: unknown) => void;

export type JsonRpcStdioOptions = {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (chunk: string) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void;
};

const MAX_STDERR_CHARS = 16_000;

export function terminateProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid || child.killed) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
      return;
    }
    child.kill("SIGTERM");
    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill("SIGKILL");
        }
      } catch {
        // already exited
      }
    }, 2500);
    forceTimer.unref();
  } catch {
    // ignore process termination races
  }
}

export class JsonRpcStdioTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<JsonRpcId, PendingRequest>();
  private serverHandlers = new Map<string, JsonRpcRequestHandler>();
  private notificationHandlers = new Set<JsonRpcNotificationHandler>();
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private closed = false;

  constructor(private readonly options: JsonRpcStdioOptions) {
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(options.command.trim());
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(needsShell ? { shell: true } : {}),
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      const lines = this.stdoutBuffer.split(/\r?\n/);
      this.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        this.handleLine(line);
      }
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-MAX_STDERR_CHARS);
      this.options.onStderr?.(chunk);
    });

    this.child.on("error", (err) => {
      this.failAllPending(new Error(`启动 Agent 进程失败：${err.message}`));
    });

    this.child.on("exit", (code, signal) => {
      if (this.stdoutBuffer.trim()) {
        this.handleLine(this.stdoutBuffer);
        this.stdoutBuffer = "";
      }
      this.closed = true;
      const tail = this.stderrBuffer.trim();
      const reason =
        code === 0
          ? "Agent 进程已正常退出"
          : `Agent 进程提前退出（code=${code ?? "null"}, signal=${signal ?? "null"}${tail ? ` · ${tail.slice(-300)}` : ""}）`;
      this.failAllPending(new Error(reason));
      this.options.onExit?.({ code, signal, stderr: this.stderrBuffer });
    });
  }

  get isClosed(): boolean {
    return this.closed || this.child.exitCode !== null;
  }

  get stderrText(): string {
    return this.stderrBuffer;
  }

  onServerRequest(method: string, handler: JsonRpcRequestHandler): void {
    this.serverHandlers.set(method, handler);
  }

  onNotification(handler: JsonRpcNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 120_000): Promise<T> {
    if (this.isClosed) {
      return Promise.reject(new Error(`Agent 连接已关闭，无法调用 ${method}`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Agent RPC 请求超时（${method}，${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.writeFrame({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.isClosed) return;
    this.writeFrame({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAllPending(new Error("Agent 会话已主动关闭"));
    try {
      this.child.stdin.end();
    } catch {
      // ignore closed pipe
    }
    if (this.child.exitCode === null) {
      terminateProcessTree(this.child);
    }
  }

  private writeFrame(payload: Record<string, unknown>): void {
    if (this.child.stdin.destroyed || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
    } catch {
      // broken pipe will be reported by exit/error listener
    }
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith("{")) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const hasMethod = typeof msg.method === "string";
    const hasId = msg.id !== undefined && msg.id !== null;

    // 1. Response to a client-initiated request
    if (!hasMethod && hasId) {
      const id = msg.id as JsonRpcId;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: string; code?: number; data?: unknown };
        const detail =
          typeof errObj.data === "string"
            ? errObj.data
            : errObj.data
              ? JSON.stringify(errObj.data).slice(0, 240)
              : "";
        entry.reject(
          new Error(
            `${entry.method} 失败：${errObj.message || `JSON-RPC 错误 ${errObj.code ?? -32000}`}${detail ? `（${detail}）` : ""}`,
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Reverse RPC request from Agent → Client (e.g., session/request_permission)
    if (hasMethod && hasId) {
      const id = msg.id as JsonRpcId;
      const method = String(msg.method);
      const handler = this.serverHandlers.get(method);
      if (!handler) {
        this.writeFrame({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unsupported client method: ${method}` },
        });
        return;
      }
      void Promise.resolve(handler(msg.params))
        .then((result) => {
          this.writeFrame({ jsonrpc: "2.0", id, result: result ?? {} });
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.writeFrame({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message },
          });
        });
      return;
    }

    // 3. Server → Client notification (e.g., session/update)
    if (hasMethod) {
      const method = String(msg.method);
      for (const listener of this.notificationHandlers) {
        try {
          listener(method, msg.params);
        } catch {
          // isolate listener errors
        }
      }
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
