/**
 * @module runtime/ai/chat-agent
 * @description 主对话 AI Agent 核心引擎（基于 `StateGraph` 的 ReAct 循环 + Tool-level HITL 审批中断/断点续跑 + 多重工程护栏）。
 *
 * 在 `runtime/ai/` 架构中的定位：
 * - 整个客户端主对话（`/local/agent/sessions/:id/turns` 与 `/local/agent/sessions/:id/resume`）的核心推理调度器；
 * - 串联了 `state-graph.ts`、`llm-client.ts`、`doom-loop.ts`、`schema-validator.ts`、`retry.ts`、`wire-helpers.ts` 与 `flight-recorder.ts`。
 *
 * 状态机拓扑（`CHAT_AGENT_GRAPH_ID = "chat-agent-loop"`）：
 * ```text
 *   GRAPH_START
 *       │
 *       ▼
 *   [planner] ──(finalize: 无 toolCalls 或达到强制收口条件)──▶ GRAPH_END
 *       │
 *   (execute_tools: 模型请求调用 1..N 个工具)
 *       ▼
 *   [execute_tools] ──(planner: 全部工具已直接完成，无 HITL 待批项)──▶ [planner]
 *       │
 *   (await_approval: 存在命中 tool.prepareApproval() 的工具)
 *       ▼
 *   ══ interruptBefore("apply_approval") ══▶ 原子刷盘检查点并返回 status: "interrupted"
 *       │  （用户确认/改参/取消卡片后，经 /resume 注入 approvalResolutions 唤醒同一 threadId）
 *       ▼
 *   [apply_approval] ──(wait_more: 并行多卡仍有未审批项)──▶ 再次命中 interruptBefore 暂停
 *       │
 *   (planner: 所有待批工具的真实观测均已回填至对应 tool_call_id)
 *       ▼
 *   [planner]（基于真实观测继续多步推理）
 * ```
 *
 * 覆盖的核心踩坑台账护栏（详见 `docs/agent-pitfalls.md`）：
 * - `[P-01]`：`serializeToolOutput()` 将超 `28_000` 字符的工具结果包装为合法 JSON 截断结构并附筛选收敛提示；
 * - `[P-06]`：单轮工具扇出上限 `MAX_TOOL_CALLS_PER_ROUND = 8`（超限回填 `{ skipped: true }` 维持协议对称）与最大 `30` 轮强制摘工具总结；
 * - `[P-07]`：推理模型只吐思考链/空正文时，有确认卡片则回填标准引导文案，无卡片则自动追加一次无工具兜底合成；
 * - `[P-10]`：区分「终态写操作确认卡片（`propose_*`）」与「推理中途需回填观测的 HITL 审批卡片（`prepareApproval`）」；
 * - `[P-19]`：调用工具前统一按 JSON Schema 强校验入参并拦截脏参数；
 * - `[P-20]`：LLM 网关 `408/429/5xx` 自动退避重试并写入透视台护栏；
 * - `[P-21]`：跨轮 `DoomLoopDetector` 检测重复调用/连续报错/空查打转，快照随 Checkpointer 持久化；
 * - `[P-22]`：接入 `StateGraph` + `LazyInterruptFileCheckpointer`，支持多步 SQL 连续断点、跨重启恢复、用户改参感知与并行多卡分步审批。
 */
import { randomUUID } from "node:crypto";
import {
  foldMessagesImagesForPersistence,
  hydrateFoldedMessages,
  type ChatAttachmentMeta,
  type HydratedImageAttachment,
} from "./attachments.ts";
import { CHAT_HISTORY_WINDOW } from "./context-usage.ts";
import { DoomLoopDetector, type DoomLoopSnapshot } from "./doom-loop.ts";
import type { AgentXRaySource, FlightRecorder } from "./flight-recorder.ts";
import {
  extractChatMessageText,
  streamChatCompletion,
  VisionNotSupportedError,
  type AiSettings,
  type ChatImageDetail,
  type ChatMessage,
  type ChatMessageContent,
  type ChatToolCall,
} from "./llm-client.ts";
import type { RetryContext } from "./retry.ts";
import { formatSchemaValidationError, validateToolArgsAgainstSchema } from "./schema-validator.ts";
import {
  GRAPH_END,
  GRAPH_START,
  MemoryCheckpointer,
  StateGraph,
  type GraphCheckpointer,
} from "./state-graph.ts";
import {
  assistantToolMessage,
  emitLlmWireRequest,
  emitLlmWireResponse,
  parseToolArguments,
  safeJsonStringify,
  toToolSchemas,
} from "./wire-helpers.ts";

/**
 * 动作确认卡片支持的全部写操作与外部工具意图枚举。
 * 所有会改变后端数据库、本机磁盘或外部系统的操作都必须收口到以下受控意图，经前端可编辑卡片由用户确认执行（对应 `[P-10]`）。
 */
export type ChatActionIntent =
  | "task_plan"
  | "create_requirement"
  | "create_workspace"
  | "schedule_requirement"
  | "create_repository"
  | "delete_requirement"
  | "delete_workspace"
  | "update_requirement"
  | "update_workspace"
  | "update_release"
  | "update_repository"
  | "save_repo_summary"
  | "save_push_plan"
  | "open_workspace_tool"
  | "dispatch_workers"
  | "archive_release"
  | "send_notification"
  | "manage_repository_group"
  | "call_mcp_tool"
  | "upsert_mcp_server"
  | "system_upgrade"
  | "configure_user"
  | "create_handoff"
  | "send_team_reminder"
  | "start_deploy_watch"
  | "system_control";

/**
 * 客户端实时 UI 效果协议：工具直接生效或动作卡片执行完毕后，推送给前端 Effect Bus 实时刷新状态。
 */
export type ClientUiEffect =
  | {
      type: "set_theme";
      theme: "light" | "dark" | "system";
      message?: string;
    }
  | {
      type: "navigate";
      to: string;
      message?: string;
    }
  | {
      type: "team_mode_changed";
      enabled: boolean;
      originChanged?: boolean;
      memberChanged?: boolean;
      member?: string;
      displayName?: string;
      effectiveApiOrigin?: string;
      message?: string;
    }
  | {
      type: "invalidate_queries";
      queryKeys: string[];
      message?: string;
    };

/**
 * Sub-Agent 子层级隔离步骤的结构化元信息（主对话仅渲染紧凑产物卡片，点击后按 `run_id` 或 `batch_id` 在右侧抽屉按需查看完整执行过程）。
 */
export type ChatSubAgentMeta = {
  /** 子 Agent 来源：内置隔离 Skill、仓级分析 Sub-Agent 或外部 CLI/ACP Worker。 */
  source: "skill" | "repo_worker" | "cli_worker";
  /** 唯一子任务标识（Skill Job ID / Agent ID / Orchestration Dispatch ID）。 */
  sub_agent_id: string;
  /** 关联本机 FlightRecorder 的 runId，供右侧独立抽屉按需加载完整子执行时间线。 */
  run_id?: string;
  /** 外部 Worker 专属：关联的编排批次 ID 与单任务 dispatchId。 */
  batch_id?: string;
  dispatch_id?: string;
  /** 引擎或 Skill 标识（如 `"claude"` / `"codex"` / `"repo-summary"` / `"staging-review"`）。 */
  engine: string;
  /** 可选，作用目标（仓库别名或 Workspace slug）。 */
  target?: string;
  /** 聚合统计摘要（主对话卡片只显示计数与进度，不平铺内部明细）。 */
  stats: {
    tool_calls: number;
    rounds?: number;
    sub_workers?: number;
    files_changed?: number;
    plan_completed?: number;
    plan_total?: number;
  };
  /** 1~2 行提炼后的最终产物摘要（完整报告与 Diff 在独立抽屉查看）。 */
  artifact_preview?: string;
};

/**
 * 面向聊天界面步骤时间线（`ChatStepTimeline`）渲染的单步执行状态对象。
 */
export type ChatAgentStep = {
  /** 回合内唯一递增步骤 ID（形如 `step-1`、`step-2`、`sub-agent-1`）。 */
  id: string;
  /** 步骤类别：`"thinking"`（模型思考）、`"tool"`（内置研发工具）、`"mcp"`（外部 MCP 服务工具）、`"sub_agent"`（隔离执行的子 Agent 聚合产物）。 */
  kind: "thinking" | "tool" | "mcp" | "sub_agent";
  /** 面向用户展示的主标题（如 `"意图分析与规划"`、工具中文标签或 `"Sub-Agent · 仓库画像"`）。 */
  title: string;
  /** 副标题（思考步骤为模型名，内置工具为业务分类，MCP 工具为 Server 名称，Sub-Agent 为引擎/目标）。 */
  subtitle: string;
  /** 可选，底层工具名称（MCP 工具已剥离 `mcp__<server>__` 前缀）。 */
  tool_name?: string;
  /** 可选，仅 MCP 工具携带，标识所属 MCP Server 名。 */
  server_name?: string;
  /** 步骤执行耗时（毫秒）。 */
  duration_ms: number;
  /** 当前执行状态。 */
  status: "running" | "completed" | "error";
  /** 折叠态单行摘要文案。 */
  summary: string;
  /** 展开态详细内容（思考链文本截断至 8000 字符，工具入参/出参 JSON 截断至 4000 字符）。 */
  detail: string;
  /** 可选，仅 `kind === "sub_agent"` 时携带，驱动独立子层级卡片与右侧详情抽屉。 */
  sub_agent?: ChatSubAgentMeta;
};

/**
 * 由 `propose_*` 工具或 `prepareApproval` 钩子产出的动作确认卡片提案。
 */
export type ChatActionProposal = {
  /** 目标动作意图，决定前端渲染哪套可编辑表单以及后端 `agent-action-executor.ts` 的执行路径。 */
  intent: ChatActionIntent;
  /** 卡片标题。 */
  title: string;
  /** 提交执行时的实际参数负载（用户可在卡片 UI 上二次编辑修改）。 */
  payload: Record<string, unknown>;
  /** 面向用户审阅的只读预览信息（风险警告、受影响对象、以及 HITL 检查点绑定字段 `checkpoint_thread_id` 等）。 */
  preview: Record<string, unknown>;
  /** 可选，仅在低风险自主执行直通时附带，由上层落库后立即同步回执终态。 */
  initialStatus?: "succeeded" | "partial_failed" | "failed";
  /** 可选，低风险自主执行直通产生的真实执行结果。 */
  initialResult?: Record<string, unknown>;
  /** 可选，低风险自主执行失败或部分失败时的错误说明。 */
  initialErrorMessage?: string;
};

/**
 * 代码级安全护栏：判定某动作提案是否允许在主对话 ReAct 循环内免人工确认直接自主执行（方案 A）。
 *
 * 仅允许低风险、可逆的前置准备或只读调研类操作自主直通：
 * - `create_requirement`（建需求，可取消恢复）
 * - `create_workspace`（要求已配置本机根目录 `!preview.missing_root`）
 * - `dispatch_workers`（严格仅限全部子任务均为 `permission_mode === "plan"` 只读调研档位）
 * - `open_workspace_tool`（打开本机工具）
 * - `start_deploy_watch`（只读启动构建部署追踪）
 *
 * 所有高危、破坏性、不可逆、改码或外发动作（`delete_*`、`archive_release`、`send_*`、`create_handoff`、
 * 含 `edit`/`auto` 的 `dispatch_workers`、`call_mcp_tool`、`upsert_mcp_server`、`system_control` 等）
 * 一律返回 `false`，任何模型参数都无法绕过人工确认卡片。
 */
export function isAutonomousActionAllowed(proposal: ChatActionProposal): boolean {
  if (proposal.intent === "create_requirement") return true;
  if (proposal.intent === "create_workspace") {
    return !Boolean(proposal.preview?.missing_root);
  }
  if (proposal.intent === "dispatch_workers") {
    const workers = Array.isArray(proposal.payload?.workers)
      ? (proposal.payload.workers as Array<Record<string, unknown>>)
      : [];
    return (
      workers.length > 0 &&
      workers.every((w) => w && typeof w === "object" && w.permission_mode === "plan")
    );
  }
  if (proposal.intent === "open_workspace_tool") return true;
  if (proposal.intent === "start_deploy_watch") return true;
  return false;
}

