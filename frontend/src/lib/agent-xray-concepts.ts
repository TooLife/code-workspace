import type { AgentXRayEvent } from "../api/xray.ts";

export type AgentLayerId =
  | "L1_protocol"
  | "L2_context"
  | "L3_loop"
  | "L4_tools"
  | "L5_skills"
  | "L6_multi_agent"
  | "L7_hitl_plan"
  | "L8_guardrails";

export type AgentStudyTrackId = "architecture" | "tools" | "workflow" | "memory" | "multi_agent";

export type AgentStudyTrackMeta = {
  id: AgentStudyTrackId;
  labelZh: string;
  labelEn: string;
  focus: string;
};

export const AGENT_STUDY_TRACKS: AgentStudyTrackMeta[] = [
  {
    id: "architecture",
    labelZh: "核心架构",
    labelEn: "ReAct / Plan / Reflect",
    focus: "ReAct 循环、Plan-and-Execute、反思修订、死循环熔断与预算治理",
  },
  {
    id: "tools",
    labelZh: "工具工程",
    labelEn: "FC / Schema / Retry / MCP",
    focus: "Function Calling、JSON Schema 前置校验、MCP Client、指数退避重试与截断兜底",
  },
  {
    id: "workflow",
    labelZh: "工作流状态机",
    labelEn: "StateGraph / Checkpointer",
    focus:
      "State / Node / Conditional Edge、磁盘 Checkpointer 断点恢复、HITL 门禁与 Workflow vs Agent 边界",
  },
  {
    id: "memory",
    labelZh: "记忆系统",
    labelEn: "Short / Long / Compact / Search",
    focus: "滑动窗口、自动 Compaction 摘要、跨会话长期记忆、SQL 历史检索与多模型路由",
  },
  {
    id: "multi_agent",
    labelZh: "多 Agent 协作",
    labelEn: "Planner / Supervisor / Worker",
    focus: "协调器波次派发、仓级 Sub-Agent 隔离执行、Critic 核验与外部 Coding Agent 交接",
  },
];

export type AgentLayerMeta = {
  id: AgentLayerId;
  order: number;
  titleZh: string;
  titleEn: string;
  tagline: string;
};

export type AgentConcept = {
  id: string;
  layer: AgentLayerId;
  track: AgentStudyTrackId;
  termEn: string;
  termZh: string;
  summary: string;
  whyItMatters: string;
  whatToObserve: string;
  studyNote: string;
  sourceFiles: string[];
  pitfallId?: string;
  match: (event: AgentXRayEvent) => boolean;
};

export const AGENT_LAYERS: AgentLayerMeta[] = [
  {
    id: "L1_protocol",
    order: 1,
    titleZh: "模型协议与流式通信层",
    titleEn: "LLM Gateway, Retry & Routing",
    tagline: "无状态 Chat Completions、SSE 分片重组、多模型角色分级路由与指数退避重试",
  },
  {
    id: "L2_context",
    order: 2,
    titleZh: "上下文工程与记忆管理层",
    titleEn: "Context Engineering & Memory",
    tagline: "滑动窗口、自动 Compaction 摘要、跨会话长期记忆召回与 SQL 历史对话检索",
  },
  {
    id: "L3_loop",
    order: 3,
    titleZh: "核心推理循环与预算层",
    titleEn: "ReAct Loop, Budget & Doom-Loop",
    tagline: "Reason → Act → Observe 迭代、四维预算治理、跨轮死循环检测与预留窗口收口",
  },
  {
    id: "L4_tools",
    order: 4,
    titleZh: "工具工程与输出治理层",
    titleEn: "Tool Use, Schema, MCP & Guard",
    tagline: "Function Calling、JSON Schema 前置校验、本机 MCP Client、合法 JSON 截断与去重限流",
  },
  {
    id: "L5_skills",
    order: 5,
    titleZh: "技能系统与上下文隔离层",
    titleEn: "Skills, Sandbox & Agent Handoff",
    tagline: "渐进披露轻索引、内置/声明式 Isolated Skill 沙盒与外部 Coding Agent 交接回流",
  },
  {
    id: "L6_multi_agent",
    order: 6,
    titleZh: "多智能体编排层",
    titleEn: "Multi-Agent Supervisor-Worker",
    tagline: "Planner / Supervisor / Executor / Critic 角色协同、波次并发与异常隔离汇总",
  },
  {
    id: "L7_hitl_plan",
    order: 7,
    titleZh: "规划、人机协同与状态机层",
    titleEn: "StateGraph, Checkpointer & HITL",
    tagline: "LangGraph 风格 StateGraph 与磁盘 Checkpointer、Plan-and-Execute 依赖绑定与 HITL 审批",
  },
  {
    id: "L8_guardrails",
    order: 8,
    titleZh: "确定性护栏与防幻觉层",
    titleEn: "Grounding, Evidence Ledger & Critic",
    tagline: "证据账本防幻觉核验、Evaluator/Critic 反思自动修订与白名单修订保护",
  },
];

function ruleOf(event: AgentXRayEvent): string {
  return typeof event.data.rule === "string" ? event.data.rule : "";
}

function toolNameOf(event: AgentXRayEvent): string {
  if (typeof event.data.toolName === "string" && event.data.toolName) return event.data.toolName;
  if (typeof event.data.name === "string" && event.data.name) return event.data.name;
  return "";
}

