/**
 * 本机回环“对讲机”协议处理器（Streamable HTTP MCP JSON-RPC 2.0 + 纯 HTTP 回调）。
 * 仅允许 127.0.0.1 / ::1 回环来源与常量时间 Bearer Token 鉴权，
 * 供子 Agent 在执行中途主动上报 Plan、发起 Decision Gate 阻塞提问或提交结构化交卷结论。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { orchestrationRootDir } from "./store.ts";

export const CALLBACK_MCP_PROTOCOL_VERSION = "2025-03-26";

export const ORCHESTRATION_MCP_TOOLS = [
  {
    name: "cwm_report_plan",
    description:
      "在编码开始前或方案更新时，向 Code Workspace Manager 实时上报本任务实施计划（Markdown），便于开发者在 Workspace 产出聚合页即时审阅与对账。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "计划标题（简洁明确）" },
        markdown: { type: "string", description: "完整 Markdown 格式实施计划" },
        target_files: {
          type: "array",
          items: { type: "string" },
          description: "可选，拟修改或新增的目标文件相对路径列表",
        },
      },
      required: ["title", "markdown"],
    },
  },
  {
    name: "cwm_ask_supervisor",
    description:
      "当遇到需求歧义、产品取舍、架构边界或破坏性确认而无法自行拍板时，向主 Agent 与开发者发起 Decision Gate 阻塞提问并等待答复。",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "需要拍板的具体问题" },
        context: { type: "string", description: "可选，背景事实与已排查信息" },
        options: {
          type: "array",
          items: { type: "string" },
          description: "可选，2~5 个候选方案",
        },
        recommended_option: { type: "string", description: "可选，你推荐的选项" },
        wait_for_answer: {
          type: "boolean",
          description: "默认 true：原地挂起等待主 Agent 或开发者回复后再继续执行",
        },
      },
      required: ["question"],
    },
  },
  {
    name: "cwm_worker_done",
    description:
      "在完成本任务并自测后，向主 Agent 提交结构化交卷摘要（改动概要、验证命令及结果、剩余风险）。",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "本轮交付改动概要" },
        verification_command: { type: "string", description: "可选，已执行的验证/测试命令" },
        verification_passed: { type: "boolean", description: "可选，验证命令是否通过" },
        risks: {
          type: "array",
          items: { type: "string" },
          description: "可选，需提醒主 Agent 或开发者注意的风险/遗留项",
        },
      },
      required: ["summary"],
    },
  },
] as const;

export function isLoopbackAddress(remoteAddress?: string | null): boolean {
  if (!remoteAddress) return false;
  const cleaned = remoteAddress.trim().toLowerCase();
  return (
    cleaned === "127.0.0.1" ||
    cleaned === "::1" ||
    cleaned === "::ffff:127.0.0.1" ||
    cleaned === "localhost"
  );
}

export function verifyCallbackToken(expected: string, provided?: string | null): boolean {
  if (!expected || !provided) return false;
  const trimmed = provided.replace(/^Bearer\s+/i, "").trim();
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(trimmed, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** 为支持 `--mcp-config` 的 CLI（如 Claude Code）生成单次临时 MCP 配置文件（0o600，结束自动清理）。 */
export function writeTempMcpConfigFile(
  home: string,
  dispatchId: string,
  endpointUrl: string,
  callbackToken: string,
): string {
  const dir = path.join(orchestrationRootDir(home), "mcp-tmp");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
  }
  const safeId = dispatchId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  const filePath = path.join(dir, `${safeId}-${Date.now().toString(36)}.json`);
  const payload = {
    mcpServers: {
      cwm_supervisor: {
        type: "http",
        url: endpointUrl,
        headers: {
          Authorization: `Bearer ${callbackToken}`,
        },
      },
    },
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}

export type OrchestrationCallbackHandlers = {
  reportPlan: (args: {
    title: string;
    markdown: string;
    targetFiles?: string[];
  }) => Promise<{ id: string; relPath: string; title: string }>;
  askSupervisor: (args: {
    question: string;
    context?: string;
    options?: string[];
    recommendedOption?: string;
    waitForAnswer?: boolean;
  }) => Promise<{ decisionId: string; status: string; answer?: string; answeredBy?: string }>;
  workerDone: (args: {
    summary: string;
    verificationCommand?: string;
    verificationPassed?: boolean;
    risks?: string[];
  }) => Promise<{ recorded: boolean }>;
};

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function toolResult(text: string, structured: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
    isError,
  };
}