/**
 * `ChatAgentTool.prepareApproval()` 返回的 HITL 工具级审批请求。
 */
export type ChatToolApprovalRequest = {
  /** 显示在步骤条上的一句话暂停说明（如 `"等待用户确认执行 SQL 查询"`）。 */
  summary: string;
  /** 待展示给用户核对与执行的确认卡片提案（引擎会自动向 `proposal.preview` 注入检查点绑定信息）。 */
  proposal: ChatActionProposal;
};

/**
 * 常规工具调用 `ChatAgentTool.execute()` 的标准返回值。
 */
export type ChatAgentToolResult = {
  /** 面向前端步骤条的简短结果摘要。 */
  summary: string;
  /** 回注给 LLM 的结构化观测数据（经 `serializeToolOutput()` 保护后作为 `role: "tool"` 消息内容）。 */
  data: unknown;
  /** 可选，若该工具为 `propose_*` 写提案工具，在此附带终态确认卡片提案（不触发 HITL 中断）。 */
  proposal?: ChatActionProposal;
  /** 可选，工具直接生效后需推送给前端实时执行的 UI 效果列表（如切主题、刷新团队模式、局部刷新查询）。 */
  uiEffects?: ClientUiEffect[];
};

/**
 * 写操作 / 外部工具参与通用任务计划编排（`propose_task_plan`）的自描述元信息。
 * 彻底消除手工维护的白名单与硬编码绑定分支：工具自身声明意图、风险级别与标准输出字段。
 */
export type ToolActionMeta = {
  /** 该工具生成的确认卡片动作意图。 */
  intent: Exclude<ChatActionIntent, "task_plan">;
  /** 风险级别：normal 可随计划连续执行；destructive / external 执行前暂停确认。 */
  risk: "normal" | "destructive" | "external";
  /** 简写引用 `"$task:t1"` 时默认提取的输出字段（默认 `"id"`）。 */
  defaultOutputKey?: string;
  /** 该动作执行成功后会写入 `result` 的主要输出字段（供 Planner 编写 `"$task:t1.<field>"`）。 */
  outputFields: string[];
  /** 是否在暂停确认前重新调用本工具刷新实时预览（如归档影响、群通知正文与过期状态）。 */
  refreshPreviewBeforeConfirm?: boolean;
};

/**
 * 主对话 Agent 可挂载的工具统一抽象（同时涵盖内置只读查询、写提案工具、Skill 元工具与外部 MCP 桥接工具）。
 */
export type ChatAgentTool = {
  /** 工具唯一调用名（供 LLM Function Calling 引用）。 */
  name: string;
  /** 面向用户步骤条展示的中文友好名称。 */
  label: string;
  /** 业务分类标签（如 `"Requirements"`、`"Workspaces"`、`"Skills"`、`"MCP"`）。 */
  category: string;
  /** 可选，显式标明是内置工具还是外部 MCP 工具。 */
  kind?: "tool" | "mcp";
  /** 可选，仅 `kind === "mcp"` 时标识所属 MCP Server 名称。 */
  serverName?: string;
  /** 可选，声明该写工具参与 `propose_task_plan` 通用动态编排的元信息。 */
  actionMeta?: ToolActionMeta;
  /** 面向 LLM 的详细功能说明与使用约束。 */
  description: string;
  /** 工具入参的 JSON Schema 定义（发送给网关并驱动 `[P-19]` 前置校验）。 */
  parameters: Record<string, unknown>;
  /**
   * 可选的 Tool-level HITL 审批中断钩子（对应 `[P-22]`）：
   * - 当针对当前 `args` 返回非空 `ChatToolApprovalRequest` 时，`StateGraph` 会通过 `interruptBefore("apply_approval")` 暂停，
   *   将完整对话上下文、预算与死循环快照持久化至 Checkpointer，并向前端推送确认卡片；
   * - 待用户在卡片上点击确认（甚至编辑参数）或取消后，恢复路由将真实结果回填至对应 `tool_call_id` 并从精确断点继续多步推理；
   * - 返回 `null` 时表示当前参数允许免审批直通，随即继续调用 `execute(args)`。
   */
  prepareApproval?: (
    args: Record<string, unknown>,
  ) => ChatToolApprovalRequest | null | Promise<ChatToolApprovalRequest | null>;
  /** 实际工具执行函数（调用前已确保通过 JSON 解析与 JSON Schema 校验）。 */
  execute: (args: Record<string, unknown>) => Promise<ChatAgentToolResult>;
};

/**
 * 单次对话回合（含恢复续跑各段累计）的 Token 与轮次用量统计（用于驱动前端 `Context Usage` 面板）。
 */
export type ChatAgentTurnUsage = {
  /** 最近一轮发往网关的实测输入 Prompt Token（反映当前上下文窗口实时水位）。 */
  last_prompt_tokens?: number;
  /** 本回合所有轮次累计消耗的实测输入 Token 总和。 */
  total_prompt_tokens?: number;
  /** 本回合所有轮次累计消耗的实测输出 Token 总和。 */
  total_completion_tokens?: number;
  /** 本回合已执行的 LLM 补全轮次数（含空回复兜底合成轮）。 */
  rounds: number;
};

/**
 * 持久化在 `ChatAgentGraphState.pendingApprovals` 中的单条待人工审批工具记录（对应 `[P-22]`）。
 */
export type PendingToolApproval = {
  /** 对应的 OpenAI `assistant.tool_calls[].id`，用于恢复时严格对齐 `role: "tool"` 的 `tool_call_id`。 */
  toolCallId: string;
  /** 待审批工具名称。 */
  toolName: string;
  /** 工具中文名称（用于恢复阶段生成步骤条标题）。 */
  label: string;
  /** 工具分类。 */
  category: string;
  /** 工具类型（`"tool"` 或 `"mcp"`）。 */
  kind: "tool" | "mcp";
  /** 可选，MCP Server 名称。 */
  serverName?: string;
  /** LLM 生成的原始参数 JSON 字符串（保留供 X-Ray 透视对照）。 */
  rawArguments: string;
  /** 解析后的原始参数对象（用于恢复时与用户实际执行的 `executedArgs` 对比是否改参）。 */
  args: Record<string, unknown>;
  /** 暂停前关联的步骤条 ID。 */
  stepId: string;
  /** 已注入检查点绑定信息的确认卡片提案。 */
  proposal: ChatActionProposal;
  /** 可选，后端创建动作卡片落库后由 `checkpointer.updateLatestState()` 回填的数据库 `cardId`。 */
  cardId?: string;
  /** 可选，异步子 Agent 编排批次 ID（当检查点挂起等待后台批次完成时由批次 done 事件自动唤醒）。 */
  waitingBatchId?: string;
  /** 可选，等待中的异步批次所属 Workspace ID。 */
  waitingWorkspaceId?: string;
};

/**
 * 用户在动作卡片上完成审批/执行/取消后，恢复接口传入 `runChatAgentTurn` 的单条裁决结果。
 */
export type ToolApprovalResolution = {
  /** 按 `toolCallId` 匹配对应待审批项（与 `cardId` 二选一或同时提供）。 */
  toolCallId?: string;
  /** 按后端动作卡片 `cardId` 匹配对应待审批项。 */
  cardId?: string;
  /** 卡片实际终态：执行成功、部分失败、执行失败或被用户主动取消。 */
  status: "succeeded" | "partial_failed" | "failed" | "cancelled";
  /** 可选，用户在卡片表单中可能修改过的实际执行参数（与原 `pending.args` 不同时会显式告知模型）。 */
  executedArgs?: Record<string, unknown>;
  /** 可选，审批执行成功后的真实返回数据（如 MySQL MCP 查询结果集）。 */
  output?: unknown;
  /** 可选，供步骤条展示的单行结果摘要。 */
  summary?: string;
  /** 可选，执行失败时的错误文案。 */
  error?: string;
};

/**
 * 主对话状态图 `chat-agent-loop` 的全量可持久化状态结构（会由 `Checkpointer` 序列化落盘）。
 */
export type ChatAgentGraphState = {
  /** 当前对话会话 ID。 */
  sessionId: string;
  /** 本回合用户原始输入。 */
  userMessage: string;
  /** 送往 LLM 的完整动态消息序列（含 system、历史滑窗、用户提问、多轮 assistant tool_calls、tool 观测及护栏系统提示）。 */
  messages: ChatMessage[];
  /** 当前已完成的规划轮次索引（从 0 开始计数，与 `MAX_AGENT_ROUNDS` 比较决定是否强制收口）。 */
  round: number;
  /** 已实际触发过工具调用的轮次数（用于 `[P-07]` 判断是否属于“调完工具后模型漏吐终稿正文”场景）。 */
  toolRoundsExecuted: number;
  /** 步骤条递增序号游标（跨中断续跑保持单调递增，避免步骤 ID 冲突）。 */
  seq: number;
  /** `planner` 节点刚刚产出、移交给 `execute_tools` 节点执行的本轮工具调用队列。 */
  pendingToolCalls: ChatToolCall[];
  /** 等待用户审批并回填观测的 HITL 工具调用列表（非空时驱动状态图转向 `apply_approval` 断点）。 */
  pendingApprovals: PendingToolApproval[];
  /** 外部通过 `/resume` 注入的审批裁决列表（被 `apply_approval` 消费后清空）。 */
  approvalResolutions: ToolApprovalResolution[];
  /** 跨轮死循环硬熔断标记（置为 `true` 后下一轮 `planner` 立即摘除所有工具强制总结）。 */
  doomLoopForceClose: boolean;
  /** `DoomLoopDetector` 的可序列化状态快照，保障跨 HITL 断点与进程重启后死循环历史不丢失。 */
  doomSnapshot?: DoomLoopSnapshot;
  /** 最近一次 LLM 调用的实测输入 Token 数。 */
  lastPromptTokens?: number;
  /** 累计实测输入 Token 数。 */
  totalPromptTokens: number;
  /** 累计实测输出 Token 数。 */
  totalCompletionTokens: number;
  /** 是否收到过至少一次有效输入 Token 统计（区分「尚未上报」与「上报为 0」）。 */
  hasPromptTokens: boolean;
  /** 是否收到过至少一次有效输出 Token 统计。 */
  hasCompletionTokens: boolean;
  /** 累计 LLM 请求轮数（含兜底合成轮）。 */
  usageRounds: number;
  /** 当前状态机阶段，直接驱动条件路由边的分支跳转。 */
  phase: "planning" | "executing" | "awaiting_approval" | "completed";
  /** 可选，记录中断暂停时后端落库的助手消息 ID。 */
  interruptedMessageId?: string;
};

/**
 * `runChatAgentTurn()` 通过 `emit` 实时向上层路由与浏览器 SSE 推送的流式事件联合协议。
 */
export type ChatStreamEvent =
  | { /** 新增一条正在执行的思考或工具步骤。 */ type: "step_start"; step: ChatAgentStep }
  | {
      /** 节流刷新运行中步骤的增量内容（目前用于每 180ms 推送思考链进展）。 */ type: "step_update";
      step: ChatAgentStep;
    }
  | { /** 单条步骤完成或出错的最终状态。 */ type: "step_done"; step: ChatAgentStep }
  | { /** 流式增量回复正文片段（打字机实时渲染）。 */ type: "text_delta"; delta: string }
  | {
      /** 产生了一张待用户确认的动作卡片提案。 */ type: "action_card";
      proposal: ChatActionProposal;
    }
  | {
      /** 推送给前端实时执行的客户端 UI 效果（切主题、页面跳转、团队模式切换刷新、查询缓存失效）。 */
      type: "ui_effect";
      effect: ClientUiEffect;
    }
  | { /** 每轮模型响应后推送最新累计 Token 用量。 */ type: "usage"; usage: ChatAgentTurnUsage }
  | {
      /** StateGraph HITL 检查点状态变更事件（中断等待审批 / 恢复完成）。 */
      type: "checkpoint";
      threadId: string;
      checkpointId: string;
      status: "interrupted" | "resumed" | "completed";
      pendingApprovals?: number;
    }
  | {
      /** 整轮对话完成的汇总事件。 */
      type: "done";
      content: string;
      steps: ChatAgentStep[];
      proposals: ChatActionProposal[];
      usage: ChatAgentTurnUsage;
    }
  | { /** 执行发生不可恢复异常。 */ type: "error"; message: string };

