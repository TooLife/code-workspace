import {
  defaultMcpManager,
  isMcpToolReadOnly,
  isSqlMcpTool,
  mcpToolCallRequiresApproval,
  type AgentTool,
} from "../../runtime/index.ts";
import type { ClientState } from "../../state.ts";

/**
 * Discovers enabled local MCP servers and returns strictly read-only AgentTools.
 * SQL tools are protected by lexical write-statement guards so isolated read-only Skills
 * (such as `/hunt`, `/think`, and declarative skills) can safely query schemas & real rows
 * without ever executing INSERT/UPDATE/DELETE/ALTER/DROP.
 */
export async function buildReadonlyMcpTools(options: {
  state: ClientState;
  selectors?: string[];
  maxTools?: number;
  sourceFile?: string;
}): Promise<{ tools: AgentTool[]; serverNames: string[] }> {
  const selectors = options.selectors?.length ? options.selectors : ["mcp:*"];
  const maxTools = options.maxTools ?? 16;
  const enabledServers = (options.state.mcpServers ?? []).filter((s) => s.enabled);
  if (enabledServers.length === 0) {
    return { tools: [], serverNames: [] };
  }

  const wantAll = selectors.includes("mcp:*");
  const allowedIds = new Set(
    selectors.filter((s) => s.startsWith("mcp:") && s !== "mcp:*").map((s) => s.slice(4)),
  );
  const targetServers = enabledServers.filter((s) => wantAll || allowedIds.has(s.id));
  if (targetServers.length === 0) {
    return { tools: [], serverNames: [] };
  }

  const discovered = await defaultMcpManager.discoverEnabledServers(targetServers).catch(() => ({
    tools: [],
  }));
  const tools: AgentTool[] = [];
  const usedServers = new Set<string>();

  for (const { config, tool } of discovered.tools) {
    if (tools.length >= maxTools) break;
    const allowReadonlySql = config.approvalPolicy !== "confirm_all" && isSqlMcpTool(tool);
    if (!isMcpToolReadOnly(tool, config.approvalPolicy) && !allowReadonlySql) continue;
    usedServers.add(config.name);
    tools.push({
      name: tool.qualifiedName,
      description: `[MCP ${config.name} · 只读] ${tool.description}`,
      parameters: tool.inputSchema,
      source: {
        file: options.sourceFile || "frontend/client/skills/shared-tools/readonly-mcp-tools.ts",
        fn: `mcp:${config.id}:${tool.name}`,
      },
      execute: async (args) => {
        if (allowReadonlySql && mcpToolCallRequiresApproval(tool, args, config.approvalPolicy)) {
          return {
            error:
              "隔离只读 Skill 仅允许执行非写入类 SQL 查询，已拦截 INSERT/UPDATE/DELETE/ALTER/DROP 语句。",
          };
        }
        const callRes = await defaultMcpManager.callTool(config, tool.name, args);
        if (callRes.isError) return { error: callRes.text || "MCP 工具返回错误" };
        return {
          server: config.name,
          tool: tool.name,
          text: callRes.text,
          ...(callRes.structuredContent !== undefined
            ? { structured: callRes.structuredContent }
            : {}),
        };
      },
    });
  }

  return { tools, serverNames: [...usedServers] };
}
