import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  executeWithBackoffRetry,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  RetryableHttpError,
} from "../ai/retry.ts";
import {
  qualifyMcpToolName,
  type McpCallToolResult,
  type McpServerConfig,
  type McpServerDiscoveryResult,
  type McpToolAnnotations,
  type McpToolDefinition,
} from "./types.ts";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "code-workspace-manager", version: "0.2.0" };
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type McpSession = {
  serverInfo?: { name?: string; version?: string };
  request: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
  notify: (method: string, params?: Record<string, unknown>) => Promise<void>;
  close: () => Promise<void>;
};

export function validateMcpServerConfig(config: McpServerConfig): void {
  if (!config.id || !/^[a-z0-9][a-z0-9_-]{0,48}$/.test(config.id)) {
    throw new Error("MCP Server ID 仅允许小写字母、数字、连字符和下划线（最多 49 字符）");
  }
  if (!config.name?.trim()) {
    throw new Error("请填写 MCP Server 名称");
  }
  if (config.transport === "stdio") {
    if (!config.command?.trim()) {
      throw new Error("stdio 类型 MCP Server 必须填写启动命令（command）");
    }
    if (config.cwd && (!path.isAbsolute(config.cwd) || !fs.existsSync(config.cwd))) {
      throw new Error("MCP Server 工作目录必须是本机存在的绝对路径");
    }
    return;
  }
  if (config.transport === "http") {
    const rawUrl = (config.url || "").trim();
    if (!rawUrl) {
      throw new Error("http 类型 MCP Server 必须填写端点地址（url）");
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("MCP Server URL 格式无效");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("MCP Server URL 仅支持 http:// 或 https://");
    }
    return;
  }
  throw new Error(`不支持的 MCP 传输类型：${String(config.transport)}`);
}

function normalizeTools(config: McpServerConfig, rawResult: unknown): McpToolDefinition[] {
  const toolsList =
    rawResult &&
    typeof rawResult === "object" &&
    Array.isArray((rawResult as { tools?: unknown }).tools)
      ? ((rawResult as { tools: unknown[] }).tools as Array<Record<string, unknown>>)
      : [];
  const out: McpToolDefinition[] = [];
  for (const item of toolsList) {
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) continue;
    const description =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim()
        : `MCP 工具 ${config.name}/${name}`;
    const inputSchema =
      item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)
        ? (item.inputSchema as Record<string, unknown>)
        : { type: "object", properties: {} };
    const rawAnn =
      item.annotations && typeof item.annotations === "object" && !Array.isArray(item.annotations)
        ? (item.annotations as Record<string, unknown>)
        : undefined;
    const annotations: McpToolAnnotations | undefined = rawAnn
      ? {
          ...(typeof rawAnn.title === "string" ? { title: rawAnn.title } : {}),
          ...(typeof rawAnn.readOnlyHint === "boolean"
            ? { readOnlyHint: rawAnn.readOnlyHint }
            : {}),
          ...(typeof rawAnn.destructiveHint === "boolean"
            ? { destructiveHint: rawAnn.destructiveHint }
            : {}),
          ...(typeof rawAnn.idempotentHint === "boolean"
            ? { idempotentHint: rawAnn.idempotentHint }
            : {}),
          ...(typeof rawAnn.openWorldHint === "boolean"
            ? { openWorldHint: rawAnn.openWorldHint }
            : {}),
        }
      : undefined;
    out.push({
      serverId: config.id,
      serverName: config.name,
      name,
      qualifiedName: qualifyMcpToolName(config.id, name),
      description,
      inputSchema,
      ...(annotations ? { annotations } : {}),
    });
  }
  return out;
}

function normalizeCallResult(raw: unknown): McpCallToolResult {
  if (!raw || typeof raw !== "object") {
    return { isError: false, text: String(raw ?? ""), content: [] };
  }
  const obj = raw as {
    isError?: boolean;
    content?: unknown[];
    structuredContent?: unknown;
  };
  const content = Array.isArray(obj.content) ? obj.content : [];
  const textParts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      textParts.push(block);
    } else if (block && typeof block === "object") {
      const rec = block as Record<string, unknown>;
      if (typeof rec.text === "string") textParts.push(rec.text);
      else if (rec.type === "resource" && rec.resource && typeof rec.resource === "object") {
        const resObj = rec.resource as Record<string, unknown>;
        if (typeof resObj.text === "string") textParts.push(resObj.text);
      } else {
        textParts.push(JSON.stringify(rec));
      }
    }
  }
  const text =
    textParts.join("\n").trim() ||
    (obj.structuredContent !== undefined ? JSON.stringify(obj.structuredContent) : "");
  return {
    isError: Boolean(obj.isError),
    text,
    content,
    ...(obj.structuredContent !== undefined ? { structuredContent: obj.structuredContent } : {}),
  };
}