/**
 * `runChatAgentTurn()` 异步执行完毕（或因 HITL 审批主动暂停）时的返回对象。
 */
export type ChatAgentTurnResult = {
  /** 本次 SSE 片段产出的完整回复正文（中断时若模型未输出引导语则由引擎自动补齐）。 */
  content: string;
  /** 本次 SSE 片段内新产生的全部思考与工具步骤列表（不含中断前已落盘的旧步骤）。 */
  steps: ChatAgentStep[];
  /** 本次 SSE 片段内新产生的全部动作卡片提案列表。 */
  proposals: ChatActionProposal[];
  /** 截至本片段结束的累计 Token 与轮次统计。 */
  usage: ChatAgentTurnUsage;
  /** 本次调用的停止形态：`"completed"`（整轮完结）或 `"interrupted"`（等待审批卡片后恢复）。 */
  status: "completed" | "interrupted";
  /** 当前状态图执行线程 ID。 */
  threadId?: string;
  /** 最新落盘的检查点 ID。 */
  checkpointId?: string;
  /** 若本次是断点续跑，记录从哪个历史 `checkpointId` 唤醒。 */
  resumedFromCheckpointId?: string;
  /** 仅 `status === "interrupted"` 时返回，列出尚待用户确认的审批工具清单。 */
  pendingApprovals?: PendingToolApproval[];
};

/** 主对话状态图的全局固定 ID（对应 X-Ray 透视台流程图识别标识）。 */
export const CHAT_AGENT_GRAPH_ID = "chat-agent-loop";
/** 主对话单回合允许的最大 Planner 推理轮数（第 30 轮强制摘除工具总结，对应 `[P-06]`）。 */
export const MAX_AGENT_ROUNDS = 30;
/** 主对话单条工具返回字符上限（28KB），超限包装为合法 JSON 截断对象（对应 `[P-01]`）。 */
const MAX_TOOL_OUTPUT_CHARS = 28_000;
/** 单轮最多执行的并行工具调用数（8 次），防模型扇出失控耗尽预算（对应 `[P-06]`）。 */
const MAX_TOOL_CALLS_PER_ROUND = 8;

/** 归属于 `agent-workflow-tools.ts` 的工作流工具名称集合（用于 X-Ray 精准源码归因）。 */
const WORKFLOW_TOOL_NAMES = new Set([
  "propose_open_workspace_tool",
  "propose_dispatch_workers",
  "propose_archive_release",
  "propose_send_notification",
  "propose_manage_repository_group",
  "list_repository_groups",
  "list_notification_channels",
  "get_review_notification_preview",
  "get_workspace_git_status",
  "list_workspace_sessions",
  "get_workspace_progress_feedback",
  "get_workspace_artifacts",
  "inspect_worker_batch",
  "answer_worker_decision",
]);

/** 按工具名称与元信息反查其定义所在的源码坐标，供 X-Ray 飞行记录仪标注准确出处。 */
function resolveChatToolSource(toolName: string, tool?: ChatAgentTool): AgentXRaySource {
  if (tool?.kind === "mcp" || toolName.startsWith("mcp__") || toolName === "mcp_search_tools") {
    return { file: "frontend/client/mcp-routes.ts", fn: `toChatAgentTool → ${toolName}` };
  }
  if (toolName === "run_skill" || toolName === "load_skill") {
    return { file: "frontend/client/agent-routes.ts", fn: `buildSkillMetaTools → ${toolName}` };
  }
  if (toolName === "propose_task_plan") {
    return {
      file: "frontend/client/agent-task-plan-tool.ts",
      fn: "createTaskPlanTool → propose_task_plan",
    };
  }
  if (toolName.startsWith("propose_update_")) {
    return {
      file: "frontend/client/agent-update-tools.ts",
      fn: `createChatUpdateTools → ${toolName}`,
    };
  }
  if (WORKFLOW_TOOL_NAMES.has(toolName)) {
    return {
      file: "frontend/client/agent-workflow-tools.ts",
      fn: `createChatWorkflowTools → ${toolName}`,
    };
  }
  return { file: "frontend/client/agent-tools.ts", fn: `createChatAgentTools → ${toolName}` };
}

/**
 * 序列化主对话工具输出并执行合法 JSON 截断保护（对应 `[P-01]`）。
 *
 * 同时返回原始全量文本 `raw`（用于计算原长并留档 X-Ray）与模型实际可见文本 `visible`：
 * - 未超过 `MAX_TOOL_OUTPUT_CHARS`（28KB）时二者完全一致；
 * - 超限时预留 400 字符包装为 `{ truncated: true, original_chars, hint, preview }` 合法 JSON，
 *   并在 `hint` 中直接点名下推筛选参数（`release_date`、`release_name`、`keyword`、`ids`），抑制模型猜编号穷举（`[P-05]`）。
 */
function serializeToolOutput(data: unknown): { raw: string; visible: string; truncated: boolean } {
  const raw = safeJsonStringify(data);
  if (raw.length <= MAX_TOOL_OUTPUT_CHARS) {
    return { raw, visible: raw, truncated: false };
  }
  const visible = JSON.stringify({
    truncated: true,
    original_chars: raw.length,
    hint: "工具返回结果过长已截断。请使用 release_date、release_name、keyword 或 ids 等筛选参数缩小范围后重新查询，不要凭空猜测编号逐条穷举。",
    preview: raw.slice(0, MAX_TOOL_OUTPUT_CHARS - 400),
  });
  return { raw, visible, truncated: true };
}

/**
 * 识别某次工具调用是内置研发工具还是外部 MCP 工具，并拆出展示用的 `serverName` 与裸 `toolName`。
 * 兼容 3 种来源：工具显式标记 `tool.kind === "mcp"`、标准扁平前缀 `mcp__<server>__<tool>` 与冒号分隔 `<server>::<tool>`。
 */
function classifyToolStep(
  callName: string,
  tool?: ChatAgentTool,
): { kind: "tool" | "mcp"; serverName: string; toolName: string } {
  if (tool?.kind === "mcp") {
    return {
      kind: "mcp",
      serverName: tool.serverName || tool.category || "MCP",
      toolName: callName,
    };
  }
  const mcpMatch = callName.match(/^mcp__([^_][^:]*)__(.+)$/);
  if (mcpMatch) {
    return { kind: "mcp", serverName: mcpMatch[1], toolName: mcpMatch[2] };
  }
  const colonMatch = callName.match(/^([^:]+)::(.+)$/);
  if (colonMatch) {
    return { kind: "mcp", serverName: colonMatch[1], toolName: colonMatch[2] };
  }
  return { kind: "tool", serverName: "", toolName: callName };
}

/** 将多行思考链压平为单行 90 字符摘要，用于步骤条折叠态预览。 */
function summarizeThinking(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "已完成意图分析";
  return compact.length > 90 ? compact.slice(0, 90) + "…" : compact;
}

/**
 * 当 HITL 审批中断触发且模型本轮未自行输出说明正文时，生成面向用户的清晰暂停引导文案。
 * 针对 SQL 类 MCP 工具自动提取 `query` / `sql` 参数并用 SQL 代码块高亮展示（截断至 1200 字符），
 * 方便用户一眼核对待执行语句后再点击下方确认卡片；多张并行审批卡则以编号清单列出全部标题。
 */
