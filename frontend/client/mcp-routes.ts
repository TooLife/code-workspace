import type { FastifyInstance } from "fastify";
import {
  defaultMcpManager,
  getMcpToolApprovalMode,
  isMcpToolReadOnly,
  isSensitiveConfigKey,
  mcpToolCallRequiresApproval,
  sanitizeMcpServerForPublic,
  validateMcpServerConfig,
  type ChatActionProposal,
  type ChatAgentTool,
  type McpApprovalPolicy,
  type McpClientManager,
  type McpServerConfig,
  type McpToolDefinition,
} from "./runtime/index.ts";
import { readState, stateDirectory, writeState, type ClientState } from "./state.ts";

const DIRECT_MCP_TOOL_CAP = 16;

function mergeRecordSecrets(
  incoming: Record<string, string> | undefined,
  existing: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!incoming) return existing && Object.keys(existing).length ? { ...existing } : undefined;
  const merged: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(incoming)) {
    const key = rawKey.trim();
    if (!key) continue;
    const val = String(rawVal ?? "");
    if (!val && isSensitiveConfigKey(key) && existing?.[key]) {
      merged[key] = existing[key];
    } else {
      merged[key] = val;
    }
  }
  return Object.keys(merged).length ? merged : undefined;
}

export function normalizeIncomingMcpServer(
  raw: Partial<McpServerConfig>,
  existing?: McpServerConfig,
): McpServerConfig {
  const id = String(raw.id || existing?.id || "").trim();
  const name = String(raw.name ?? existing?.name ?? "").trim();
  const transport = raw.transport === "http" ? "http" : "stdio";
  const enabled = raw.enabled === undefined ? (existing?.enabled ?? true) : Boolean(raw.enabled);
  const approvalPolicy: McpApprovalPolicy =
    raw.approvalPolicy === "confirm_all" ||
    raw.approvalPolicy === "auto_readonly" ||
    raw.approvalPolicy === "always_confirm_writes"
      ? raw.approvalPolicy
      : (existing?.approvalPolicy ?? "always_confirm_writes");
  const timeoutMs =
    typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
      ? Math.min(120_000, Math.max(1_000, Math.round(raw.timeoutMs)))
      : existing?.timeoutMs;

  const url = transport === "http" ? String(raw.url ?? existing?.url ?? "").trim() : undefined;
  const urlChanged = Boolean(existing?.url && url && existing.url !== url);

  const normalized: McpServerConfig = {
    id,
    name,
    enabled,
    transport,
    approvalPolicy,
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(transport === "stdio"
      ? {
          command: String(raw.command ?? existing?.command ?? "").trim(),
          args: Array.isArray(raw.args)
            ? raw.args.map((item) => String(item)).filter((item) => item.length > 0)
            : (existing?.args ?? []),
          ...(raw.cwd !== undefined
            ? raw.cwd.trim()
              ? { cwd: raw.cwd.trim() }
              : {}
            : existing?.cwd
              ? { cwd: existing.cwd }
              : {}),
          env: mergeRecordSecrets(raw.env, existing?.env),
        }
      : {
          url,
          headers: mergeRecordSecrets(raw.headers, urlChanged ? undefined : existing?.headers),
        }),
  };

  validateMcpServerConfig(normalized);
  return normalized;
}