export const AGENT_CONCEPTS: AgentConcept[] = [
  // L1: Protocol, Routing & Resilience
  {
    id: "stateless_wire_replay",
    layer: "L1_protocol",
    track: "architecture",
    termEn: "Stateless LLM Wire Replay",
    termZh: "无状态报文逐轮重发",
    summary: "LLM 网关本身无状态，每一轮都必须把历史 messages[] 连同最新 tool 结果整包重发。",
    whyItMatters:
      "决定多轮工具调用的 Token 成本为什么呈二次方增长（5 轮调用的总输入 Token 往往是首轮的 5~10 倍），也是 KV Cache 前缀命中的核心基础。",
    whatToObserve:
      "在「LLM 报文 (Wire)」里对比 Round 1 → Round 2 的 messages[] 条数与 promptTokens 增幅，留意标有「本轮新增」的消息。",
    studyNote:
      "为什么 System Prompt 与 Tools Schema 要保持前缀稳定？因为固定前缀能最大化命中模型服务端的 Prompt Cache。",
    sourceFiles: ["frontend/client/runtime/ai/llm-client.ts"],
    match: (ev) => ev.kind === "llm_request",
  },
  {
    id: "reasoning_stream_channel",
    layer: "L1_protocol",
    track: "tools",
    termEn: "Reasoning & SSE Delta Assembly",
    termZh: "推理思考链与流式分片重组",
    summary: "同时解析 reasoning_content / reasoning 思考流、正文流与分片到达的 tool_calls 参数。",
    whyItMatters:
      "不同模型网关对推理字段和流式工具调用的分片协议并不统一，协议适配层必须屏蔽差异并保留 finish_reason 与 usage。",
    whatToObserve:
      "查看 llm_response 中的 thinkingChars、sseChunkCount、finishReason（stop vs tool_calls）以及估算与网关实测 Token 的偏差。",
    studyNote:
      "流式 tool_calls 的 arguments 是按 index 分片到达的，必须在 SSE 结束后再 JSON.parse，同时兼容非 SSE 网关的 JSON 降级返回。",
    sourceFiles: ["frontend/client/runtime/ai/llm-client.ts"],
    pitfallId: "P-07",
    match: (ev) => ev.kind === "llm_response",
  },
  {
    id: "model_tiered_routing",
    layer: "L1_protocol",
    track: "memory",
    termEn: "Multi-Model Role Tiered Routing",
    termZh: "多模型角色分级路由",
    summary:
      "按任务角色（chat / coordinator / worker / compact）自动路由到不同成本与能力档位的本机模型 Profile。",
    whyItMatters:
      "用强推理模型做规划与汇总（coordinator），用高性价比快速模型跑多仓并行子代理（worker）与上下文压缩（compact），兼顾质量、时延与成本。",
    whatToObserve:
      "查看 memory_event (phase=model_routing) 与 context_assembled 中的 modelRole / modelProfileId。",
    studyNote:
      "路由失败或未配置专职档位时必须平滑回退到默认主模型，且每档模型都能单独测试连通性与上下文窗口上限。",
    sourceFiles: ["frontend/client/runtime/ai/model-router.ts", "frontend/client/agent-routes.ts"],
    match: (ev) =>
      (ev.kind === "memory_event" && ev.data.phase === "model_routing") ||
      (ev.kind === "context_assembled" && typeof ev.data.modelRole === "string"),
  },
  {
    id: "backoff_retry_resilience",
    layer: "L1_protocol",
    track: "tools",
    termEn: "Exponential Backoff & Jitter Retry",
    termZh: "瞬态错误指数退避与抖动重试",
    summary:
      "对 LLM 网关与幂等 MCP 请求的 HTTP 429/408/5xx 及瞬态断链按指数退避 + 随机抖动（或 Retry-After）自动重试，绝不重试 400/401/403 或用户取消。",
    whyItMatters:
      "多轮 Agent 与并发 Sub-Agent 极易遇到网关限流（429）或 502 抖动；不做退避重试会前功尽弃，不做错误分类盲目重试 4xx 则会雪崩。",
    whatToObserve:
      "在「护栏与账本」中查看 P-20_llm_backoff_retry 记录的 attempt、status、delayMs 与 backoffStrategy。",
    studyNote:
      "重试设计三原则：只重试瞬态/幂等错误、必须叠加 Jitter 防惊群效应、绝不超过调用方剩余 deadline。",
    sourceFiles: [
      "frontend/client/runtime/ai/retry.ts",
      "frontend/client/runtime/ai/llm-client.ts",
      "frontend/client/runtime/mcp/client.ts",
    ],
    pitfallId: "P-20",
    match: (ev) => ruleOf(ev) === "P-20_llm_backoff_retry",
  },

  // L2: Context & Memory
  {
    id: "context_window_assembly",
    layer: "L2_context",
    track: "memory",
    termEn: "Context Engineering & Sliding Window",
    termZh: "上下文组装与滑动窗口",
    summary:
      "在进入模型前将 System、Rules、长期记忆、压缩记忆、Skill 索引、@ 引用与最近 16 条历史拼装进有限上下文窗口。",
    whyItMatters:
      "上下文既是模型唯一的工作内存也是最大成本项；放太多会稀释注意力并超窗，放太少会丢关键状态。",
    whatToObserve:
      "在 Wire 视图顶部展开 Context Assembled，核对哪些历史消息被标为「已滑出窗口」，以及系统自动回写的 [历史操作卡片状态]。",
    studyNote:
      "短期记忆不只是 messages[]，还必须把操作卡片执行结果（succeeded/failed/实体 ID）回写进历史，否则下一轮模型不知道上次改成功没有。",
    sourceFiles: ["frontend/client/agent-routes.ts", "frontend/client/runtime/ai/context-usage.ts"],
    pitfallId: "P-02",
    match: (ev) => ev.kind === "context_assembled",
  },
  {
    id: "session_compaction_memory",
    layer: "L2_context",
    track: "memory",
    termEn: "Auto/Manual Context Compaction",
    termZh: "会话自动压缩与确定性降级兜底",
    summary:
      "当未压缩历史超出窗口或上下文占比超 70% 时，由 compact 档位模型增量折叠早期对话并落库 summary_md；LLM 异常时降级为确定性摘录。",
    whyItMatters:
      "长会话单靠滑动窗口硬裁剪会丢失早期需求编号、决策约束与实体 ID；持久化增量压缩既控 Token 又防丢信息。",
    whatToObserve:
      "查看 memory_event (phase=compaction) 与 P-18 护栏事件中的 foldedCount、uptoSeq、savedTokens 及 usedFallback。",
    studyNote:
      "Compaction 要记录 summary_upto_seq 指针避免重复压缩，同时保留最近 N 条原话保证当前轮次细节不失真。",
    sourceFiles: [
      "frontend/client/runtime/ai/compaction.ts",
      "backend/app/modules/chats/models.py",
    ],
    pitfallId: "P-18",
    match: (ev) =>
      (ev.kind === "memory_event" && ev.data.phase === "compaction") ||
      ruleOf(ev).startsWith("P-18_") ||
      (ev.kind === "context_assembled" && Boolean(ev.data.compaction)),
  },
  {
    id: "long_term_memory_history_search",
    layer: "L2_context",
    track: "memory",
    termEn: "Long-Term Memory & SQL History Recall",
    termZh: "跨会话长期记忆与 SQL 历史检索",
    summary:
      "本机持久化偏好/事实/决策/教训（自动去重 + 置顶/实体/双字匹配召回），并支持经由后端 SQL WHERE 下推检索全量跨会话历史消息。",
    whyItMatters:
      "解决“换个新对话就失忆”和“上周讨论过的方案找不回”两大痛点；压缩时还能把结构化决策自动沉淀到长期记忆。",
    whatToObserve:
      "查看 memory_event 中 phase=recall / save / history_search 的命中得分、匹配词与 SQL 检索片段。",
    studyNote:
      "即使不引入向量库，结构化长期记忆（偏好/决策/事实分类）+ SQL 条件下推历史检索也能以极低运维成本覆盖大部分工程记忆需求。",
    sourceFiles: [
      "frontend/client/runtime/ai/long-term-memory.ts",
      "backend/app/modules/chats/service.py",
      "frontend/client/agent-tools.ts",
    ],
    match: (ev) =>
      (ev.kind === "memory_event" &&
        ["recall", "save", "history_search", "extract"].includes(String(ev.data.phase || ""))) ||
      ["search_chat_history", "search_long_term_memory", "save_long_term_memory"].includes(
        toolNameOf(ev),
      ),
  },
  {
    id: "compact_catalog_pruning",
    layer: "L2_context",
    track: "memory",
    termEn: "Adaptive Context Pruning",
    termZh: "自适应目录裁剪防膨胀",
    summary:
      "当本机可检索仓库超过阈值（8 仓）时自动裁剪弱匹配词与长描述，按需再由 list_repos 补查。",
    whyItMatters:
      "防止初始 User Prompt 在几十个仓库下过肥，把宝贵上下文预算留给真正的源码切片与契约证据。",
    whatToObserve: "查看 guardrail_event 中 P-15_compact_repo_catalog 记录的仓库数与裁剪字段。",
    studyNote:
      "上下文裁剪应遵循“先目录摘要、再按需展开”（Progressive Disclosure）原则，避免一次性把全量元数据塞入首轮 Prompt。",
    sourceFiles: ["frontend/client/skills/builtin/code-search/skill.ts"],
    pitfallId: "P-15",
    match: (ev) => ruleOf(ev) === "P-15_compact_repo_catalog",
  },

  // L3: ReAct Loop, Budget & Doom Loop
  {
    id: "react_budget_loop",
    layer: "L3_loop",
    track: "architecture",
    termEn: "ReAct Loop & 4D Budget Governance",
    termZh: "ReAct 循环与四维预算治理",
    summary:
      "模型按 Reason → Tool Act → Observe 循环迭代，同时受轮次、Token、墙钟时间与连续失败次数四维约束。",
    whyItMatters: "没有硬预算的 Agent 遇到脏数据或死循环会无限烧 Token 直到网关超时崩溃。",
    whatToObserve:
      "在「护栏与账本」的四维预算表里观察每轮 tokens / toolRounds / remainingMs / failures 的实时水位变化。",
    studyNote:
      "ReAct 的本质是 while(true) 状态转移：只要模型输出 tool_calls 就执行工具并回写 role=tool，直到返回自然语言或触达预算护栏。",
    sourceFiles: [
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/runtime/ai/agent-loop.ts",
    ],
    pitfallId: "P-06",
    match: (ev) => ev.kind === "budget_tick" || ev.kind === "agent_start",
  },
  {
    id: "doom_loop_detection",
    layer: "L3_loop",
    track: "architecture",
    termEn: "Cross-Round Semantic Doom-Loop Guard",
    termZh: "跨轮语义死循环检测与熔断",
    summary:
      "跨轮追踪 (tool, 规范化参数, 结果哈希)，识别完全相同参数重复调用、连续工具报错与连续空查打转；首次注入纠偏警告，再次触发即自动熔断收口。",
    whyItMatters:
      "单轮去重拦不住“第 1 轮查 A 返回空 → 第 2 轮微调再查 A 返回空 → 第 3 轮继续空查”的跨轮死循环，必须用语义指纹尽早止损。",
    whatToObserve:
      "查看 P-21_doom_loop_detected 与 P-21_doom_loop_forced_close 中的 pattern、repeatCount 与 recentCalls。",
    studyNote:
      "无限循环治理要分层：单轮防扇出/去重（P-06）+ 跨轮模式检测（P-21）+ 最大轮次/Token/时间硬熔断（P-15）。",
    sourceFiles: [
      "frontend/client/runtime/ai/doom-loop.ts",
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/runtime/ai/agent-loop.ts",
    ],
    pitfallId: "P-21",
    match: (ev) => ruleOf(ev).startsWith("P-21_"),
  },
  {
    id: "graceful_termination",
    layer: "L3_loop",
    track: "architecture",
    termEn: "Budget-Aware Graceful Termination",
    termZh: "预留窗口无工具优雅收口",
    summary:
      "临近超时（reserveMs）或达轮次/Token 上限时，清零过场话、摘除 tools 并注入系统收口指令，逼出最终总结。",
    whyItMatters:
      "如果触限直接硬中断，前面几十轮读码成果会全部白费，甚至误把「发起第二波：」这类过场话当终稿返回。",
    whatToObserve:
      "关注 P-15_forced_close 与 P-15_tool_round_preamble_cleared，对比注入的隐形 system 指令与收口后的完整答复。",
    studyNote:
      "优雅收口比硬抛 Timeout 更有工程价值：预留 20%~25% 墙钟时间摘除 tools，让模型把已采集的真实证据整理成可用交付物。",
    sourceFiles: [
      "frontend/client/runtime/ai/agent-loop.ts",
      "frontend/client/runtime/ai/chat-agent.ts",
    ],
    pitfallId: "P-15",
    match: (ev) =>
      ruleOf(ev) === "P-15_forced_close" ||
      ruleOf(ev) === "P-15_tool_round_preamble_cleared" ||
      ruleOf(ev) === "P-06_max_rounds_forced_answer",
  },
  {
    id: "empty_reply_synthesis",
    layer: "L3_loop",
    track: "architecture",
    termEn: "Empty-Content Synthesis Fallback",
    termZh: "推理模型空正文兜底合成",
    summary:
      "推理模型有时只输出 reasoning_content 而 content 为空，系统自动追加无工具收口调用补出正文。",
    whyItMatters: "消除生产环境高频出现的“思考了半天但回复空白”体验故障。",
    whatToObserve: "查看 P-07 护栏事件以及紧随其后的 synthesis=true LLM 请求。",
    studyNote:
      "面对推理模型（DeepSeek-R1/GLM 思考模式），必须把“空 content + 有 tool 历史”视为可恢复异常并做无工具二次合成。",
    sourceFiles: [
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/skills/builtin/code-search/skill.ts",
    ],
    pitfallId: "P-07",
    match: (ev) => ruleOf(ev).startsWith("P-07_"),
  },

  // L4: Tool Engineering & MCP
  {
    id: "function_calling_execution",
    layer: "L4_tools",
    track: "tools",
    termEn: "Function Calling & Query Pushdown",
    termZh: "结构化工具调用与查询下推",
    summary:
      "模型基于 JSON Schema 生成结构化参数，客户端在本机或后端执行确定性工具并将结果以 role=tool 回注。",
    whyItMatters:
      "Agent 能力的上限由工具边界决定；把高频业务筛选条件做成一等参数（查询下推）才能避免模型盲目穷举。",
    whatToObserve:
      "在执行树和全量事件流中核对每次工具的入参 args、耗时 durationMs、原始返回 rawChars 与模型实际所见内容。",
    studyNote:
      "好工具的设计标准：单一职责、参数语义清晰、筛选条件下推到查询层、返回紧凑且对模型友好的结构化 JSON。",
    sourceFiles: [
      "frontend/client/agent-tools.ts",
      "frontend/client/skills/shared-tools/code-search-tools.ts",
    ],
    pitfallId: "P-05",
    match: (ev) => ev.kind === "tool_execution",
  },
  {
    id: "json_schema_arg_guard",
    layer: "L4_tools",
    track: "tools",
    termEn: "Runtime JSON Schema Argument Validation",
    termZh: "工具入参 JSON Schema 运行时前置校验",
    summary:
      "在 execute 执行前统一按工具声明的 JSON Schema 校验必填项、类型、枚举、数值与数组边界，不合规参数直接拦截并返回可自纠的错误结构。",
    whyItMatters:
      "LLM 生成参数偶尔漏字段或类型漂移（把数组写成字符串）；前置拦截可防止脏参数打入业务接口并引导模型下一轮秒级自修。",
    whatToObserve:
      "查看 P-19_tool_schema_validation 护栏事件中的 args、schema 与 validationErrors 逐条明细。",
    studyNote:
      "把参数校验留在统一运行时拦截层而非散落到每个业务函数，是工具系统可扩展的关键工程边界。",
    sourceFiles: [
      "frontend/client/runtime/ai/schema-validator.ts",
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/runtime/ai/agent-loop.ts",
    ],
    pitfallId: "P-19",
    match: (ev) => ruleOf(ev) === "P-19_tool_schema_validation",
  },
  {
    id: "mcp_local_client_protocol",
    layer: "L4_tools",
    track: "tools",
    termEn: "Local MCP Client (stdio & Streamable HTTP)",
    termZh: "本机 MCP Client 与读写分层鉴权",
    summary:
      "原生实现 JSON-RPC 2.0 MCP 协议（stdio 子进程 + Streamable HTTP），自动发现外部工具；只读工具直执，写工具强制走 call_mcp_tool 确认卡片。",
    whyItMatters:
      "通过标准 MCP 协议把数据库、文档、工单等外部工具热插拔到本机客户端，同时严守密钥不上传服务端与写操作 HITL 安全红线。",
    whatToObserve:
      "查看 kind=mcp 的 tool_execution（serverName / toolName）、mcp_search_tools 渐进发现以及 call_mcp_tool 动作卡片。",
    studyNote:
      "当接入多个 MCP Server 工具总数超 16 个时，自动折叠为 mcp_search_tools 按需发现，防止工具 Schema 撑爆上下文窗口。",
    sourceFiles: ["frontend/client/runtime/mcp/client.ts", "frontend/client/mcp-routes.ts"],
    match: (ev) =>
      (ev.kind === "tool_execution" &&
        (ev.data.kind === "mcp" ||
          toolNameOf(ev).startsWith("mcp__") ||
          toolNameOf(ev) === "mcp_search_tools")) ||
      (ev.kind === "action_execution" &&
        (ev.data.intent === "call_mcp_tool" || ev.data.intent === "upsert_mcp_server")) ||
      (ev.kind === "context_assembled" && Number(ev.data.mcpToolsCount || 0) > 0),
  },
  {
    id: "structured_truncation",
    layer: "L4_tools",
    track: "tools",
    termEn: "Valid-JSON Tool Output Truncation",
    termZh: "合法 JSON 结构化截断包装",
    summary:
      "工具返回超过阈值时，不直接暴力切字符串，而是包装为合法 JSON { truncated: true, hint, preview }。",
    whyItMatters:
      "半截非法 JSON 会诱发模型误以为解析失败而陷入无限重试死循环；附带 hint 能引导模型缩小查询范围。",
    whatToObserve:
      "在「护栏与账本」或「全量事件流」中左右对比「工具真实原始返回」与「实际喂回给 LLM 的截断包装」。",
    studyNote:
      "工程里给 LLM 看的截断必须“可解析 + 给指令（hint）”，而不是粗暴 slice 留下一堆未闭合引号和括号。",
    sourceFiles: [
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/runtime/ai/agent-loop.ts",
    ],
    pitfallId: "P-01",
    match: (ev) =>
      ruleOf(ev) === "P-01_tool_output_json_truncation" ||
      ruleOf(ev) === "P-01_loop_tool_output_truncation" ||
      (ev.kind === "tool_execution" && ev.data.truncated === true),
  },
  {
    id: "tool_dedupe_fanout",
    layer: "L4_tools",
    track: "tools",
    termEn: "Tool Deduplication & Fan-out Cap",
    termZh: "同轮去重与扇出限流",
    summary:
      "单轮并发调用超上限返回 { skipped: true }；同轮完全相同的 (name, args) 直接复用结果不重复执行。",
    whyItMatters: "防止模型单轮扇出几十个细碎调用或原地打转迅速耗尽预算。",
    whatToObserve:
      "查看 P-06_duplicate_tool_call_reused 与 P-06_max_tool_calls_per_round_skip 详情。",
    studyNote:
      "单轮限流与同轮去重解决“横向爆炸”，再配合 P-21 跨轮检测解决“纵向死循环”，形成二维防线。",
    sourceFiles: [
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/runtime/ai/agent-loop.ts",
    ],
    pitfallId: "P-06",
    match: (ev) =>
      ruleOf(ev) === "P-06_duplicate_tool_call_reused" ||
      ruleOf(ev) === "P-06_max_tool_calls_per_round_skip",
  },

  // L5: Skills & Agent Handoff
  {
    id: "progressive_disclosure_isolation",
    layer: "L5_skills",
    track: "architecture",
    termEn: "Progressive Disclosure & Context Isolation",
    termZh: "Skill 渐进披露与上下文隔离",
    summary:
      "主对话常驻仅暴露 Skill 轻索引；重型分析以 isolated 独立上下文跑完，只把精炼结论写回主对话。",
    whyItMatters:
      "避免多仓 diff 与大段源码撑爆主会话窗口，同时长耗时 Skill 脱离 HTTP SSE 断流在后台落库。",
    whatToObserve:
      "对比主对话 context_assembled 中的 skillIndexPrompt，以及隔离 Skill 启动后独立的 agentId 与预算体系。",
    studyNote:
      "这是应对复杂垂直场景的经典模式：主 Agent 管路由和对话连贯性，重活丢给独立隔离上下文执行完只返结论。",
    sourceFiles: ["frontend/client/skills/registry.ts", "frontend/client/skills/runner.ts"],
    pitfallId: "P-02",
    match: (ev) =>
      (ev.kind === "run_start" && ev.data.kind === "skill") ||
      (ev.kind === "context_assembled" && ev.data.mode === "isolated") ||
      ev.agentId.startsWith("skill:"),
  },
  {
    id: "declarative_isolated_skill",
    layer: "L5_skills",
    track: "tools",
    termEn: "Declarative Isolated Skill Sandbox",
    termZh: "声明式自定义 Isolated Skill 沙盒",
    summary:
      "用户无需写 TypeScript，只需配置 SKILL.md + 受控只读工具白名单（代码/工作台/MCP）与 model-role，即可在隔离循环中安全执行自定义技能。",
    whyItMatters:
      "把 Skill 扩展门槛降到纯配置级，同时通过只读工具白名单与 P-14 空技能校验守住权限与一致性边界。",
    whatToObserve:
      "查看 context_assembled 中 runner=declarative 时装配的 allowlistedTools 与 modelRole。",
    studyNote:
      "平台化 Agent 的关键：内置重型技能用代码编排（StateGraph），高频团队定制流程用受控白名单声明式配置。",
    sourceFiles: [
      "frontend/client/skills/declarative-runner.ts",
      "frontend/client/skills/skill-routes.ts",
    ],
    pitfallId: "P-14",
    match: (ev) => ev.kind === "context_assembled" && ev.data.runner === "declarative",
  },
  {
    id: "coding_agent_handoff_digest",
    layer: "L5_skills",
    track: "multi_agent",
    termEn: "External Coding Agent Handoff & Progress Digest",
    termZh: "外部 Coding Agent 交接与进度回流",
    summary:
      "启动本机 IDE/CLI 前写入 .cwm-handoff.md 任务交接单（含需求/验收项/分支），并有界只读提取 Claude/Codex/Cursor/OpenCode 会话进展回流工作台。",
    whyItMatters:
      "把“研发管理 Agent”与“写代码 Coding Agent”串成闭环：派活带着完整上下文，干活进度无需人工复制粘贴就能回查。",
    whatToObserve:
      "查看 get_workspace_progress_feedback、list_workspace_sessions 与 open_workspace_tool（write_handoff_brief）工具记录。",
    studyNote:
      "跨工具协作采用文件系统契约（容器目录外置 .cwm-handoff.md，不污染 Git）+ 有界尾读（readTail）保证安全且低内存。",
    sourceFiles: [
      "frontend/client/runtime/workspaces/handoff.ts",
      "frontend/client/runtime/agent-sessions/digest.ts",
      "frontend/client/agent-workflow-tools.ts",
    ],
    match: (ev) =>
      [
        "get_workspace_progress_feedback",
        "list_workspace_sessions",
        "propose_open_workspace_tool",
      ].includes(toolNameOf(ev)) ||
      (ev.kind === "action_execution" && ev.data.intent === "open_workspace_tool"),
  },

  // L6: Multi-Agent
  {
    id: "orchestrator_worker_waves",
    layer: "L6_multi_agent",
    track: "multi_agent",
    termEn: "Orchestrator-Worker Wave Dispatch",
    termZh: "波次并发多智能体编排",
    summary:
      "主协调器按波次并发派发仓级 Sub-Agent，各子代理在独立上下文深挖单仓并回传紧凑契约 JSON，接力触发下一波。",
    whyItMatters:
      "把跨仓库海量源码分析拆成可并发、可隔离失败、可按仓控预算的小单元，单仓超限不影响其他仓库。",
    whatToObserve:
      "在「执行树 (Tree)」展开 Wave 1 / Wave 2 下的每个 worker:<repo>，查看其内部轮次、inboundContracts 与 outboundContracts。",
    studyNote:
      "Supervisor-Worker 架构要点：父 Agent 只看结构化摘要不看子 Agent 原始读码噪音，靠契约字段（HTTP/RPC/MQ/DB）决定下一波派发。",
    sourceFiles: [
      "frontend/client/skills/builtin/code-search/skill.ts",
      "frontend/client/skills/builtin/code-search/repo-worker.ts",
    ],
    pitfallId: "P-16",
    match: (ev) =>
      ev.kind === "subagent_lifecycle" ||
      ev.wave !== undefined ||
      ev.agentId.startsWith("worker:") ||
      ruleOf(ev).startsWith("P-16_"),
  },
  {
    id: "multi_agent_role_contract",
    layer: "L6_multi_agent",
    track: "multi_agent",
    termEn: "Planner / Supervisor / Executor / Critic Roles",
    termZh: "多角色分工协作（规划·调度·执行·核验）",
    summary:
      "在隔离工作流中显式划分 Planner（任务拆解/提案）、Supervisor（范围规划与波次调度）、Executor（单仓子代理）与 Critic（证据核验与反思修订）职责。",
    whyItMatters:
      "单一 Prompt 很难同时做好全局拆解、深度取证与严格自我挑刺；角色隔离配合多模型路由能显著提高复杂任务上限。",
    whatToObserve:
      "在「执行树」与「流程图」观察不同 agentId 节点上标记的 role（supervisor / executor / critic / planner）。",
    studyNote:
      "多 Agent 不是把对话拆得越碎越好：只有当上下文需要隔离、任务可并行、或需要异构模型/独立裁判时才值得拆角色。",
    sourceFiles: [
      "frontend/client/skills/builtin/code-search/skill.ts",
      "frontend/client/skills/builtin/impact-analysis/skill.ts",
      "frontend/client/runtime/ai/reflection.ts",
    ],
    match: (ev) =>
      typeof ev.data.role === "string" &&
      ["planner", "supervisor", "executor", "critic"].includes(ev.data.role),
  },

  // L7: StateGraph Workflow, Checkpointer & HITL
  {
    id: "state_graph_checkpointer",
    layer: "L7_hitl_plan",
    track: "workflow",
    termEn: "StateGraph, Conditional Edges & Disk Checkpointer",
    termZh: "StateGraph 工作流与磁盘 Checkpointer 断点恢复",
    summary:
      "对齐 LangGraph 核心原语：共享 State、确定性 Node、Conditional Edge 条件分支、interruptBefore 暂停门禁，以及按 threadId 落盘的 Checkpointer 快照。",
    whyItMatters:
      "把“确定性编排（Workflow）”和“自主推理（Agent）”解耦组合：既支持零 LLM 成本条件短路（如 /conflict-check 零冲突秒 PASS），又能在节点异常或人工审批暂停后从检查点续跑。",
    whatToObserve:
      "在「流程图」与「护栏与账本」的 StateGraph 检查点时间线查看 graphId、threadId、checkpointId、edgeKind（conditional/interrupt）与 stateKeysChanged。",
    studyNote:
      "LangGraph 五件套对照：State（共享状态）+ Node（纯/异步节点）+ Edge/ConditionalEdge（路由边）+ Checkpointer（按 thread_id 持久化快照）+ Interrupt（HITL 中断恢复）。",
    sourceFiles: [
      "frontend/client/runtime/ai/state-graph.ts",
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/agent-routes.ts",
      "frontend/client/skills/builtin/conflict-check/skill.ts",
      "frontend/client/skills/builtin/code-search/skill.ts",
      "frontend/client/skills/builtin/impact-analysis/skill.ts",
    ],
    pitfallId: "P-22",
    match: (ev) => ev.kind === "graph_checkpoint" || ruleOf(ev) === "P-22_tool_approval_interrupt",
  },
  {
    id: "hitl_plan_execute",
    layer: "L7_hitl_plan",
    track: "workflow",
    termEn: "Plan-and-Execute & HITL Approval",
    termZh: "读写分离、DAG 任务计划与人工审批门禁",
    summary:
      "所有写/删操作经确认卡片交由用户核对；多步复合任务支持 depends_on 与 $task:* 上游产物绑定，高危或排期预览自动暂停确认。",
    whyItMatters:
      "自然语言存在歧义，将“生成提案权”留给模型、“最终落库/删盘执行权”锁在人工点击与确定性代码手里，是生产级 Agent 的安全底线。",
    whatToObserve:
      "在执行树和事件流中查看 action_execution 的 resolve_bindings（$task:* 替换前后）以及 P-10 暂停确认门禁。",
    studyNote:
      "Plan-and-Execute 把“规划期”和“执行期”分开：规划期一次性展示全貌供人工修改参数，执行期按 DAG 拓扑确定性落库。",
    sourceFiles: [
      "frontend/client/agent-action-executor.ts",
      "frontend/client/agent-task-plan-tool.ts",
    ],
    pitfallId: "P-10",
    match: (ev) => ev.kind === "action_execution" || ruleOf(ev).startsWith("P-10_"),
  },
  {
    id: "two_phase_partial_recovery",
    layer: "L7_hitl_plan",
    track: "workflow",
    termEn: "Two-Phase Idempotent Recovery",
    termZh: "跨端两阶段部分失败与单点重试",
    summary:
      "跨后端持久化与本机 Git 挂载/克隆/删除的两阶段操作失败时落为 partial_failed，保留第一阶段产物支持幂等单点续跑。",
    whyItMatters: "避免第二阶段出错后重头执行造成重复建库或丢失本机状态。",
    whatToObserve: "查看 P-11_two_phase_partial_failed 中持久化的阶段一产物与重试入参。",
    studyNote:
      "分布式/跨端写操作无法做单机事务时，用“状态机 + 保留一阶段结果 ID + 幂等续试标志（retryMaterialize/retryClone）”做 Saga 式恢复。",
    sourceFiles: ["frontend/client/agent-action-executor.ts", "frontend/client/agent-routes.ts"],
    pitfallId: "P-11",
    match: (ev) => ruleOf(ev) === "P-11_two_phase_partial_failed",
  },

  // L8: Grounding, Reflection & Verification
  {
    id: "evidence_ledger_grounding",
    layer: "L8_guardrails",
    track: "architecture",
    termEn: "Deterministic Evidence Ledger Grounding",
    termZh: "确定性证据账本防幻觉核验",
    summary:
      "工具每次实读/命中的仓库文件和行段写入确定性账本，终稿输出后自动逐条核验全部代码坐标，揪出未实读或编造路径。",
    whyItMatters:
      "仅靠 Prompt 写“严禁编造”无法杜绝幻觉，必须由确定性代码维护实证账本并在输出端做白名单交叉检验。",
    whatToObserve:
      "在「护栏与账本」底部的证据账本表格中核对实读文件清单与 verified / abbreviated / unverified 逐条核验结果。",
    studyNote:
      "可信 Agent 的核心原则：把可验证的不变量交给确定性代码校验，而不是赌模型自觉遵守 Prompt。",
    sourceFiles: [
      "frontend/client/runtime/code-search/evidence.ts",
      "frontend/client/skills/builtin/code-search/skill.ts",
    ],
    pitfallId: "P-08",
    match: (ev) => ev.kind === "evidence_ledger",
  },
  {
    id: "critic_reflection_loop",
    layer: "L8_guardrails",
    track: "architecture",
    termEn: "Evaluator-Critic Reflection & Auto-Revision Loop",
    termZh: "Evaluator / Critic 反思与自动修订闭环",
    summary:
      "确定性评估器检出未核验坐标或缩写路径后，自动触发有界 Critic 反思节点基于实读账本精准修订并二次复验；若修订未改善则安全回退初稿。",
    whyItMatters:
      "让校验从“事后打告警补丁”升级为“发现问题 → 反思重写 → 复验通过才放行”的完整闭环，同时零问题时直接短路零额外开销。",
    whatToObserve:
      "在「护栏与账本」的 Critic 反思评估面板查看 verdict（pass/revise）、改进前后的 unverified/abbreviated 数量变化与是否采纳。",
    studyNote:
      "反思循环必须有界（maxReflections=1~2）、受剩余时间预算约束、且坚持“无改善不覆盖（no-regression guard）”。",
    sourceFiles: [
      "frontend/client/runtime/ai/reflection.ts",
      "frontend/client/skills/builtin/code-search/skill.ts",
      "frontend/client/skills/builtin/impact-analysis/skill.ts",
    ],
    match: (ev) => ev.kind === "reflection_eval",
  },
  {
    id: "output_whitelist_and_prior_merge",
    layer: "L8_guardrails",
    track: "tools",
    termEn: "Whitelist Filter, Loose Parsing & Prior Merge",
    termZh: "白名单幻觉过滤、容错解析与修订保护",
    summary:
      "审查结果丢弃未知 SHA 与绝对路径；结构化输出容错剥离围栏与闲话；仓库摘要重生时并集保留用户手工修订。",
    whyItMatters:
      "模型输出天生存在格式漂移与细节编造，必须在解析层用确定性规则兜底，并尊重人工沉淀的领域知识。",
    whatToObserve:
      "在「护栏与账本」中查看 P-08 被丢弃的幻觉项/分段降级细节，以及 P-09 合并前后的业务画像对比。",
    studyNote:
      "解析 LLM 结构化输出不要裸跑 JSON.parse，要配合围栏剥离、平衡括号提取、字段白名单校验与人工修订并集保护。",
    sourceFiles: [
      "frontend/client/skills/builtin/staging-review/skill.ts",
      "frontend/client/skills/builtin/repo-summary/skill.ts",
    ],
    pitfallId: "P-08",
    match: (ev) => ruleOf(ev).startsWith("P-08_") || ruleOf(ev) === "P-09_repo_summary_prior_merge",
  },
];