function buildInterruptGuidanceText(
  pending: PendingToolApproval[],
  context?: { completedAutonomousProposals?: ChatActionProposal[]; isResume?: boolean },
): string {
  if (pending.length === 0) {
    return "执行已暂停于检查点，请核对下方确认卡片后执行，完成后将自动从断点继续后续推理。";
  }
  const waitingBatches = pending.filter((item) => Boolean(item.waitingBatchId));
  if (waitingBatches.length > 0 && waitingBatches.length === pending.length) {
    const doneSteps = (context?.completedAutonomousProposals ?? [])
      .filter((p) => !p.preview?.waiting_batch_id && p.initialStatus === "succeeded")
      .map((p) => `「${p.title}」`);
    const lines: string[] = [];
    if (doneSteps.length > 0) {
      lines.push(`已自主完成前置步骤：${doneSteps.join("、")}。`);
    }
    const modeLabel = (raw: unknown) =>
      raw === "plan" ? "只读 plan" : raw === "auto" ? "全自动 auto" : "编辑 edit";
    for (const item of waitingBatches) {
      const heading = context?.isResume
        ? `已根据上一阶段结果追加启动子 Agent 编排「**${item.proposal.title}**」：`
        : `已启动子 Agent 编排「**${item.proposal.title}**」：`;
      lines.push(heading);
      const workers = Array.isArray(item.proposal.payload?.workers)
        ? (item.proposal.payload.workers as Array<Record<string, unknown>>)
        : [];
      for (const w of workers.slice(0, 6)) {
        const role = String(w.role || w.task_key || "子 Agent").trim();
        const title = String(w.title || "").trim();
        const repo = String(w.repository_alias || "").trim();
        const agent = String(w.agent_id || w.tool || "").trim();
        const tags = [
          repo ? `\`${repo}\`` : "",
          agent ? `\`${agent}\`` : "",
          modeLabel(w.permission_mode),
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(`- **${role}**${tags ? `（${tags}）` : ""}${title ? `：${title}` : ""}`);
      }
      const goal =
        typeof item.proposal.preview?.continuation_goal === "string"
          ? item.proposal.preview.continuation_goal.trim()
          : typeof item.args.continuation_goal === "string"
            ? item.args.continuation_goal.trim()
            : "";
      if (goal) {
        lines.push(`- **完工后待推进**：${goal}`);
      }
    }
    lines.push(
      "",
      "当前已挂起等待后台执行，全部子 Agent 完成后系统将自动唤醒我汇总并继续后续步骤（无需手动轮询；如有待拍板问题可直接在上方卡片回复）。",
    );
    return lines.join("\n");
  }
  if (pending.length === 1) {
    const item = pending[0]!;
    const sqlText =
      typeof item.args.query === "string" && item.args.query.trim()
        ? item.args.query.trim()
        : typeof item.args.sql === "string" && item.args.sql.trim()
          ? item.args.sql.trim()
          : "";
    if (sqlText) {
      return [
        `执行已暂停于检查点，等待你确认「${item.proposal.title}」，待执行的 SQL 为：`,
        "",
        "```sql",
        sqlText.slice(0, 1200),
        "```",
        "",
        "请在下方确认卡片中核对并点击执行；完成后系统将从当前检查点自动继续后续推理与查询。",
      ].join("\n");
    }
    return `执行已暂停于检查点，等待你确认「${item.proposal.title}」。请在下方确认卡片中核对并点击执行；完成后系统将从当前检查点自动继续后续推理。`;
  }
  const titles = pending.map((item, idx) => `${idx + 1}. ${item.proposal.title}`).join("\n");
  return [
    `执行已暂停于检查点，等待你确认以下 ${pending.length} 个工具调用：`,
    "",
    titles,
    "",
    "全部确认完成后，系统将从当前检查点自动继续后续推理。",
  ].join("\n");
}

/** 为恢复阶段的「断点回填」步骤条生成简短可读的状态摘要（覆盖取消、失败、MCP 文本输出与通用成功）。 */
function summarizeResolutionResult(
  pending: PendingToolApproval,
  resolution: ToolApprovalResolution,
): string {
  if (resolution.summary?.trim()) return resolution.summary.trim();
  if (resolution.status === "cancelled") {
    return `用户已取消 ${pending.label}`;
  }
  if (resolution.status === "partial_failed") {
    return resolution.error?.trim() || `${pending.label} 部分完成、部分失败`;
  }
  if (resolution.status === "failed") {
    return resolution.error?.trim() || `${pending.label} 执行失败`;
  }
  if (
    resolution.output &&
    typeof resolution.output === "object" &&
    typeof (resolution.output as { text?: unknown }).text === "string"
  ) {
    const text = (resolution.output as { text: string }).text.replace(/\s+/g, " ").trim();
    if (text) return `已回填 ${pending.label}：${text.slice(0, 120)}`;
  }
  return `已回填 ${pending.label} 执行结果`;
}

/**
 * 为支持确认卡片的写工具与 `propose_task_plan` 统一追加动态续跑控制参数（`after_execute` / `continuation_goal`），
 * 避免在 20+ 工具 Schema 中重复拷贝声明，同时保障 `[P-19]` 校验与 LLM 看到的 Schema 100% 一致。
 */
function effectiveToolParameters(tool: ChatAgentTool): Record<string, unknown> {
  if (!tool.actionMeta && tool.name !== "propose_task_plan") {
    return tool.parameters;
  }
  const baseProps =
    tool.parameters.properties && typeof tool.parameters.properties === "object"
      ? (tool.parameters.properties as Record<string, unknown>)
      : {};
  const extraProps: Record<string, unknown> = {};
  if (!("after_execute" in baseProps)) {
    extraProps.after_execute = {
      type: "string",
      enum: ["finish", "continue_agent"],
      description:
        "可选，默认 finish（卡片确认执行后即结束本轮）；若存在条件分支、异步子 Agent 完工后需汇总推进或需观测本次落库结果再动态决定下一步工具调用，传 continue_agent 并在完成/完工后自动唤醒继续推理。",
    };
    extraProps.continuation_goal = {
      type: "string",
      description:
        "可选，仅 after_execute=continue_agent 时填写，简述完成或子 Agent 完工后待决策的下一阶段目标。",
    };
  }
  if (tool.actionMeta && !("execute_mode" in baseProps)) {
    extraProps.execute_mode = {
      type: "string",
      enum: ["confirm", "autonomous"],
      description:
        "可选，默认 confirm（弹出人工确认卡片）；在多步自主推进任务中，对低风险可逆前置步骤（新建需求、新建 Workspace、全员只读 plan 档派发子 Agent、打开本地工具、启动部署追踪）传 autonomous 可在当前 Agent Loop 内直接落库并立即回填真实 ID/结果推进下一步；高危/删除/归档/外发/改码类操作即使传入也会被代码级硬护栏拦截并强制保留确认卡片。",
    };
  }
  if (Object.keys(extraProps).length === 0) {
    return tool.parameters;
  }
  return {
    ...tool.parameters,
    properties: {
      ...baseProps,
      ...extraProps,
    },
  };
}

/**
 * 执行一轮主对话 AI Agent 推理回合（支持全新发起与从 HITL 审批检查点无损续跑）。
 *
 * 内部构造并驱动 3 节点有向状态图 `chat-agent-loop`（`planner` / `execute_tools` / `apply_approval`）：
 * - **片段级输出隔离**：`steps`、`proposals` 与 `segmentContent` 严格绑定于当前这次 SSE 请求片段，
 *   断点续跑时绝不向前端重放中断之前已经落库的旧步骤与旧正文，同时状态图内部 `state.messages` 保持 100% 完整上下文；
 * - **自动续跑闭环**：若任意工具在 `execute_tools` 命中 `prepareApproval()`，图会在进入 `apply_approval` 前中断落盘，
 *   返回 `status: "interrupted"` 与 `threadId` / `checkpointId` / `pendingApprovals`；
 *   上层 `/resume` 再次调用本函数并传 `resume: true` + `threadId` + `approvalResolutions` 即可从准确断点唤醒。
 *
 * @param options - 模型配置、提示词、历史窗口、工具清单、Checkpointer、恢复参数与 SSE 发射回调。
 * @returns 本片段最终内容、步骤、卡片提案、用量及完成/中断状态。
 */
export async function runChatAgentTurn(options: {
  /** 主对话模型网关配置（通常由 `model-router.ts` 解析 `"chat"` 角色得到）。 */
  settings: AiSettings;
  /** 组装完成的系统提示词（包含基础角色、准则、Skill 索引、滚动压缩记忆与召回的长期记忆）。 */
  system: string;
  /** 未压缩的历史问答记录（内部仍按 `CHAT_HISTORY_WINDOW` 末尾截取作为安全护栏）。 */
  history: Array<{ role: "user" | "assistant"; content: ChatMessageContent }>;
  /** 当前轮用户输入（纯文本或多模态 `ChatMessageContentPart[]`，推荐折叠为 `attachment://<id>` 并配合 `hydrateImageById`）。 */
  userMessage: ChatMessageContent;
  /** 可选，附件元信息索引（用于状态图检查点折叠保留尺寸与文件名）。 */
  imageMetaById?: Map<string, ChatAttachmentMeta>;
  /** 可选，按附件 ID 水合图片为 `data:` URL 的回调（跨轮内存缓存，并在 HITL `/resume` 恢复时按需拉取）。 */
  hydrateImageById?: (
    attachmentId: string,
    detail: ChatImageDetail,
  ) => Promise<HydratedImageAttachment | null>;
  /** 当前会话可用的全部工具列表（内置工具 + Skill 元工具 + 本机 MCP 桥接工具）。 */
  tools: ChatAgentTool[];
  /** 可选，外部取消信号（前端中止生成或关闭 SSE 时立即联动中止上游 LLM 请求）。 */
  signal?: AbortSignal;
  /** 可选，X-Ray 飞行记录仪实例。 */
  recorder?: FlightRecorder;
  /** 可选，主 Agent 在透视台中的节点 ID，默认 `"main"`。 */
  agentId?: string;
  /** 可选，关联对话会话 ID。 */
  sessionId?: string;
  /** 可选，显式指定 StateGraph 线程 ID（断点恢复时必传与暂停时一致的 `threadId`）。 */
  threadId?: string;
  /** 可选，检查点存储实现（生产路径传入 `LazyInterruptFileCheckpointer`，缺省回退为 `MemoryCheckpointer`）。 */
  checkpointer?: GraphCheckpointer<ChatAgentGraphState>;
  /** 可选，是否为从历史 HITL 中断检查点唤醒的续跑请求。 */
  resume?: boolean;
  /** 可选，续跑时外部回填的审批卡片执行结果数组。 */
  approvalResolutions?: ToolApprovalResolution[];
  /** 可选，统计由隔离 Skill（如 `run_skill` 触发的 `requirement-draft`）在外部已生成的确认卡片数量，避免 `[P-07]` 误判为空回复。 */
  externalProposalCount?: () => number;
  /** 可选，供低风险可逆动作在 `execute_mode: "autonomous"` 且通过代码级硬护栏白名单校验时在 ReAct 循环内直接执行。 */
  autoExecuteAction?: (proposal: ChatActionProposal) => Promise<{
    status: "pending" | "executing" | "succeeded" | "partial_failed" | "failed";
    title?: string;
    payload?: Record<string, unknown>;
    preview?: Record<string, unknown>;
    result?: Record<string, unknown>;
    error_message?: string;
  }>;
  /** 实时事件发射回调（由上层路由转发为 HTTP SSE 帧）。 */
  emit: (event: ChatStreamEvent) => void;
}): Promise<ChatAgentTurnResult> {
  const agentId = options.agentId || "main";
  const recorder = options.recorder;
  const checkpointer = options.checkpointer ?? new MemoryCheckpointer<ChatAgentGraphState>();
  const threadId =
    options.threadId ||
    `chat-turn-${(options.sessionId || "session").slice(0, 8)}-${randomUUID().slice(0, 8)}`;

  const toolMap = new Map(options.tools.map((tool) => [tool.name, tool]));
  const toolSchemas = toToolSchemas(
    options.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: effectiveToolParameters(tool),
    })),
  );
  // 启动时在 agent_start 一次性录制完整 tools Schema，后续各轮 llm_request 通过 toolsRef 引用
  recorder?.emit({
    agentId,
    source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
    kind: "agent_start",
    title: options.resume
      ? `恢复主对话 Agent（断点续跑 · ${options.settings.model}）`
      : `启动主对话 Agent（${options.settings.model}）`,
    data: {
      model: options.settings.model,
      baseUrl: options.settings.baseUrl,
      temperature: 0.2,
      maxRounds: MAX_AGENT_ROUNDS,
      maxToolCallsPerRound: MAX_TOOL_CALLS_PER_ROUND,
      maxToolOutputChars: MAX_TOOL_OUTPUT_CHARS,
      historyWindow: CHAT_HISTORY_WINDOW,
      toolsCount: toolSchemas.length,
      tools: toolSchemas,
      threadId,
      resumed: Boolean(options.resume),
    },
  });

  // 片段级输出缓冲：仅收集本次 SSE 响应新产生的步骤、卡片与正文，恢复续跑时不重复吐出中断前已落库的内容
  const steps: ChatAgentStep[] = [];
  const proposals: ChatActionProposal[] = [];
  let segmentContent = "";

  const doomDetector = new DoomLoopDetector();
  const llmSource: AgentXRaySource = {
    file: "frontend/client/runtime/ai/llm-client.ts",
    fn: "streamChatCompletion",
  };

  // 回合内内存水合缓存：避免多轮 ReAct 重复拉取同一张附件字节，同时保持状态图 state.messages 为轻量折叠态（防 64KB 截断）
  const turnHydratedCache = new Map<string, HydratedImageAttachment | null>();
  const resolveMessagesForLlm = async (messages: ChatMessage[]): Promise<ChatMessage[]> => {
    if (!options.hydrateImageById) return messages;
    return hydrateFoldedMessages(messages, async (attId, detail) => {
      const cacheKey = `${attId}:${detail}`;
      if (turnHydratedCache.has(cacheKey)) {
        return turnHydratedCache.get(cacheKey) ?? null;
      }
      const loaded = await options.hydrateImageById!(attId, detail);
      turnHydratedCache.set(cacheKey, loaded);
      return loaded;
    });
  };

  /** 从状态图状态对象提取对外暴露的 `ChatAgentTurnUsage` 结构。 */
  const buildUsage = (state: ChatAgentGraphState): ChatAgentTurnUsage => ({
    rounds: state.usageRounds,
    ...(state.lastPromptTokens === undefined ? {} : { last_prompt_tokens: state.lastPromptTokens }),
    ...(state.hasPromptTokens ? { total_prompt_tokens: state.totalPromptTokens } : {}),
    ...(state.hasCompletionTokens ? { total_completion_tokens: state.totalCompletionTokens } : {}),
  });

  // 构造主对话 3 节点状态图；最大节点步数 = MAX_AGENT_ROUNDS * 3 + 12（每轮最多 planner + execute_tools + apply_approval，再留 12 步余量给并行多卡分步审批）
  const graph = new StateGraph<ChatAgentGraphState>(CHAT_AGENT_GRAPH_ID, {
    maxSteps: MAX_AGENT_ROUNDS * 3 + 12,
    source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
  })
    // ==================== 节点 1：planner（LLM 推理、流式输出、空回复兜底与工具规划） ====================
    .addNode(
      "planner",
      async (state, ctx) => {
        if (ctx.signal?.aborted) throw new Error("已停止本次生成");
        const round = state.round;
        const roundNumber = round + 1;
        let seq = state.seq;
        let thinkingStep: ChatAgentStep | null = null;
        let thinkingStarted = 0;
        let lastThinkingEmit = 0;
        let roundContent = "";

        /** 幂等收敛当前轮次的思考步骤（首段正文抵达、模型流结束或异常中断时调用）。 */
        const finishThinking = (status: "completed" | "error" = "completed") => {
          if (!thinkingStep || thinkingStep.status !== "running") return;
          thinkingStep = {
            ...thinkingStep,
            duration_ms: Math.max(1, Date.now() - thinkingStarted),
            status,
            summary: status === "error" ? "思考已中断" : summarizeThinking(thinkingStep.detail),
          };
          const idx = steps.findIndex((item) => item.id === thinkingStep!.id);
          if (idx >= 0) steps[idx] = thinkingStep;
          options.emit({ type: "step_done", step: thinkingStep });
        };

        // 达到最大轮次（第 30 轮）或触发跨轮死循环熔断时，摘除所有 tools 并注入系统级强制总结指令（对应 [P-06] / [P-21]）
        const forceAnswer = round >= MAX_AGENT_ROUNDS - 1 || state.doomLoopForceClose;
        const forcedSystemPrompt = state.doomLoopForceClose
          ? "检测到连续重复/空查死循环，已熔断工具调用。请直接基于以上已获取的真实信息用简体中文给出清晰答复，如实说明未能查到的内容。"
          : "已达到本轮工具查询上限。请直接基于以上已获取的真实工具结果，用简体中文向用户给出清晰、完整的最终答复，不要再调用工具，也不要输出「继续查询」等未完成文案。";
        const requestMessages: ChatMessage[] = forceAnswer
          ? [...state.messages, { role: "system", content: forcedSystemPrompt }]
          : state.messages;

        if (forceAnswer) {
          recorder?.emit({
            agentId,
            round: roundNumber,
            source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
            kind: "guardrail_event",
            title: state.doomLoopForceClose
              ? "触发跨轮死循环熔断，摘除工具强制总结"
              : "触达主对话最大轮次，摘除工具强制总结",
            data: {
              rule: state.doomLoopForceClose
                ? "P-21_doom_loop_forced_close"
                : "P-06_max_rounds_forced_answer",
              round: roundNumber,
              maxRounds: MAX_AGENT_ROUNDS,
              injectedSystemPrompt: forcedSystemPrompt,
            },
          });
        }

        const onRetry = (retryCtx: RetryContext) => {
          recorder?.emit({
            agentId,
            round: roundNumber,
            source: { file: "frontend/client/runtime/ai/retry.ts", fn: "executeWithBackoffRetry" },
            kind: "guardrail_event",
            title: `LLM 网关瞬态错误触发第 ${retryCtx.attempt}/${retryCtx.maxAttempts} 次指数退避重试（${retryCtx.delayMs}ms）`,
            data: {
              rule: "P-20_llm_backoff_retry",
              attempt: retryCtx.attempt,
              maxAttempts: retryCtx.maxAttempts,
              delayMs: retryCtx.delayMs,
              backoffStrategy: retryCtx.backoffStrategy,
              ...(retryCtx.status === undefined ? {} : { status: retryCtx.status }),
              reason: retryCtx.reason,
              model: options.settings.model,
            },
          });
        };

        let completion;
        try {
          const llmRequestMessages = await resolveMessagesForLlm(requestMessages);
          completion = await streamChatCompletion(options.settings, llmRequestMessages, {
            signal: ctx.signal,
            temperature: 0.2,
            tools: forceAnswer ? undefined : toolSchemas,
            onRetry,
            onWireRequest: (req) =>
              emitLlmWireRequest(
                recorder,
                {
                  agentId,
                  round: roundNumber,
                  source: llmSource,
                  title: forceAnswer
                    ? `LLM 请求 · Round ${roundNumber}（强制总结无工具）`
                    : `LLM 请求 · Round ${roundNumber}`,
                  extraData: { forceAnswer },
                },
                req,
              ),
            onWireResponse: (res) =>
              emitLlmWireResponse(
                recorder,
                {
                  agentId,
                  round: roundNumber,
                  source: llmSource,
                  title: `LLM 响应 · Round ${roundNumber}（HTTP ${res.status}）`,
                },
                res,
              ),
            onThinkingDelta: (delta) => {
              // 收到首片思考内容时创建思考步骤卡片，随后按 180ms 节流向前端推送增量更新并封顶 8000 字符
              if (!thinkingStep) {
                seq += 1;
                thinkingStarted = Date.now();
                thinkingStep = {
                  id: `step-${seq}`,
                  kind: "thinking",
                  title: round === 0 ? "意图分析与规划" : "综合工具结果",
                  subtitle: options.settings.model,
                  duration_ms: 0,
                  status: "running",
                  summary: "正在分析上下文…",
                  detail: delta,
                };
                steps.push(thinkingStep);
                options.emit({ type: "step_start", step: thinkingStep });
                lastThinkingEmit = Date.now();
                return;
              }
              thinkingStep = {
                ...thinkingStep,
                duration_ms: Date.now() - thinkingStarted,
                detail: (thinkingStep.detail + delta).slice(0, 8000),
                summary: summarizeThinking(thinkingStep.detail + delta),
              };
              const idx = steps.findIndex((item) => item.id === thinkingStep!.id);
              if (idx >= 0) steps[idx] = thinkingStep;
              if (Date.now() - lastThinkingEmit >= 180) {
                lastThinkingEmit = Date.now();
                options.emit({ type: "step_update", step: thinkingStep });
              }
            },
            onContentDelta: (delta) => {
              // 模型开始吐出正式正文时立即收口思考步骤，并在多轮文本拼接处自动插入空行分段
              finishThinking();
              if (!roundContent && segmentContent.trim()) {
                segmentContent += "\n\n";
                options.emit({ type: "text_delta", delta: "\n\n" });
              }
              roundContent += delta;
              segmentContent += delta;
              options.emit({ type: "text_delta", delta });
            },
          });
        } catch (failure) {
          finishThinking("error");
          if (failure instanceof VisionNotSupportedError) {
            recorder?.emit({
              agentId,
              round: roundNumber,
              source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
              kind: "guardrail_event",
              title: `模型 ${failure.model} 不支持图片输入（HTTP ${failure.status}），已转为中文配置引导`,
              data: {
                rule: "P-23_vision_model_unsupported",
                model: failure.model,
                status: failure.status,
                rawDetail: failure.rawDetail,
              },
            });
          }
          throw failure;
        }

        finishThinking();

        let usageRounds = state.usageRounds + 1;
        let lastPromptTokens = state.lastPromptTokens;
        let totalPromptTokens = state.totalPromptTokens;
        let totalCompletionTokens = state.totalCompletionTokens;
        let hasPromptTokens = state.hasPromptTokens;
        let hasCompletionTokens = state.hasCompletionTokens;

        /** 累加单轮网关实测 Token 并向前端实时广播最新 `usage` 事件。 */
        const applyUsage = (tokensIn?: number, tokensOut?: number, incrementRound = false) => {
          if (incrementRound) usageRounds += 1;
          if (typeof tokensIn === "number" && Number.isFinite(tokensIn) && tokensIn > 0) {
            lastPromptTokens = tokensIn;
            totalPromptTokens += tokensIn;
            hasPromptTokens = true;
          }
          if (typeof tokensOut === "number" && Number.isFinite(tokensOut) && tokensOut > 0) {
            totalCompletionTokens += tokensOut;
            hasCompletionTokens = true;
          }
          options.emit({
            type: "usage",
            usage: {
              rounds: usageRounds,
              ...(lastPromptTokens === undefined ? {} : { last_prompt_tokens: lastPromptTokens }),
              ...(hasPromptTokens ? { total_prompt_tokens: totalPromptTokens } : {}),
              ...(hasCompletionTokens ? { total_completion_tokens: totalCompletionTokens } : {}),
            },
          });
        };

        applyUsage(completion.tokensIn, completion.tokensOut, false);
        recorder?.emit({
          agentId,
          round: roundNumber,
          source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
          kind: "budget_tick",
          title: `预算水位 · Round ${roundNumber}/${MAX_AGENT_ROUNDS}`,
          data: {
            round: roundNumber,
            maxRounds: MAX_AGENT_ROUNDS,
            maxToolCallsPerRound: MAX_TOOL_CALLS_PER_ROUND,
            forced: forceAnswer,
            lastPromptTokens,
            totalPromptTokens: hasPromptTokens ? totalPromptTokens : undefined,
            totalCompletionTokens: hasCompletionTokens ? totalCompletionTokens : undefined,
          },
        });

        // 终态判定分支：无工具调用或强制总结轮 → 执行 [P-07] 两级空回复兜底保护后完结状态图
        if (forceAnswer || !completion.toolCalls?.length) {
          const totalProposalCount = proposals.length + (options.externalProposalCount?.() ?? 0);
          // 判定“缺失最终答复”：本轮没吐正文，且此前已调用过工具（不能仅靠首轮过场话充数）或整段仍完全空白
          const missingFinalAnswer =
            !roundContent.trim() && (state.toolRoundsExecuted > 0 || !segmentContent.trim());

          // [P-07 兜底 1]：正文空白但已生成了动作确认卡片或任务计划 → 直接补齐标准中文引导语，不额外消耗模型调用
          if (!segmentContent.trim() && totalProposalCount > 0) {
            const hasPlan = proposals.some((item) => item.intent === "task_plan");
            const fallback = hasPlan
              ? "已为你整理好任务执行计划，请核对各步骤参数后点击「确认并执行全部」。"
              : "已为你整理好操作确认卡片，请核对参数后点击「确认执行」。";
            recorder?.emit({
              agentId,
              round: roundNumber,
              source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
              kind: "guardrail_event",
              title: "空正文但存在确认卡片，自动补齐标准引导文案",
              data: {
                rule: "P-07_empty_content_proposal_fallback",
                proposalsCount: totalProposalCount,
                fallbackText: fallback,
              },
            });
            segmentContent = fallback;
            options.emit({ type: "text_delta", delta: fallback });
          }

          // [P-07 兜底 2]：推理模型只吐了 reasoning_content 且无确认卡片 → 追加无 tools 兜底合成请求挽救空白回复
          if (missingFinalAnswer && totalProposalCount === 0) {
            if (ctx.signal?.aborted) throw new Error("已停止本次生成");
            const synthesisPrompt =
              "你上一轮没有输出面向用户的正文回复。请直接基于已获取的工具结果用简体中文给出完整、准确的最终答复。";
            recorder?.emit({
              agentId,
              round: roundNumber,
              source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
              kind: "guardrail_event",
              title: "推理模型仅输出思考/空正文，触发无工具兜底合成",
              data: {
                rule: "P-07_empty_content_synthesis",
                injectedSystemPrompt: synthesisPrompt,
              },
            });
            let synthesisText = "";
            const synthesisMessages = await resolveMessagesForLlm([
              ...state.messages,
              { role: "system", content: synthesisPrompt },
            ]);
            const synthesis = await streamChatCompletion(options.settings, synthesisMessages, {
              signal: ctx.signal,
              temperature: 0.2,
              onWireRequest: (req) =>
                emitLlmWireRequest(
                  recorder,
                  {
                    agentId,
                    round: roundNumber + 1,
                    source: llmSource,
                    title: "LLM 请求 · 空回复兜底合成（无工具）",
                    extraData: { forceAnswer: true, synthesis: true },
                  },
                  req,
                ),
              onWireResponse: (res) =>
                emitLlmWireResponse(
                  recorder,
                  {
                    agentId,
                    round: roundNumber + 1,
                    source: llmSource,
                    title: `LLM 响应 · 空回复兜底合成（HTTP ${res.status}）`,
                  },
                  res,
                ),
              onContentDelta: (delta) => {
                if (!synthesisText && segmentContent.trim()) {
                  segmentContent += "\n\n";
                  options.emit({ type: "text_delta", delta: "\n\n" });
                }
                synthesisText += delta;
                segmentContent += delta;
                options.emit({ type: "text_delta", delta });
              },
            });
            applyUsage(synthesis.tokensIn, synthesis.tokensOut, true);
            // 兼容极端网关未走 delta 回调但 `synthesis.content` 非空的情况
            if (!synthesisText.trim() && synthesis.content.trim()) {
              const prefix = segmentContent.trim() ? "\n\n" : "";
              const appended = synthesis.content.trim();
              segmentContent += prefix + appended;
              options.emit({ type: "text_delta", delta: prefix + appended });
            }
            // 经过兜底合成后仍完全空白才判定模型异常并抛错
            if (!segmentContent.trim()) {
              throw new Error("模型未返回有效回复内容，请稍后重试");
            }
          }

          return {
            seq,
            pendingToolCalls: [],
            lastPromptTokens,
            totalPromptTokens,
            totalCompletionTokens,
            hasPromptTokens,
            hasCompletionTokens,
            usageRounds,
            phase: "completed",
          };
        }

        // 工具规划分支：将含 tool_calls 的 assistant 消息写入历史，推进轮次计数并交由 `execute_tools` 节点执行
        const nextMessages: ChatMessage[] = [
          ...state.messages,
          assistantToolMessage(completion.content || "", completion.toolCalls),
        ];
        return {
          seq,
          messages: nextMessages,
          round: round + 1,
          toolRoundsExecuted: state.toolRoundsExecuted + 1,
          pendingToolCalls: completion.toolCalls,
          lastPromptTokens,
          totalPromptTokens,
          totalCompletionTokens,
          hasPromptTokens,
          hasCompletionTokens,
          usageRounds,
          phase: "executing",
        };
      },
      {
        label: "Planner 推理与工具规划",
        role: "planner",
        source: {
          file: "frontend/client/runtime/ai/chat-agent.ts",
          fn: "runChatAgentTurn → planner",
        },
      },
    )
    // ==================== 节点 2：execute_tools（工具执行、护栏校验与 HITL 审批分流） ====================
    .addNode(
      "execute_tools",
      async (state, ctx) => {
        // 从状态图快照恢复跨轮死循环检测器，确保历经 HITL 暂停/恢复或进程重启后历史计数连续
        doomDetector.importSnapshot(state.doomSnapshot);
        const roundNumber = state.round;
        let seq = state.seq;
        let doomLoopForceClose = state.doomLoopForceClose;
        const nextMessages: ChatMessage[] = [...state.messages];
        const nextPendingApprovals: PendingToolApproval[] = [...state.pendingApprovals];

        for (const [callIndex, call] of state.pendingToolCalls.entries()) {
          if (ctx.signal?.aborted) throw new Error("已停止本次生成");
          // [P-06] 单轮工具扇出硬上限：超出第 8 个的调用直接跳过，但仍必须按协议补齐对应 `tool_call_id` 的 tool 消息，
          // 否则下一轮发给 OpenAI 兼容网关会因缺少匹配的 tool_call_id 直接 400 报错
          if (callIndex >= MAX_TOOL_CALLS_PER_ROUND) {
            const skippedBody = JSON.stringify({
              skipped: true,
              hint: `单轮最多执行 ${MAX_TOOL_CALLS_PER_ROUND} 次工具调用，请改用 release_date / release_name / keyword / ids 等筛选参数一次性查询，不要逐条穷举。`,
            });
            recorder?.emit({
              agentId,
              round: roundNumber,
              source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
              kind: "guardrail_event",
              title: `单轮工具调用超上限（>${MAX_TOOL_CALLS_PER_ROUND}），跳过 ${call.name}`,
              data: {
                rule: "P-06_max_tool_calls_per_round_skip",
                callIndex,
                maxToolCallsPerRound: MAX_TOOL_CALLS_PER_ROUND,
                toolCallId: call.id,
                name: call.name,
                rawArguments: call.arguments,
                injectedToolResponse: skippedBody,
              },
            });
            nextMessages.push({
              role: "tool",
              tool_call_id: call.id,
              content: skippedBody,
            });
            continue;
          }

          const tool = toolMap.get(call.name);
          const classified = classifyToolStep(call.name, tool);
          seq += 1;
          const started = Date.now();
          let step: ChatAgentStep = {
            id: `step-${seq}`,
            kind: classified.kind,
            title: tool?.label || classified.toolName,
            subtitle: classified.kind === "mcp" ? classified.serverName : tool?.category || "Tool",
            tool_name: classified.toolName,
            ...(classified.serverName ? { server_name: classified.serverName } : {}),
            duration_ms: 0,
            status: "running",
            summary: "正在执行…",
            detail: "",
          };
          steps.push(step);
          options.emit({ type: "step_start", step });

          let args: Record<string, unknown> = {};
          let toolOutput: unknown;
          let toolProposal: ChatActionProposal | undefined;
          let toolSummary = "";
          let toolError = "";
          let interruptedByApproval = false;

          try {
            args = parseToolArguments(call.arguments);
            if (!tool) throw new Error(`未知工具：${call.name}`);
            // [P-19] 执行前按工具 JSON Schema 统一校验入参，阻止脏参数进入业务处理或审批卡片
            const validation = validateToolArgsAgainstSchema(args, effectiveToolParameters(tool));
            if (!validation.ok) {
              const message = formatSchemaValidationError(call.name, validation.errors);
              toolError = message;
              toolSummary = message;
              toolOutput = { error: message, validationErrors: validation.errors };
              recorder?.emit({
                agentId,
                round: roundNumber,
                source: {
                  file: "frontend/client/runtime/ai/schema-validator.ts",
                  fn: "validateToolArgsAgainstSchema",
                },
                kind: "guardrail_event",
                title: `工具 ${call.name} 参数未通过 JSON Schema 前置校验（已拦截）`,
                data: {
                  rule: "P-19_tool_schema_validation",
                  toolName: call.name,
                  args,
                  schema: tool.parameters,
                  validationErrors: validation.errors,
                },
              });
              step = {
                ...step,
                duration_ms: Math.max(1, Date.now() - started),
                status: "error",
                summary: message,
                detail: safeJsonStringify({ args, validationErrors: validation.errors }).slice(
                  0,
                  4000,
                ),
              };
            } else {
              // [P-22] HITL 审批分流：若工具实现了 `prepareApproval` 且对当前参数判定需审批，
              // 则不执行工具、不写入 `role: "tool"` 消息，而是发射绑定检查点的确认卡片并登记至 `nextPendingApprovals`
              const approvalReq = tool.prepareApproval ? await tool.prepareApproval(args) : null;
              if (approvalReq) {
                interruptedByApproval = true;
                const enrichedProposal: ChatActionProposal = {
                  ...approvalReq.proposal,
                  preview: {
                    ...(approvalReq.proposal.preview || {}),
                    checkpoint_thread_id: threadId,
                    checkpoint_tool_call_id: call.id,
                    auto_resume_on_approve: true,
                  },
                };
                toolProposal = enrichedProposal;
                toolSummary = approvalReq.summary;
                proposals.push(enrichedProposal);
                options.emit({ type: "action_card", proposal: enrichedProposal });

                step = {
                  ...step,
                  duration_ms: Math.max(1, Date.now() - started),
                  status: "completed",
                  summary: approvalReq.summary,
                  detail: safeJsonStringify({
                    args,
                    checkpoint_thread_id: threadId,
                    tool_call_id: call.id,
                    status: "awaiting_approval",
                  }).slice(0, 4000),
                };

                nextPendingApprovals.push({
                  toolCallId: call.id,
                  toolName: call.name,
                  label: tool.label || classified.toolName,
                  category: tool.category || "Tool",
                  kind: classified.kind,
                  ...(classified.serverName ? { serverName: classified.serverName } : {}),
                  rawArguments: call.arguments,
                  args,
                  stepId: step.id,
                  proposal: enrichedProposal,
                });

                recorder?.emit({
                  agentId,
                  round: roundNumber,
                  durationMs: step.duration_ms,
                  source: resolveChatToolSource(call.name, tool),
                  kind: "guardrail_event",
                  title: `工具 ${call.name} 触发 HITL 审批中断，等待确认后从检查点恢复`,
                  data: {
                    rule: "P-22_tool_approval_interrupt",
                    threadId,
                    toolCallId: call.id,
                    toolName: call.name,
                    args,
                    proposal: enrichedProposal,
                  },
                });
              } else {
                // 常规直通路径：只读工具直接查数；低风险可逆写操作支持 `execute_mode === "autonomous"` 在同循环内自主直通，
                // 异步子 Agent 批次配合 `after_execute === "continue_agent"` 挂起等待完工事件自动唤醒，高危动作强拦截为确认卡。
                const result = await tool.execute(args);
                toolOutput = result.data;
                toolSummary = result.summary;
                toolProposal = result.proposal;

                let handledAutonomously = false;
                let autonomousBlockedByGuardrail = false;
                if (
                  result.proposal &&
                  args.execute_mode === "autonomous" &&
                  options.autoExecuteAction
                ) {
                  if (!isAutonomousActionAllowed(result.proposal)) {
                    autonomousBlockedByGuardrail = true;
                    recorder?.emit({
                      agentId,
                      round: roundNumber,
                      durationMs: Math.max(1, Date.now() - started),
                      source: resolveChatToolSource(call.name, tool),
                      kind: "guardrail_event",
                      title: `高危动作 ${result.proposal.intent} 禁止自主直通，已强制降级为人工确认卡片`,
                      data: {
                        rule: "P-20_autonomous_high_risk_blocked",
                        toolName: call.name,
                        intent: result.proposal.intent,
                        args,
                      },
                    });
                  } else {
                    handledAutonomously = true;
                    const outcome = await options.autoExecuteAction(result.proposal);
                    const isTerminalOutcome =
                      outcome.status === "succeeded" ||
                      outcome.status === "partial_failed" ||
                      outcome.status === "failed";
                    const continuationGoal =
                      typeof args.continuation_goal === "string"
                        ? args.continuation_goal.trim()
                        : "";
                    const batchId =
                      result.proposal.intent === "dispatch_workers" &&
                      outcome.status === "succeeded" &&
                      typeof outcome.result?.batch_id === "string"
                        ? outcome.result.batch_id
                        : "";
                    const batchStatus =
                      typeof outcome.result?.batch_status === "string"
                        ? outcome.result.batch_status
                        : "";
                    const isAsyncBatchActive =
                      Boolean(batchId) &&
                      (batchStatus === "running" ||
                        batchStatus === "queued" ||
                        batchStatus === "waiting_decision" ||
                        batchStatus === "reviewing");
                    const wantsWaitForBatch =
                      isAsyncBatchActive && args.after_execute === "continue_agent";

                    const receiptProposal: ChatActionProposal = {
                      ...result.proposal,
                      ...(outcome.title ? { title: outcome.title } : {}),
                      ...(outcome.payload ? { payload: outcome.payload } : {}),
                      preview: {
                        ...(result.proposal.preview || {}),
                        ...(outcome.preview || {}),
                        autonomous_receipt: true,
                        ...(wantsWaitForBatch
                          ? {
                              checkpoint_thread_id: threadId,
                              checkpoint_tool_call_id: call.id,
                              auto_resume_on_approve: false,
                              waiting_batch_id: batchId,
                              ...(continuationGoal ? { continuation_goal: continuationGoal } : {}),
                            }
                          : {}),
                      },
                      ...(isTerminalOutcome
                        ? {
                            initialStatus: outcome.status as
                              "succeeded" | "partial_failed" | "failed",
                            initialResult: outcome.result || {},
                            ...(outcome.error_message
                              ? { initialErrorMessage: outcome.error_message }
                              : {}),
                          }
                        : {}),
                    };

                    toolProposal = receiptProposal;
                    proposals.push(receiptProposal);
                    options.emit({ type: "action_card", proposal: receiptProposal });

                    const clientEffects = Array.isArray(outcome.result?.client_effects)
                      ? (outcome.result.client_effects as ClientUiEffect[])
                      : [];
                    for (const effect of clientEffects) {
                      options.emit({ type: "ui_effect", effect });
                    }
                    if (Array.isArray(result.uiEffects)) {
                      for (const effect of result.uiEffects) {
                        options.emit({ type: "ui_effect", effect });
                      }
                    }

                    if (wantsWaitForBatch) {
                      interruptedByApproval = true;
                      nextPendingApprovals.push({
                        toolCallId: call.id,
                        toolName: call.name,
                        label: tool.label || classified.toolName,
                        category: tool.category || "Tool",
                        kind: classified.kind,
                        ...(classified.serverName ? { serverName: classified.serverName } : {}),
                        rawArguments: call.arguments,
                        args,
                        stepId: step.id,
                        proposal: receiptProposal,
                        waitingBatchId: batchId,
                        ...(typeof outcome.result?.workspace_id === "string"
                          ? { waitingWorkspaceId: outcome.result.workspace_id }
                          : {}),
                      });
                      step = {
                        ...step,
                        duration_ms: Math.max(1, Date.now() - started),
                        status: "completed",
                        summary: `已自主启动子 Agent 编排（批次 ${batchId}），挂起等待完工后自动唤醒`,
                        detail: safeJsonStringify({
                          args,
                          autonomous: true,
                          waiting_batch_id: batchId,
                          result: outcome.result,
                        }).slice(0, 4000),
                      };
                      recorder?.emit({
                        agentId,
                        round: roundNumber,
                        durationMs: step.duration_ms,
                        source: resolveChatToolSource(call.name, tool),
                        kind: "guardrail_event",
                        title: `异步子 Agent 批次 ${batchId} 已启动，挂起主对话检查点等待完工事件自动唤醒`,
                        data: {
                          rule: "P-22_async_batch_wait_interrupt",
                          threadId,
                          toolCallId: call.id,
                          toolName: call.name,
                          batchId,
                          ...(continuationGoal ? { continuationGoal } : {}),
                          result: outcome.result,
                        },
                      });
                    } else {
                      toolOutput = {
                        executed_autonomously: true,
                        intent: receiptProposal.intent,
                        status: outcome.status,
                        result: outcome.result || {},
                        ...(outcome.error_message ? { error: outcome.error_message } : {}),
                      };
                      toolSummary =
                        outcome.status === "succeeded"
                          ? `已自主执行：${receiptProposal.title}`
                          : `自主执行结束（${outcome.status}）：${outcome.error_message || receiptProposal.title}`;
                      if (outcome.status === "failed") {
                        toolError = outcome.error_message || "自主执行失败";
                      }
                      step = {
                        ...step,
                        duration_ms: Math.max(1, Date.now() - started),
                        status: outcome.status === "failed" ? "error" : "completed",
                        summary: toolSummary,
                        detail: safeJsonStringify({
                          args,
                          autonomous: true,
                          outcome,
                        }).slice(0, 4000),
                      };
                    }
                  }
                }

                if (!handledAutonomously) {
                  if (autonomousBlockedByGuardrail) {
                    const baseOut =
                      toolOutput && typeof toolOutput === "object" && !Array.isArray(toolOutput)
                        ? (toolOutput as Record<string, unknown>)
                        : { data: toolOutput };
                    toolOutput = {
                      ...baseOut,
                      autonomous_blocked: true,
                      note: "该操作属于高危/破坏性/外发或需人工确认动作，已由安全护栏拦截为待确认卡片，请向用户说明并等待其点击卡片确认。",
                    };
                  }
                  const wantsDynamicContinue =
                    Boolean(result.proposal) && args.after_execute === "continue_agent";
                  if (wantsDynamicContinue && result.proposal) {
                    interruptedByApproval = true;
                    const continuationGoal =
                      typeof args.continuation_goal === "string"
                        ? args.continuation_goal.trim()
                        : "";
                    const enrichedProposal: ChatActionProposal = {
                      ...result.proposal,
                      preview: {
                        ...(result.proposal.preview || {}),
                        checkpoint_thread_id: threadId,
                        checkpoint_tool_call_id: call.id,
                        auto_resume_on_approve: true,
                        ...(continuationGoal ? { continuation_goal: continuationGoal } : {}),
                      },
                    };
                    toolProposal = enrichedProposal;
                    proposals.push(enrichedProposal);
                    options.emit({ type: "action_card", proposal: enrichedProposal });
                    nextPendingApprovals.push({
                      toolCallId: call.id,
                      toolName: call.name,
                      label: tool.label || classified.toolName,
                      category: tool.category || "Tool",
                      kind: classified.kind,
                      ...(classified.serverName ? { serverName: classified.serverName } : {}),
                      rawArguments: call.arguments,
                      args,
                      stepId: step.id,
                      proposal: enrichedProposal,
                    });
                    step = {
                      ...step,
                      duration_ms: Math.max(1, Date.now() - started),
                      status: "completed",
                      summary: result.summary,
                      detail: safeJsonStringify({
                        args,
                        checkpoint_thread_id: threadId,
                        tool_call_id: call.id,
                        status: "awaiting_dynamic_continuation",
                      }).slice(0, 4000),
                    };
                    recorder?.emit({
                      agentId,
                      round: roundNumber,
                      durationMs: step.duration_ms,
                      source: resolveChatToolSource(call.name, tool),
                      kind: "guardrail_event",
                      title: `动态编排挂起 · ${call.name} 卡片执行完毕后将自动唤醒继续推理`,
                      data: {
                        rule: "P-22_dynamic_orchestration_interrupt",
                        threadId,
                        toolCallId: call.id,
                        toolName: call.name,
                        ...(continuationGoal ? { continuationGoal } : {}),
                        args,
                        proposal: enrichedProposal,
                      },
                    });
                  } else {
                    if (result.proposal) {
                      proposals.push(result.proposal);
                      options.emit({ type: "action_card", proposal: result.proposal });
                    }
                    if (Array.isArray(result.uiEffects)) {
                      for (const effect of result.uiEffects) {
                        options.emit({ type: "ui_effect", effect });
                      }
                    }
                    step = {
                      ...step,
                      duration_ms: Math.max(1, Date.now() - started),
                      status: "completed",
                      summary: result.summary,
                      detail: safeJsonStringify({ args, result: result.data }).slice(0, 4000),
                    };
                  }
                }
              }
            }
          } catch (failure) {
            const message = failure instanceof Error ? failure.message : "工具调用失败";
            toolError = message;
            toolSummary = message;
            toolOutput = { error: message };
            step = {
              ...step,
              duration_ms: Math.max(1, Date.now() - started),
              status: "error",
              summary: message,
              detail: safeJsonStringify({ args, error: message }).slice(0, 4000),
            };
          }

          steps[steps.findIndex((item) => item.id === step.id)] = step;
          options.emit({ type: "step_done", step });

          // 命中 HITL 审批的调用暂不回填 `role: "tool"`（留待用户在卡片审批后由 `apply_approval` 节点回填真实结果）；
          // 注意循环不 break，同一轮里并行的其余只读工具或其他需审批工具会一并收集处理完毕再统一暂停。
          if (interruptedByApproval) {
            continue;
          }

          // [P-01] 安全 JSON 截断包装 + X-Ray 双版本（原始结果 vs 模型可见版本）录制
          const serialized = serializeToolOutput(toolOutput);
          recorder?.emit({
            agentId,
            round: roundNumber,
            durationMs: step.duration_ms,
            source: resolveChatToolSource(call.name, tool),
            kind: "tool_execution",
            title: `调用工具 ${call.name}${tool?.label ? `（${tool.label}）` : ""}`,
            data: {
              toolCallId: call.id,
              name: call.name,
              label: tool?.label || classified.toolName,
              category: tool?.category || "Tool",
              kind: classified.kind,
              ...(classified.serverName ? { serverName: classified.serverName } : {}),
              rawArguments: call.arguments,
              args,
              rawResult: toolOutput,
              rawChars: serialized.raw.length,
              modelVisibleContent: serialized.visible,
              modelVisibleChars: serialized.visible.length,
              truncated: serialized.truncated,
              summary: toolSummary,
              ...(toolProposal ? { proposal: toolProposal } : {}),
              ...(toolError ? { error: toolError } : {}),
            },
          });
          if (serialized.truncated) {
            recorder?.emit({
              agentId,
              round: roundNumber,
              source: {
                file: "frontend/client/runtime/ai/chat-agent.ts",
                fn: "serializeToolOutput",
              },
              kind: "guardrail_event",
              title: `工具 ${call.name} 返回超 ${MAX_TOOL_OUTPUT_CHARS} 字符，已包装为合法 JSON 截断对象`,
              data: {
                rule: "P-01_tool_output_json_truncation",
                toolName: call.name,
                originalChars: serialized.raw.length,
                limitChars: MAX_TOOL_OUTPUT_CHARS,
                rawResult: toolOutput,
                modelVisibleContent: serialized.visible,
              },
            });
          }

          nextMessages.push({
            role: "tool",
            tool_call_id: call.id,
            content: serialized.visible,
          });

          // [P-21] 跨轮死循环检测：warning 注入系统纠偏提示，break 置位标记使下一轮 planner 摘工具强制收口
          const doom = doomDetector.record({
            round: roundNumber,
            toolName: call.name,
            args,
            output: toolOutput,
            ...(toolError ? { error: toolError } : {}),
          });
          if (doom) {
            if (doom.severity === "break") doomLoopForceClose = true;
            recorder?.emit({
              agentId,
              round: roundNumber,
              source: {
                file: "frontend/client/runtime/ai/doom-loop.ts",
                fn: "DoomLoopDetector.record",
              },
              kind: "guardrail_event",
              title: `跨轮死循环检测（${doom.pattern} · ${doom.severity}）· ${call.name}`,
              data: {
                rule: "P-21_doom_loop_detected",
                toolName: call.name,
                pattern: doom.pattern,
                severity: doom.severity,
                repeatCount: doom.repeatCount,
                recentCalls: doom.recentCalls,
                injectedSystemPrompt: doom.message,
              },
            });
            if (doom.severity === "warning") {
              nextMessages.push({ role: "system", content: doom.message });
            }
          }
        }

        // 离开节点前把死循环快照序列化回状态，并根据是否存在待审批项决定下一跳是暂停还是直接回 planner
        return {
          seq,
          messages: nextMessages,
          pendingToolCalls: [],
          pendingApprovals: nextPendingApprovals,
          doomLoopForceClose,
          doomSnapshot: doomDetector.exportSnapshot(),
          phase: nextPendingApprovals.length > 0 ? "awaiting_approval" : "planning",
        };
      },
      {
        label: "Executor 执行工具与审批分流",
        role: "executor",
        source: {
          file: "frontend/client/runtime/ai/chat-agent.ts",
          fn: "runChatAgentTurn → execute_tools",
        },
      },
    )
    // ==================== 节点 3：apply_approval（HITL 断点唤醒后的审批结果回填节点） ====================
    // 本节点被挂在 `interruptBefore: ["apply_approval"]` 之后，只有当用户操作审批卡片并经 `/resume` 注入
    // `approvalResolutions` 唤醒线程后才会真正执行。
    .addNode(
      "apply_approval",
      async (state) => {
        doomDetector.importSnapshot(state.doomSnapshot);
        const roundNumber = Math.max(1, state.round);
        let seq = state.seq;
        let doomLoopForceClose = state.doomLoopForceClose;
        const nextMessages: ChatMessage[] = [...state.messages];
        const remainingPending: PendingToolApproval[] = [];
        const resolutions = state.approvalResolutions ?? [];

        for (const pending of state.pendingApprovals) {
          // 同时支持按 `toolCallId` 或后端动作卡片 `cardId` 匹配审批结果；
          // 并行双卡分步审批时，尚未收到结果的卡片保留在 `remainingPending`，随后会再次暂停等待用户确认剩余卡片
          const matched = resolutions.find(
            (res) =>
              (res.toolCallId && res.toolCallId === pending.toolCallId) ||
              (res.cardId && pending.cardId && res.cardId === pending.cardId),
          );
          if (!matched) {
            remainingPending.push(pending);
            continue;
          }

          let toolOutput: unknown;
          let toolError = "";
          if (matched.status === "cancelled") {
            // 用户明确取消：显式告知模型尊重决定，禁止反复重弹相同审批卡片
            toolOutput = {
              cancelled_by_user: true,
              tool: pending.toolName,
              note: "用户已取消该工具调用。请尊重用户决定，不要重复发起相同调用，结合已有信息调整方案或直接向用户说明。",
            };
          } else if (matched.status === "partial_failed") {
            toolError = matched.error || "部分步骤执行失败";
            const rawOut =
              matched.output && typeof matched.output === "object" && !Array.isArray(matched.output)
                ? (matched.output as Record<string, unknown>)
                : {};
            toolOutput = {
              ...rawOut,
              partial_failed: true,
              error: toolError,
              note: "部分步骤或子项已真实落库成功（严禁重复执行已完成项），剩余部分失败。请结合真实执行结果调整后续方案、针对剩余项重新编排或向用户清晰汇报。",
            };
          } else if (matched.status === "failed") {
            toolError = matched.error || "工具执行失败";
            const rawOut =
              matched.output && typeof matched.output === "object" && !Array.isArray(matched.output)
                ? (matched.output as Record<string, unknown>)
                : {};
            toolOutput = { ...rawOut, error: toolError };
          } else {
            // 用户确认执行成功：检查用户是否在卡片上修改过原始参数（例如改写了 SQL 条件），
            // 若发生改参则显式注入 `user_modified_arguments` 与 `executed_arguments` 避免模型按旧参数误读结果
            const argsModified =
              matched.executedArgs !== undefined &&
              safeJsonStringify(matched.executedArgs) !== safeJsonStringify(pending.args);
            const rawOut = matched.output !== undefined ? matched.output : { ok: true };
            toolOutput =
              argsModified && rawOut && typeof rawOut === "object" && !Array.isArray(rawOut)
                ? {
                    ...(rawOut as Record<string, unknown>),
                    user_modified_arguments: true,
                    executed_arguments: matched.executedArgs,
                  }
                : rawOut;
          }

          const serialized = serializeToolOutput(toolOutput);
          const summaryText = summarizeResolutionResult(pending, matched);

          seq += 1;
          const resumeStep: ChatAgentStep = {
            id: `step-${seq}`,
            kind: pending.kind,
            title: `断点回填 · ${pending.label}`,
            subtitle: pending.kind === "mcp" ? pending.serverName || "MCP" : pending.category,
            tool_name: pending.toolName,
            ...(pending.serverName ? { server_name: pending.serverName } : {}),
            duration_ms: 1,
            status: matched.status === "failed" ? "error" : "completed",
            summary: summaryText,
            detail: safeJsonStringify({
              tool_call_id: pending.toolCallId,
              card_id: pending.cardId,
              status: matched.status,
              args: matched.executedArgs ?? pending.args,
              result: toolOutput,
            }).slice(0, 4000),
          };
          steps.push(resumeStep);
          options.emit({ type: "step_start", step: { ...resumeStep, status: "running" } });
          options.emit({ type: "step_done", step: resumeStep });

          const toolDef = toolMap.get(pending.toolName);
          recorder?.emit({
            agentId,
            round: roundNumber,
            durationMs: 1,
            source: resolveChatToolSource(pending.toolName, toolDef),
            kind: "tool_execution",
            title: `断点回填审批结果 · ${pending.toolName}（${matched.status}）`,
            data: {
              resumedApproval: true,
              resolutionStatus: matched.status,
              threadId,
              cardId: pending.cardId,
              toolCallId: pending.toolCallId,
              name: pending.toolName,
              label: pending.label,
              category: pending.category,
              kind: pending.kind,
              ...(pending.serverName ? { serverName: pending.serverName } : {}),
              rawArguments: pending.rawArguments,
              args: matched.executedArgs ?? pending.args,
              rawResult: toolOutput,
              rawChars: serialized.raw.length,
              modelVisibleContent: serialized.visible,
              modelVisibleChars: serialized.visible.length,
              truncated: serialized.truncated,
              summary: summaryText,
              ...(toolError ? { error: toolError } : {}),
            },
          });

          if (serialized.truncated) {
            recorder?.emit({
              agentId,
              round: roundNumber,
              source: {
                file: "frontend/client/runtime/ai/chat-agent.ts",
                fn: "serializeToolOutput",
              },
              kind: "guardrail_event",
              title: `断点回填工具 ${pending.toolName} 返回超 ${MAX_TOOL_OUTPUT_CHARS} 字符，已包装为合法 JSON 截断对象`,
              data: {
                rule: "P-01_tool_output_json_truncation",
                toolName: pending.toolName,
                originalChars: serialized.raw.length,
                limitChars: MAX_TOOL_OUTPUT_CHARS,
                rawResult: toolOutput,
                modelVisibleContent: serialized.visible,
              },
            });
          }

          // 将真实观测精确回填回原 `tool_call_id`，闭合 OpenAI Function Calling 对话协议
          nextMessages.push({
            role: "tool",
            tool_call_id: pending.toolCallId,
            content: serialized.visible,
          });

          // 仅非用户主动取消的真实执行结果计入跨轮死循环检测（用户主动取消不属于模型死循环）
          if (matched.status !== "cancelled") {
            const doom = doomDetector.record({
              round: roundNumber,
              toolName: pending.toolName,
              args: matched.executedArgs ?? pending.args,
              output: toolOutput,
              ...(toolError ? { error: toolError } : {}),
            });
            if (doom) {
              if (doom.severity === "break") doomLoopForceClose = true;
              recorder?.emit({
                agentId,
                round: roundNumber,
                source: {
                  file: "frontend/client/runtime/ai/doom-loop.ts",
                  fn: "DoomLoopDetector.record",
                },
                kind: "guardrail_event",
                title: `跨轮死循环检测（${doom.pattern} · ${doom.severity}）· ${pending.toolName}`,
                data: {
                  rule: "P-21_doom_loop_detected",
                  toolName: pending.toolName,
                  pattern: doom.pattern,
                  severity: doom.severity,
                  repeatCount: doom.repeatCount,
                  recentCalls: doom.recentCalls,
                  injectedSystemPrompt: doom.message,
                },
              });
              if (doom.severity === "warning") {
                nextMessages.push({ role: "system", content: doom.message });
              }
            }
          }
        }

        // 清空本轮已消费的 `approvalResolutions`，防止后续再遇新断点时误复用旧裁决
        return {
          seq,
          messages: nextMessages,
          pendingApprovals: remainingPending,
          approvalResolutions: [],
          doomLoopForceClose,
          doomSnapshot: doomDetector.exportSnapshot(),
          phase: remainingPending.length > 0 ? "awaiting_approval" : "planning",
        };
      },
      {
        label: "HITL 审批回填与断点恢复",
        role: "executor",
        source: {
          file: "frontend/client/runtime/ai/chat-agent.ts",
          fn: "runChatAgentTurn → apply_approval",
        },
      },
    )
    // ==================== 状态图有向边装配 ====================
    .addEdge(GRAPH_START, "planner", "开始主对话推理")
    .addConditionalEdges(
      "planner",
      (state) => (state.phase === "completed" ? "finalize" : "execute_tools"),
      { finalize: GRAPH_END, execute_tools: "execute_tools" },
    )
    .addConditionalEdges(
      "execute_tools",
      (state) => (state.pendingApprovals.length > 0 ? "await_approval" : "planner"),
      { await_approval: "apply_approval", planner: "planner" },
    )
    .addConditionalEdges(
      "apply_approval",
      // 并行多卡场景：若还有未审批完的卡片则自环回到 apply_approval，利用 StateGraph 再次命中 interruptBefore 暂停
      (state) => (state.pendingApprovals.length > 0 ? "wait_more" : "planner"),
      { wait_more: "apply_approval", planner: "planner" },
    );

  // 组装初始对话消息窗口（仅在全新发起时生效；resume 模式下 StateGraph 会用检查点保存的完整 messages 覆盖之）
  // 当传入 hydrateImageById 时折叠为 attachment:// 轻量指针存入 state，防止 Checkpointer 64KB 截断与遥测膨胀
  const rawInitialMessages: ChatMessage[] = [
    { role: "system", content: options.system },
    ...options.history.slice(-CHAT_HISTORY_WINDOW).map((item) => ({
      role: item.role,
      content: item.content,
    })),
    { role: "user", content: options.userMessage },
  ];
  const initialMessages = options.hydrateImageById
    ? foldMessagesImagesForPersistence(rawInitialMessages, options.imageMetaById)
    : rawInitialMessages;

  const initialState: ChatAgentGraphState = {
    sessionId: options.sessionId || "",
    userMessage: extractChatMessageText(options.userMessage),
    messages: initialMessages,
    round: 0,
    toolRoundsExecuted: 0,
    seq: 0,
    pendingToolCalls: [],
    pendingApprovals: [],
    approvalResolutions: options.approvalResolutions ?? [],
    doomLoopForceClose: false,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    hasPromptTokens: false,
    hasCompletionTokens: false,
    usageRounds: 0,
    phase: "planning",
  };

  // 启动或恢复状态图：在 `apply_approval` 之前统一设置 HITL 审批断点
  const graphResult = await graph.invoke(initialState, {
    threadId,
    checkpointer,
    resume: Boolean(options.resume),
    interruptBefore: ["apply_approval"],
    ...(options.resume && options.approvalResolutions
      ? { statePatch: { approvalResolutions: options.approvalResolutions } }
      : {}),
    recorder,
    agentId,
    signal: options.signal,
  });

  const lastCheckpoint = graphResult.checkpoints[graphResult.checkpoints.length - 1];
  const usage = buildUsage(graphResult.state);

  // 中断出口：若模型未输出暂停说明则补发默认引导文案（含 SQL 代码块），并向前端发射 checkpoint(interrupted) 事件
  if (graphResult.status === "interrupted") {
    if (!segmentContent.trim() && proposals.length > 0) {
      const guidance = buildInterruptGuidanceText(graphResult.state.pendingApprovals, {
        completedAutonomousProposals: proposals.filter((p) =>
          Boolean(p.preview?.autonomous_receipt),
        ),
        isResume: Boolean(options.resume),
      });
      segmentContent = guidance;
      options.emit({ type: "text_delta", delta: guidance });
    }
    if (lastCheckpoint) {
      options.emit({
        type: "checkpoint",
        threadId,
        checkpointId: lastCheckpoint.checkpointId,
        status: "interrupted",
        pendingApprovals: graphResult.state.pendingApprovals.length,
      });
    }
    return {
      content: segmentContent.trim(),
      steps,
      proposals,
      usage,
      status: "interrupted",
      threadId,
      ...(lastCheckpoint ? { checkpointId: lastCheckpoint.checkpointId } : {}),
      ...(graphResult.resumedFromCheckpointId
        ? { resumedFromCheckpointId: graphResult.resumedFromCheckpointId }
        : {}),
      pendingApprovals: graphResult.state.pendingApprovals,
    };
  }

  // 若本次为断点续跑且最终顺利完结，补发 checkpoint(completed) 通知前端清除“断点等待中”状态
  if (lastCheckpoint && graphResult.resumedFromCheckpointId) {
    options.emit({
      type: "checkpoint",
      threadId,
      checkpointId: lastCheckpoint.checkpointId,
      status: "completed",
    });
  }

  return {
    content: segmentContent.trim(),
    steps,
    proposals,
    usage,
    status: "completed",
    threadId,
    ...(lastCheckpoint ? { checkpointId: lastCheckpoint.checkpointId } : {}),
    ...(graphResult.resumedFromCheckpointId
      ? { resumedFromCheckpointId: graphResult.resumedFromCheckpointId }
      : {}),
  };
}