function toChatAgentTool(
  config: McpServerConfig,
  tool: McpToolDefinition,
  manager: McpClientManager,
): ChatAgentTool {
  const approvalMode = getMcpToolApprovalMode(tool, config.approvalPolicy);
  const readTag =
    approvalMode === "auto"
      ? "只读"
      : approvalMode === "sql_write_only"
        ? "查询直执，INSERT/UPDATE/DELETE/ALTER/DROP 需确认"
        : "需确认写操作";
  const buildApprovalProposal = (args: Record<string, unknown>): ChatActionProposal => ({
    intent: "call_mcp_tool",
    title: `调用 MCP 工具 ${tool.serverName} / ${tool.name}`,
    payload: {
      server_id: config.id,
      server_name: config.name,
      tool_name: tool.name,
      qualified_name: tool.qualifiedName,
      arguments: args,
    },
    preview: {
      server_id: config.id,
      server_name: config.name,
      transport: config.transport,
      tool_name: tool.name,
      description: tool.description,
      arguments: args,
    },
  });
  return {
    name: tool.qualifiedName,
    label: `${tool.serverName} · ${tool.annotations?.title || tool.name}`,
    category: `MCP · ${tool.serverName}`,
    kind: "mcp",
    serverName: tool.serverName,
    actionMeta: {
      intent: "call_mcp_tool",
      risk: approvalMode === "auto" ? "normal" : "external",
      defaultOutputKey: "text",
      outputFields: ["text", "structured", "server_name", "tool_name"],
    },
    description: `[MCP ${tool.serverName} · ${readTag}] ${tool.description}`,
    parameters: tool.inputSchema,
    ...(approvalMode !== "auto"
      ? {
          prepareApproval: (args: Record<string, unknown>) => {
            if (!mcpToolCallRequiresApproval(tool, args, config.approvalPolicy)) {
              return null;
            }
            return {
              summary: `已挂起等待确认调用 MCP 工具 ${tool.serverName}/${tool.name}`,
              proposal: buildApprovalProposal(args),
            };
          },
        }
      : {}),
    execute: async (args) => {
      if (mcpToolCallRequiresApproval(tool, args, config.approvalPolicy)) {
        const proposal = buildApprovalProposal(args);
        return {
          summary: `已生成调用 MCP 工具 ${tool.serverName}/${tool.name} 的确认卡片`,
          data: {
            status: "proposal_ready",
            note: "该 MCP 工具可能修改外部状态，已生成确认卡片等待用户核对后执行。",
            proposal,
          },
          proposal,
        };
      }

      const result = await manager.callTool(config, tool.name, args);
      if (result.isError) {
        throw new Error(result.text || `MCP 工具 ${tool.name} 返回错误`);
      }
      const preview = result.text.replace(/\s+/g, " ").trim().slice(0, 120);
      return {
        summary: preview
          ? `MCP ${tool.serverName}/${tool.name}：${preview}`
          : `已完成 MCP ${tool.serverName}/${tool.name}`,
        data: {
          server: config.name,
          tool: tool.name,
          text: result.text,
          ...(result.structuredContent !== undefined
            ? { structured: result.structuredContent }
            : {}),
        },
      };
    },
  };
}

/**
 * Discovers enabled local MCP servers and exposes them as ChatAgentTools.
 * When total MCP tools exceed DIRECT_MCP_TOOL_CAP, keeps the first cap directly exposed
 * and adds a lightweight `mcp_search_tools` lookup tool to prevent tool-schema bloat.
 */
export async function buildMcpChatTools(
  state: ClientState,
  manager: McpClientManager = defaultMcpManager,
): Promise<ChatAgentTool[]> {
  const servers = state.mcpServers ?? [];
  if (!servers.some((item) => item.enabled)) return [];

  const discovered = await manager.discoverEnabledServers(servers);
  if (!discovered.tools.length) return [];

  const direct = discovered.tools
    .slice(0, DIRECT_MCP_TOOL_CAP)
    .map(({ config, tool }) => toChatAgentTool(config, tool, manager));

  if (discovered.tools.length <= DIRECT_MCP_TOOL_CAP) return direct;

  const catalogEntries = discovered.tools.map(({ config, tool }) => ({
    server_id: config.id,
    server_name: config.name,
    tool_name: tool.name,
    qualified_name: tool.qualifiedName,
    read_only: isMcpToolReadOnly(tool, config.approvalPolicy),
    description: tool.description.slice(0, 180),
  }));

  const searchTool: ChatAgentTool = {
    name: "mcp_search_tools",
    label: "检索已挂载 MCP 工具",
    category: "MCP",
    kind: "mcp",
    serverName: "MCP Catalog",
    description: `当前本机已挂载 ${discovered.tools.length} 个 MCP 工具（前 ${DIRECT_MCP_TOOL_CAP} 个已直接暴露）。按关键词检索完整 MCP 工具目录与参数 Schema。`,
    parameters: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "按服务器名、工具名或说明过滤" },
      },
    },
    execute: async (args) => {
      const kw = String(args.keyword || "")
        .trim()
        .toLowerCase();
      const matched = discovered.tools
        .filter(({ config, tool }) =>
          kw
            ? `${config.id} ${config.name} ${tool.name} ${tool.description}`
                .toLowerCase()
                .includes(kw)
            : true,
        )
        .slice(0, 20)
        .map(({ config, tool }) => ({
          server_id: config.id,
          server_name: config.name,
          tool_name: tool.name,
          qualified_name: tool.qualifiedName,
          read_only: isMcpToolReadOnly(tool, config.approvalPolicy),
          description: tool.description,
          input_schema: tool.inputSchema,
        }));
      return {
        summary: `检索到 ${matched.length}/${catalogEntries.length} 个 MCP 工具`,
        data: { total: catalogEntries.length, items: matched },
      };
    },
  };

  return [...direct, searchTool];
}