function spawnStdioProcess(config: McpServerConfig): ChildProcessWithoutNullStreams {
  const command = (config.command || "").trim();
  const args = Array.isArray(config.args) ? config.args.map(String) : [];
  const env: NodeJS.ProcessEnv = { ...process.env, ...(config.env ?? {}) };
  const cwd = config.cwd && fs.existsSync(config.cwd) ? config.cwd : undefined;

  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    return spawn(comspec, ["/d", "/s", "/c", command, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  return spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

async function openStdioSession(config: McpServerConfig, timeoutMs: number): Promise<McpSession> {
  const child = spawnStdioProcess(config);
  let nextId = 1;
  let closed = false;
  let stderrTail = "";
  let stdoutBuf = Buffer.alloc(0);

  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (reason: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  const failAll = (reason: Error) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      pending.delete(id);
    }
  };

  const handleMessage = (rawJson: string) => {
    const trimmed = rawJson.trim();
    if (!trimmed) return;
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof parsed.id !== "number") return;
    const entry = pending.get(parsed.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(parsed.id);
    if (parsed.error) {
      entry.reject(
        new Error(parsed.error.message || `MCP JSON-RPC 错误 (${parsed.error.code ?? -1})`),
      );
      return;
    }
    entry.resolve(parsed.result);
  };

  const drainBuffer = () => {
    while (stdoutBuf.length > 0) {
      // Support Content-Length framed messages if a server emits LSP-style framing
      const headerPeek = stdoutBuf.subarray(0, Math.min(64, stdoutBuf.length)).toString("utf8");
      if (/^Content-Length:\s*\d+/i.test(headerPeek)) {
        const sepIdx = stdoutBuf.indexOf("\r\n\r\n");
        const sepLen = sepIdx >= 0 ? 4 : 2;
        const altSepIdx = sepIdx >= 0 ? sepIdx : stdoutBuf.indexOf("\n\n");
        if (altSepIdx < 0) return;
        const headerText = stdoutBuf.subarray(0, altSepIdx).toString("utf8");
        const lenMatch = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!lenMatch) {
          stdoutBuf = stdoutBuf.subarray(altSepIdx + sepLen);
          continue;
        }
        const bodyLen = Number(lenMatch[1]);
        const bodyStart = altSepIdx + sepLen;
        if (stdoutBuf.length < bodyStart + bodyLen) return;
        const payload = stdoutBuf.subarray(bodyStart, bodyStart + bodyLen).toString("utf8");
        stdoutBuf = stdoutBuf.subarray(bodyStart + bodyLen);
        handleMessage(payload);
        continue;
      }

      // Standard MCP stdio newline-delimited JSON
      const nl = stdoutBuf.indexOf(0x0a);
      if (nl < 0) return;
      const line = stdoutBuf.subarray(0, nl).toString("utf8");
      stdoutBuf = stdoutBuf.subarray(nl + 1);
      handleMessage(line);
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    if (stdoutBuf.length > MAX_BUFFER_BYTES) {
      stdoutBuf = stdoutBuf.subarray(stdoutBuf.length - MAX_BUFFER_BYTES);
    }
    drainBuffer();
  });

  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  child.once("error", (err) => {
    closed = true;
    failAll(new Error(`启动 MCP 进程失败：${err.message}`));
  });

  child.once("close", (code, signal) => {
    closed = true;
    const detail = stderrTail.trim() ? `（${stderrTail.trim().slice(-240)}）` : "";
    failAll(
      new Error(`MCP 进程已退出（code=${code ?? "null"}, signal=${signal ?? "none"}）${detail}`),
    );
  });

  const request = (
    method: string,
    params?: Record<string, unknown>,
    reqTimeoutMs = timeoutMs,
  ): Promise<unknown> => {
    if (closed || child.killed) {
      return Promise.reject(new Error("MCP 进程连接已关闭"));
    }
    const id = nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params ? { params } : {}),
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求 ${method} 超时（${reqTimeoutMs}ms）`));
      }, reqTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(payload + "\n", (err) => {
        if (!err) return;
        const entry = pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          pending.delete(id);
          reject(new Error(`写入 MCP stdin 失败：${err.message}`));
        }
      });
    });
  };

  const notify = async (method: string, params?: Record<string, unknown>) => {
    if (closed || child.killed) return;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    });
    await new Promise<void>((resolve) => {
      child.stdin.write(payload + "\n", () => resolve());
    });
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    failAll(new Error("MCP 会话已关闭"));
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  };

  try {
    const initResult = (await request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
      timeoutMs,
    )) as { serverInfo?: { name?: string; version?: string } } | undefined;
    await notify("notifications/initialized");
    return {
      serverInfo: initResult?.serverInfo,
      request,
      notify,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function parseSseJsonRpc(body: string, expectedId: number): JsonRpcResponse | null {
  let fallback: JsonRpcResponse | null = null;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      if (parsed.id === expectedId) return parsed;
      if ("result" in parsed || "error" in parsed) fallback = parsed;
    } catch {
      // ignore non-json comments/pings
    }
  }
  return fallback;
}

async function openHttpSession(config: McpServerConfig, timeoutMs: number): Promise<McpSession> {
  const url = (config.url || "").trim();
  let nextId = 1;
  let sessionId = "";

  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(config.headers ?? {}),
  };

  const postJsonRpc = async (
    payload: Record<string, unknown>,
    reqTimeoutMs: number,
    expectResponse: boolean,
  ): Promise<JsonRpcResponse | null> => {
    const attemptRequest = async (): Promise<JsonRpcResponse | null> => {
      const headers: Record<string, string> = { ...baseHeaders };
      if (sessionId) headers["Mcp-Session-Id"] = sessionId;
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(reqTimeoutMs),
      });
      const nextSession = response.headers.get("mcp-session-id");
      if (nextSession) sessionId = nextSession;
      if (!response.ok) {
        const errText = (await response.text().catch(() => "")).slice(0, 300);
        const msg = `MCP HTTP 请求失败（HTTP ${response.status}）${errText ? `：${errText}` : ""}`;
        if (isRetryableHttpStatus(response.status)) {
          throw new RetryableHttpError(
            msg,
            response.status,
            parseRetryAfterMs(response.headers.get("retry-after")),
          );
        }
        throw new Error(msg);
      }
      if (!expectResponse || response.status === 202 || response.status === 204) {
        return null;
      }
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const rawText = await response.text();
      if (!rawText.trim()) return null;
      if (contentType.includes("text/event-stream")) {
        return parseSseJsonRpc(rawText, Number(payload.id));
      }
      return JSON.parse(rawText) as JsonRpcResponse;
    };

    const isIdempotentRpc = payload.method === "initialize" || payload.method === "tools/list";
    if (!isIdempotentRpc) {
      return await attemptRequest();
    }
    const { value } = await executeWithBackoffRetry(() => attemptRequest(), {
      maxRetries: 2,
      baseDelayMs: 250,
      deadlineMs: Date.now() + reqTimeoutMs,
    });
    return value;
  };

  const request = async (
    method: string,
    params?: Record<string, unknown>,
    reqTimeoutMs = timeoutMs,
  ): Promise<unknown> => {
    const id = nextId++;
    const res = await postJsonRpc(
      {
        jsonrpc: "2.0",
        id,
        method,
        ...(params ? { params } : {}),
      },
      reqTimeoutMs,
      true,
    );
    if (!res) throw new Error(`MCP 服务端未返回 ${method} 响应`);
    if (res.error) {
      throw new Error(res.error.message || `MCP JSON-RPC 错误 (${res.error.code ?? -1})`);
    }
    return res.result;
  };

  const notify = async (method: string, params?: Record<string, unknown>) => {
    try {
      await postJsonRpc(
        {
          jsonrpc: "2.0",
          method,
          ...(params ? { params } : {}),
        },
        Math.min(timeoutMs, 8_000),
        false,
      );
    } catch {
      // Some stateless HTTP MCP servers reject notifications; keep handshake resilient
    }
  };

  const close = async () => {
    if (!sessionId) return;
    try {
      await fetch(url, {
        method: "DELETE",
        headers: { ...baseHeaders, "Mcp-Session-Id": sessionId },
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // ignore close errors
    }
    sessionId = "";
  };

  const initResult = (await request(
    "initialize",
    {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    },
    timeoutMs,
  )) as { serverInfo?: { name?: string; version?: string } } | undefined;
  await notify("notifications/initialized");

  return {
    serverInfo: initResult?.serverInfo,
    request,
    notify,
    close,
  };
}

async function openMcpSession(config: McpServerConfig, timeoutMs: number): Promise<McpSession> {
  validateMcpServerConfig(config);
  if (config.transport === "stdio") return openStdioSession(config, timeoutMs);
  return openHttpSession(config, timeoutMs);
}

/**
 * Connects to a local or HTTP MCP server, completes initialize handshake, lists tools,
 * and tears down cleanly.
 */
export async function discoverMcpServerTools(
  config: McpServerConfig,
): Promise<McpServerDiscoveryResult> {
  const started = Date.now();
  const timeoutMs =
    config.timeoutMs && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
  let session: McpSession | null = null;
  try {
    session = await openMcpSession(config, timeoutMs);
    const listResult = await session.request("tools/list", {}, timeoutMs);
    const tools = normalizeTools(config, listResult);
    return {
      serverId: config.id,
      serverName: config.name,
      ok: true,
      ...(session.serverInfo ? { serverInfo: session.serverInfo } : {}),
      tools,
      latencyMs: Math.max(1, Date.now() - started),
      checkedAt: new Date().toISOString(),
    };
  } catch (failure) {
    return {
      serverId: config.id,
      serverName: config.name,
      ok: false,
      tools: [],
      latencyMs: Math.max(1, Date.now() - started),
      checkedAt: new Date().toISOString(),
      error: failure instanceof Error ? failure.message : "MCP 连接失败",
    };
  } finally {
    await session?.close();
  }
}

/**
 * Executes a single MCP tool call against the target server with timeout and cleanup.
 */
export async function invokeMcpServerTool(
  config: McpServerConfig,
  toolName: string,
  args: Record<string, unknown>,
  options?: { timeoutMs?: number },
): Promise<McpCallToolResult> {
  const timeoutMs =
    options?.timeoutMs ||
    (config.timeoutMs && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS);
  let session: McpSession | null = null;
  try {
    session = await openMcpSession(config, timeoutMs);
    const raw = await session.request(
      "tools/call",
      {
        name: toolName,
        arguments: args,
      },
      timeoutMs,
    );
    return normalizeCallResult(raw);
  } finally {
    await session?.close();
  }
}

type DiscoveryCacheEntry = {
  fingerprint: string;
  expiresAt: number;
  result: McpServerDiscoveryResult;
};

const DISCOVERY_CACHE_TTL_MS = 60_000;

/**
 * Per-client MCP registry/cache that isolates failures across servers and
 * keeps Context Usage & chat tool assembly fast without leaving orphan child processes.
 */
export class McpClientManager {
  private readonly cache = new Map<string, DiscoveryCacheEntry>();

  private fingerprint(config: McpServerConfig): string {
    return JSON.stringify({
      id: config.id,
      name: config.name,
      enabled: config.enabled,
      transport: config.transport,
      command: config.command,
      args: config.args,
      env: config.env,
      cwd: config.cwd,
      url: config.url,
      headers: config.headers,
      approvalPolicy: config.approvalPolicy,
      timeoutMs: config.timeoutMs,
    });
  }

  invalidate(serverId?: string): void {
    if (serverId) this.cache.delete(serverId);
    else this.cache.clear();
  }

  getCachedStatus(config: McpServerConfig): McpServerDiscoveryResult | null {
    const entry = this.cache.get(config.id);
    if (!entry) return null;
    if (entry.fingerprint !== this.fingerprint(config)) return null;
    return entry.result;
  }

  async discoverServer(
    config: McpServerConfig,
    options?: { forceRefresh?: boolean },
  ): Promise<McpServerDiscoveryResult> {
    const fp = this.fingerprint(config);
    const existing = this.cache.get(config.id);
    if (
      !options?.forceRefresh &&
      existing &&
      existing.fingerprint === fp &&
      existing.expiresAt > Date.now()
    ) {
      return existing.result;
    }
    const result = await discoverMcpServerTools(config);
    this.cache.set(config.id, {
      fingerprint: fp,
      expiresAt: Date.now() + (result.ok ? DISCOVERY_CACHE_TTL_MS : 15_000),
      result,
    });
    return result;
  }

  async discoverEnabledServers(
    servers: McpServerConfig[],
    options?: { forceRefresh?: boolean },
  ): Promise<{
    statuses: McpServerDiscoveryResult[];
    tools: Array<{ config: McpServerConfig; tool: McpToolDefinition }>;
  }> {
    const enabled = servers.filter((server) => server.enabled);
    if (!enabled.length) return { statuses: [], tools: [] };
    const statuses = await Promise.all(
      enabled.map((config) => this.discoverServer(config, options)),
    );
    const tools: Array<{ config: McpServerConfig; tool: McpToolDefinition }> = [];
    for (let idx = 0; idx < enabled.length; idx += 1) {
      const config = enabled[idx];
      const status = statuses[idx];
      if (!status?.ok) continue;
      for (const tool of status.tools) {
        tools.push({ config, tool });
      }
    }
    return { statuses, tools };
  }

  async callTool(
    config: McpServerConfig,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpCallToolResult> {
    return invokeMcpServerTool(config, toolName, args);
  }
}

export const defaultMcpManager = new McpClientManager();