export function conceptsForEvent(event: AgentXRayEvent): AgentConcept[] {
  return AGENT_CONCEPTS.filter((concept) => concept.match(event));
}

export type ConceptRunMatch = {
  concept: AgentConcept;
  matchedSeqs: number[];
};

export type RunArchitectureTechItem = {
  id: string;
  track: AgentStudyTrackId;
  label: string;
  detail: string;
  active: boolean;
  hitCount: number;
};

export function summarizeRunArchitecture(events: AgentXRayEvent[]): RunArchitectureTechItem[] {
  const count = (pred: (ev: AgentXRayEvent) => boolean) => events.filter(pred).length;
  const reactHits = count((ev) => ev.kind === "llm_request" || ev.kind === "budget_tick");
  const graphHits = count((ev) => ev.kind === "graph_checkpoint");
  const planHits = count(
    (ev) =>
      ev.kind === "action_execution" ||
      toolNameOf(ev) === "propose_task_plan" ||
      ruleOf(ev).startsWith("P-10_"),
  );
  const reflectionHits = count((ev) => ev.kind === "reflection_eval");
  const multiAgentHits = count(
    (ev) =>
      ev.kind === "subagent_lifecycle" || ev.wave !== undefined || ev.agentId.startsWith("worker:"),
  );
  const toolHits = count((ev) => ev.kind === "tool_execution");
  const mcpHits = count(
    (ev) =>
      (ev.kind === "tool_execution" &&
        (ev.data.kind === "mcp" || toolNameOf(ev).startsWith("mcp__"))) ||
      (ev.kind === "context_assembled" && Number(ev.data.mcpToolsCount || 0) > 0),
  );
  const memoryHits = count(
    (ev) =>
      ev.kind === "memory_event" ||
      (ev.kind === "context_assembled" &&
        Boolean(
          ev.data.compaction ||
          (ev.data.systemParts as Record<string, unknown> | undefined)?.longTermMemoryBlock,
        )),
  );
  const guardrailHits = count(
    (ev) => ev.kind === "guardrail_event" || ev.kind === "evidence_ledger",
  );

  return [
    {
      id: "arch_react",
      track: "architecture",
      label: "ReAct 推理循环",
      detail: "Reason → Act → Observe + 四维预算",
      active: reactHits > 0,
      hitCount: reactHits,
    },
    {
      id: "arch_state_graph",
      track: "workflow",
      label: "StateGraph + Checkpointer",
      detail: "Node / Conditional Edge / 磁盘快照",
      active: graphHits > 0,
      hitCount: graphHits,
    },
    {
      id: "arch_plan_hitl",
      track: "workflow",
      label: "Plan-and-Execute + HITL",
      detail: "DAG 依赖绑定 + 审批暂停门禁",
      active: planHits > 0,
      hitCount: planHits,
    },
    {
      id: "arch_multi_agent",
      track: "multi_agent",
      label: "Supervisor-Worker 多 Agent",
      detail: "波次并发派发 + 独立预算隔离",
      active: multiAgentHits > 0,
      hitCount: multiAgentHits,
    },
    {
      id: "arch_critic",
      track: "architecture",
      label: "Evaluator / Critic 反思闭环",
      detail: "证据账本评估 → 自动修订复验",
      active: reflectionHits > 0,
      hitCount: reflectionHits,
    },
    {
      id: "arch_tools_schema",
      track: "tools",
      label: "Function Calling & Schema Guard",
      detail: "前置 Schema 校验 + 截断 + 重试",
      active: toolHits > 0,
      hitCount: toolHits,
    },
    {
      id: "arch_mcp",
      track: "tools",
      label: "本机 MCP Client",
      detail: "stdio / HTTP JSON-RPC + 写工具确认",
      active: mcpHits > 0,
      hitCount: mcpHits,
    },
    {
      id: "arch_memory",
      track: "memory",
      label: "多层记忆 & 模型路由",
      detail: "滑动窗口 / Compaction / 长期记忆 / 历史检索",
      active: memoryHits > 0,
      hitCount: memoryHits,
    },
    {
      id: "arch_guardrails",
      track: "architecture",
      label: "确定性护栏与账本",
      detail: "P-01~P-22 护栏 + EvidenceLedger",
      active: guardrailHits > 0,
      hitCount: guardrailHits,
    },
  ];
}

export function analyzeRunConcepts(events: AgentXRayEvent[]): {
  matches: ConceptRunMatch[];
  litCount: number;
  totalCount: number;
  architectureStack: RunArchitectureTechItem[];
} {
  const matches: ConceptRunMatch[] = AGENT_CONCEPTS.map((concept) => ({
    concept,
    matchedSeqs: events.filter((ev) => concept.match(ev)).map((ev) => ev.seq),
  }));
  const litCount = matches.filter((m) => m.matchedSeqs.length > 0).length;
  return {
    matches,
    litCount,
    totalCount: AGENT_CONCEPTS.length,
    architectureStack: summarizeRunArchitecture(events),
  };
}