export function registerMcpRoutes(
  app: FastifyInstance,
  home = stateDirectory(),
  manager: McpClientManager = defaultMcpManager,
) {
  const load = () => readState(home);
  const save = (state: ClientState) => writeState(state, home);

  app.get("/local/mcp/servers", async () => {
    const state = load();
    const servers = state.mcpServers ?? [];
    const items = servers.map((server) => {
      const cached = manager.getCachedStatus(server);
      return {
        ...sanitizeMcpServerForPublic(server),
        status: cached
          ? {
              ok: cached.ok,
              toolCount: cached.tools.length,
              tools: cached.tools.map((t) => ({
                name: t.name,
                qualifiedName: t.qualifiedName,
                description: t.description,
                readOnly: isMcpToolReadOnly(t, server.approvalPolicy),
                approvalMode: getMcpToolApprovalMode(t, server.approvalPolicy),
              })),
              latencyMs: cached.latencyMs,
              checkedAt: cached.checkedAt,
              ...(cached.serverInfo ? { serverInfo: cached.serverInfo } : {}),
              ...(cached.error ? { error: cached.error } : {}),
            }
          : null,
      };
    });
    return { items };
  });

  app.put("/local/mcp/servers/:id", async (request) => {
    const id = (request.params as { id: string }).id.trim();
    const body = (request.body ?? {}) as Partial<McpServerConfig>;
    const state = load();
    const list = [...(state.mcpServers ?? [])];
    const idx = list.findIndex((item) => item.id === id);
    const existing = idx >= 0 ? list[idx] : undefined;
    const normalized = normalizeIncomingMcpServer({ ...body, id }, existing);
    if (idx >= 0) list[idx] = normalized;
    else list.push(normalized);
    state.mcpServers = list;
    save(state);
    manager.invalidate(id);
    return { server: sanitizeMcpServerForPublic(normalized) };
  });

  app.delete("/local/mcp/servers/:id", async (request, reply) => {
    const id = (request.params as { id: string }).id.trim();
    const state = load();
    const list = state.mcpServers ?? [];
    const next = list.filter((item) => item.id !== id);
    if (next.length === list.length) {
      return reply
        .code(404)
        .send({ code: "MCP_SERVER_NOT_FOUND", message: `未找到 MCP 服务器：${id}` });
    }
    state.mcpServers = next;
    save(state);
    manager.invalidate(id);
    return reply.code(204).send();
  });

  app.post("/local/mcp/servers/:id/test", async (request, reply) => {
    const id = (request.params as { id: string }).id.trim();
    const state = load();
    const server = (state.mcpServers ?? []).find((item) => item.id === id);
    if (!server) {
      return reply
        .code(404)
        .send({ code: "MCP_SERVER_NOT_FOUND", message: `未找到 MCP 服务器：${id}` });
    }
    const result = await manager.discoverServer(server, { forceRefresh: true });
    return {
      ok: result.ok,
      serverId: result.serverId,
      serverName: result.serverName,
      ...(result.serverInfo ? { serverInfo: result.serverInfo } : {}),
      toolCount: result.tools.length,
      tools: result.tools.map((t) => ({
        name: t.name,
        qualifiedName: t.qualifiedName,
        description: t.description,
        readOnly: isMcpToolReadOnly(t, server.approvalPolicy),
        approvalMode: getMcpToolApprovalMode(t, server.approvalPolicy),
      })),
      latencyMs: result.latencyMs,
      checkedAt: result.checkedAt,
      ...(result.error ? { error: result.error } : {}),
    };
  });
}