/** 处理单条 MCP JSON-RPC 2.0 请求（供客户端路由挂载）。 */
export async function handleOrchestrationMcpRequest(
  body: unknown,
  handlers: OrchestrationCallbackHandlers,
): Promise<{ statusCode: number; body?: Record<string, unknown> }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { statusCode: 400, body: rpcError(null, -32600, "Invalid JSON-RPC request") };
  }
  const req = body as { id?: unknown; method?: unknown; params?: unknown };
  const id = req.id;
  const method = typeof req.method === "string" ? req.method : "";

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return { statusCode: 202 };
  }
  if (method === "ping") {
    return { statusCode: 200, body: rpcResult(id, {}) };
  }
  if (method === "initialize") {
    return {
      statusCode: 200,
      body: rpcResult(id, {
        protocolVersion: CALLBACK_MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "cwm-supervisor-bridge", version: "1.0.0" },
      }),
    };
  }
  if (method === "tools/list") {
    return {
      statusCode: 200,
      body: rpcResult(id, { tools: ORCHESTRATION_MCP_TOOLS }),
    };
  }
  if (method === "tools/call") {
    const params =
      req.params && typeof req.params === "object" ? (req.params as Record<string, unknown>) : {};
    const name = typeof params.name === "string" ? params.name : "";
    const args =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    try {
      if (name === "cwm_report_plan") {
        const title = String(args.title || "").trim();
        const markdown = String(args.markdown || "").trim();
        if (!title || !markdown) {
          return {
            statusCode: 200,
            body: rpcResult(id, toolResult("缺少必填参数 title 或 markdown", { ok: false }, true)),
          };
        }
        const targetFiles = Array.isArray(args.target_files)
          ? args.target_files.map((item) => String(item).trim()).filter(Boolean)
          : undefined;
        const saved = await handlers.reportPlan({ title, markdown, targetFiles });
        return {
          statusCode: 200,
          body: rpcResult(
            id,
            toolResult(
              `已将计划「${saved.title}」同步至 Workspace 产出聚合页（${saved.relPath}）。`,
              { ok: true, ...saved },
            ),
          ),
        };
      }
      if (name === "cwm_ask_supervisor") {
        const question = String(args.question || "").trim();
        if (!question) {
          return {
            statusCode: 200,
            body: rpcResult(id, toolResult("缺少必填参数 question", { ok: false }, true)),
          };
        }
        const options = Array.isArray(args.options)
          ? args.options.map((item) => String(item).trim()).filter(Boolean)
          : undefined;
        const res = await handlers.askSupervisor({
          question,
          ...(typeof args.context === "string" && args.context.trim()
            ? { context: args.context.trim() }
            : {}),
          ...(options?.length ? { options } : {}),
          ...(typeof args.recommended_option === "string" && args.recommended_option.trim()
            ? { recommendedOption: args.recommended_option.trim() }
            : {}),
          waitForAnswer: args.wait_for_answer !== false,
        });
        const replyText = res.answer
          ? `主控/开发者答复：${res.answer}`
          : res.status === "timed_out"
            ? "等待拍板超时，请按保守策略暂停破坏性改动并在总结中注明待确认问题。"
            : `已提交问题（decisionId=${res.decisionId}，状态=${res.status}）。`;
        return {
          statusCode: 200,
          body: rpcResult(id, toolResult(replyText, { ok: true, ...res })),
        };
      }
      if (name === "cwm_worker_done") {
        const summary = String(args.summary || "").trim();
        if (!summary) {
          return {
            statusCode: 200,
            body: rpcResult(id, toolResult("缺少必填参数 summary", { ok: false }, true)),
          };
        }
        const risks = Array.isArray(args.risks)
          ? args.risks.map((item) => String(item).trim()).filter(Boolean)
          : undefined;
        const res = await handlers.workerDone({
          summary,
          ...(typeof args.verification_command === "string" && args.verification_command.trim()
            ? { verificationCommand: args.verification_command.trim() }
            : {}),
          ...(typeof args.verification_passed === "boolean"
            ? { verificationPassed: args.verification_passed }
            : {}),
          ...(risks?.length ? { risks } : {}),
        });
        return {
          statusCode: 200,
          body: rpcResult(id, toolResult("已记录结构化交卷摘要，感谢反馈。", { ok: true, ...res })),
        };
      }
      return { statusCode: 200, body: rpcError(id, -32601, `Unknown tool: ${name}`) };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        statusCode: 200,
        body: rpcResult(id, toolResult(`调用失败：${msg}`, { ok: false, error: msg }, true)),
      };
    }
  }

  return { statusCode: 200, body: rpcError(id, -32601, `Method not found: ${method}`) };
}
