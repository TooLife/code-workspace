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
  termEn: string;
  termZh: string;
  summary: string;
  whyItMatters: string;
  whatToObserve: string;
  sourceFiles: string[];
  pitfallId?: string;
  match: (event: AgentXRayEvent) => boolean;
};

export const AGENT_LAYERS: AgentLayerMeta[] = [
  {
    id: "L1_protocol",
    order: 1,
    titleZh: "模型协议与流式通信层",
    titleEn: "LLM Gateway & Streaming Protocol",
    tagline: "无状态 HTTP Chat Completions、SSE 分片重组、思考链兼容与取消传播",
  },
  {
    id: "L2_context",
    order: 2,
    titleZh: "上下文工程与记忆管理层",
    titleEn: "Context Engineering & Memory",
    tagline: "System/Rules/History 分桶、滑动窗口裁剪、历史卡片回写与追问锚点",
  },
  {
    id: "L3_loop",
    order: 3,
    titleZh: "核心推理循环与预算层",
    titleEn: "ReAct Loop & Budget Governance",
    tagline: "Reason → Act → Observe 迭代、四维预算水位与预留窗口优雅收口",
  },
  {
    id: "L4_tools",
    order: 4,
    titleZh: "工具工程与输出治理层",
    titleEn: "Tool Use, Schema & Output Guard",
    tagline: "Function Calling JSON Schema、合法 JSON 截断包装、去重与扇出限流",
  },
  {
    id: "L5_skills",
    order: 5,
    titleZh: "技能系统与上下文隔离层",
    titleEn: "Skills & Progressive Disclosure",
    tagline: "渐进披露轻索引、inline vs isolated 隔离执行与长任务异步持久化",
  },
  {
    id: "L6_multi_agent",
    order: 6,
    titleZh: "多智能体编排层",
    titleEn: "Multi-Agent Orchestrator-Worker",
    tagline: "协调器 + 波次并发仓级 Sub-Agent、入站/出站契约接力与子预算切分",
  },
  {
    id: "L7_hitl_plan",
    order: 7,
    titleZh: "规划、人机协同与状态机层",
    titleEn: "Plan-and-Execute & HITL Safety",
    tagline: "读写分离确认卡片、$task:* 上游依赖绑定、高危二次确认与两阶段单点重试",
  },
  {
    id: "L8_guardrails",
    order: 8,
    titleZh: "确定性护栏与防幻觉层",
    titleEn: "Grounding, Evidence Ledger & Verification",
    tagline: "代码实读证据账本、SHA/路径白名单过滤、容错 JSON 提取与人工修订保护",
  },
];

function ruleOf(event: AgentXRayEvent): string {
  return typeof event.data.rule === "string" ? event.data.rule : "";
}

export const AGENT_CONCEPTS: AgentConcept[] = [
  {
    id: "stateless_wire_replay",
    layer: "L1_protocol",
    termEn: "Stateless LLM Wire Replay",
    termZh: "无状态报文逐轮重发",
    summary: "LLM 网关本身无状态，每一轮都必须把历史 messages[] 连同最新 tool 结果整包重发。",
    whyItMatters:
      "决定多轮工具调用的 Token 成本为什么呈二次方增长（5 轮调用的总输入 Token 往往是首轮的 5~10 倍），也是 KV Cache 前缀命中的核心基础。",
    whatToObserve:
      "在「LLM 报文 (Wire)」里对比 Round 1 → Round 2 的 messages[] 条数与 promptTokens 增幅，留意标有「本轮新增」的消息。",
    sourceFiles: ["frontend/client/runtime/ai/llm-client.ts"],
    match: (ev) => ev.kind === "llm_request",
  },
  {
    id: "reasoning_stream_channel",
    layer: "L1_protocol",
    termEn: "Reasoning & SSE Delta Assembly",
    termZh: "推理思考链与流式分片重组",
    summary: "同时解析 reasoning_content / reasoning 思考流、正文流与分片到达的 tool_calls 参数。",
    whyItMatters:
      "不同模型网关对推理字段和流式工具调用的分片协议并不统一，协议适配层必须屏蔽差异并保留 finish_reason 与 usage。",
    whatToObserve:
      "查看 llm_response 中的 thinkingChars、sseChunkCount、finishReason（stop vs tool_calls）以及估算与网关实测 Token 的偏差。",
    sourceFiles: ["frontend/client/runtime/ai/llm-client.ts"],
    pitfallId: "P-07",
    match: (ev) => ev.kind === "llm_response",
  },
  {
    id: "context_window_assembly",
    layer: "L2_context",
    termEn: "Context Engineering & Sliding Window",
    termZh: "上下文组装与滑动窗口",
    summary:
      "在进入模型前将 System、Rules、Skill 索引、@ 引用与最近 16 条历史拼装进有限上下文窗口。",
    whyItMatters:
      "上下文既是模型唯一的工作内存也是最大成本项；放太多会稀释注意力并超窗，放太少会丢关键状态。",
    whatToObserve:
      "在 Wire 视图顶部展开 Context Assembled，核对哪些历史消息被标为「已滑出窗口」，以及系统自动回写的 [历史操作卡片状态]。",
    sourceFiles: ["frontend/client/agent-routes.ts", "frontend/client/runtime/ai/context-usage.ts"],
    pitfallId: "P-02",
    match: (ev) => ev.kind === "context_assembled",
  },
  {
    id: "compact_catalog_pruning",
    layer: "L2_context",
    termEn: "Adaptive Context Pruning",
    termZh: "自适应目录裁剪防膨胀",
    summary:
      "当本机可检索仓库超过阈值（8 仓）时自动裁剪弱匹配词与长描述，按需再由 list_repos 补查。",
    whyItMatters:
      "防止初始 User Prompt 在几十个仓库下过肥，把宝贵上下文预算留给真正的源码切片与契约证据。",
    whatToObserve: "查看 guardrail_event 中 P-15_compact_repo_catalog 记录的仓库数与裁剪字段。",
    sourceFiles: ["frontend/client/skills/builtin/code-search/skill.ts"],
    pitfallId: "P-15",
    match: (ev) => ruleOf(ev) === "P-15_compact_repo_catalog",
  },
  {
    id: "react_budget_loop",
    layer: "L3_loop",
    termEn: "ReAct Loop & 4D Budget Governance",
    termZh: "ReAct 循环与四维预算治理",
    summary:
      "模型按 Reason → Tool Act → Observe 循环迭代，同时受轮次、Token、墙钟时间与连续失败次数四维约束。",
    whyItMatters: "没有硬预算的 Agent 遇到脏数据或死循环会无限烧 Token 直到网关超时崩溃。",
    whatToObserve:
      "在「护栏与账本」的四维预算表里观察每轮 tokens / toolRounds / remainingMs / failures 的实时水位变化。",
    sourceFiles: [
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/runtime/ai/agent-loop.ts",
    ],
    pitfallId: "P-06",
    match: (ev) => ev.kind === "budget_tick" || ev.kind === "agent_start",
  },
  {
    id: "graceful_termination",
    layer: "L3_loop",
    termEn: "Budget-Aware Graceful Termination",
    termZh: "预留窗口无工具优雅收口",
    summary:
      "临近超时（reserveMs）或达轮次/Token 上限时，清零过场话、摘除 tools 并注入系统收口指令，逼出最终总结。",
    whyItMatters:
      "如果触限直接硬中断，前面几十轮读码成果会全部白费，甚至误把「发起第二波：」这类过场话当终稿返回。",
    whatToObserve:
      "关注 P-15_forced_close 与 P-15_tool_round_preamble_cleared，对比注入的隐形 system 指令与收口后的完整答复。",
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
    termEn: "Empty-Content Synthesis Fallback",
    termZh: "推理模型空正文兜底合成",
    summary:
      "推理模型有时只输出 reasoning_content 而 content 为空，系统自动追加无工具收口调用补出正文。",
    whyItMatters: "消除生产环境高频出现的“思考了半天但回复空白”体验故障。",
    whatToObserve: "查看 P-07 护栏事件以及紧随其后的 synthesis=true LLM 请求。",
    sourceFiles: [
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/skills/builtin/code-search/skill.ts",
    ],
    pitfallId: "P-07",
    match: (ev) => ruleOf(ev).startsWith("P-07_"),
  },
  {
    id: "function_calling_execution",
    layer: "L4_tools",
    termEn: "Function Calling & Tool Execution",
    termZh: "结构化工具调用与查询下推",
    summary:
      "模型基于 JSON Schema 生成结构化参数，客户端在本机或后端执行确定性工具并将结果以 role=tool 回注。",
    whyItMatters:
      "Agent 能力的上限由工具边界决定；把高频业务筛选条件做成一等参数（查询下推）才能避免模型盲目穷举。",
    whatToObserve:
      "在执行树和全量事件流中核对每次工具的入参 args、耗时 durationMs、原始返回 rawChars 与模型实际所见内容。",
    sourceFiles: [
      "frontend/client/agent-tools.ts",
      "frontend/client/skills/shared-tools/code-search-tools.ts",
    ],
    pitfallId: "P-05",
    match: (ev) => ev.kind === "tool_execution",
  },
  {
    id: "structured_truncation",
    layer: "L4_tools",
    termEn: "Valid-JSON Tool Output Truncation",
    termZh: "合法 JSON 结构化截断包装",
    summary:
      "工具返回超过阈值时，不直接暴力切字符串，而是包装为合法 JSON { truncated: true, hint, preview }。",
    whyItMatters:
      "半截非法 JSON 会诱发模型误以为解析失败而陷入无限重试死循环；附带 hint 能引导模型缩小查询范围。",
    whatToObserve:
      "在「护栏与账本」或「全量事件流」中左右对比「工具真实原始返回」与「实际喂回给 LLM 的截断包装」。",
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
    termEn: "Tool Deduplication & Fan-out Cap",
    termZh: "同轮去重与扇出限流",
    summary:
      "单轮并发调用超上限返回 { skipped: true }；同轮完全相同的 (name, args) 直接复用结果不重复执行。",
    whyItMatters: "防止模型单轮扇出几十个细碎调用或原地打转迅速耗尽预算。",
    whatToObserve:
      "查看 P-06_duplicate_tool_call_reused 与 P-06_max_tool_calls_per_round_skip 详情。",
    sourceFiles: [
      "frontend/client/runtime/ai/chat-agent.ts",
      "frontend/client/runtime/ai/agent-loop.ts",
    ],
    pitfallId: "P-06",
    match: (ev) =>
      ruleOf(ev) === "P-06_duplicate_tool_call_reused" ||
      ruleOf(ev) === "P-06_max_tool_calls_per_round_skip",
  },
  {
    id: "progressive_disclosure_isolation",
    layer: "L5_skills",
    termEn: "Progressive Disclosure & Context Isolation",
    termZh: "Skill 渐进披露与上下文隔离",
    summary:
      "主对话常驻仅暴露 Skill 轻索引；重型分析以 isolated 独立上下文跑完，只把精炼结论写回主对话。",
    whyItMatters:
      "避免多仓 diff 与大段源码撑爆主会话窗口，同时长耗时 Skill 脱离 HTTP SSE 断流在后台落库。",
    whatToObserve:
      "对比主对话 context_assembled 中的 skillIndexPrompt，以及隔离 Skill 启动后独立的 agentId 与预算体系。",
    sourceFiles: ["frontend/client/skills/registry.ts", "frontend/client/skills/runner.ts"],
    pitfallId: "P-02",
    match: (ev) =>
      (ev.kind === "run_start" && ev.data.kind === "skill") ||
      (ev.kind === "context_assembled" && ev.data.mode === "isolated") ||
      ev.agentId.startsWith("skill:"),
  },
  {
    id: "orchestrator_worker_waves",
    layer: "L6_multi_agent",
    termEn: "Orchestrator-Worker Wave Dispatch",
    termZh: "波次并发多智能体编排",
    summary:
      "主协调器按波次并发派发仓级 Sub-Agent，各子代理在独立上下文深挖单仓并回传紧凑契约 JSON，接力触发下一波。",
    whyItMatters:
      "把跨仓库海量源码分析拆成可并发、可隔离失败、可按仓控预算的小单元，单仓超限不影响其他仓库。",
    whatToObserve:
      "在「执行树 (Tree)」展开 Wave 1 / Wave 2 下的每个 worker:<repo>，查看其内部轮次、inboundContracts 与 outboundContracts。",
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
    id: "hitl_plan_execute",
    layer: "L7_hitl_plan",
    termEn: "Plan-and-Execute & HITL Approval",
    termZh: "读写分离、任务计划与人工审批门禁",
    summary:
      "所有写/删操作经确认卡片交由用户核对；多步复合任务支持 $task:* 上游产物绑定，高危或排期预览自动暂停确认。",
    whyItMatters:
      "自然语言存在歧义，将“生成提案权”留给模型、“最终落库/删盘执行权”锁在人工点击与确定性代码手里，是生产级 Agent 的安全底线。",
    whatToObserve:
      "在执行树和事件流中查看 action_execution 的 resolve_bindings（$task:* 替换前后）以及 P-10 暂停确认门禁。",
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
    termEn: "Two-Phase Idempotent Recovery",
    termZh: "跨端两阶段部分失败与单点重试",
    summary:
      "跨后端持久化与本机 Git 挂载/克隆/删除的两阶段操作失败时落为 partial_failed，保留第一阶段产物支持幂等单点续跑。",
    whyItMatters: "避免第二阶段出错后重头执行造成重复建库或丢失本机状态。",
    whatToObserve: "查看 P-11_two_phase_partial_failed 中持久化的阶段一产物与重试入参。",
    sourceFiles: ["frontend/client/agent-action-executor.ts", "frontend/client/agent-routes.ts"],
    pitfallId: "P-11",
    match: (ev) => ruleOf(ev) === "P-11_two_phase_partial_failed",
  },
  {
    id: "evidence_ledger_grounding",
    layer: "L8_guardrails",
    termEn: "Deterministic Evidence Ledger Grounding",
    termZh: "确定性证据账本防幻觉核验",
    summary:
      "工具每次实读/命中的仓库文件和行段写入确定性账本，终稿输出后自动逐条核验全部代码坐标，揪出未实读或编造路径。",
    whyItMatters:
      "仅靠 Prompt 写“严禁编造”无法杜绝幻觉，必须由确定性代码维护实证账本并在输出端做白名单交叉检验。",
    whatToObserve:
      "在「护栏与账本」底部的证据账本表格中核对实读文件清单与 verified / abbreviated / unverified 逐条核验结果。",
    sourceFiles: [
      "frontend/client/runtime/code-search/evidence.ts",
      "frontend/client/skills/builtin/code-search/skill.ts",
    ],
    pitfallId: "P-08",
    match: (ev) => ev.kind === "evidence_ledger",
  },
  {
    id: "output_whitelist_and_prior_merge",
    layer: "L8_guardrails",
    termEn: "Whitelist Filter, Loose Parsing & Prior Merge",
    termZh: "白名单幻觉过滤、容错解析与修订保护",
    summary:
      "审查结果丢弃未知 SHA 与绝对路径；结构化输出容错剥离围栏与闲话；仓库摘要重生时并集保留用户手工修订。",
    whyItMatters:
      "模型输出天生存在格式漂移与细节编造，必须在解析层用确定性规则兜底，并尊重人工沉淀的领域知识。",
    whatToObserve:
      "在「护栏与账本」中查看 P-08 被丢弃的幻觉项/分段降级细节，以及 P-09 合并前后的业务画像对比。",
    sourceFiles: [
      "frontend/client/skills/builtin/branch-review/skill.ts",
      "frontend/client/skills/builtin/staging-review/skill.ts",
      "frontend/client/skills/builtin/repo-summary/skill.ts",
      "frontend/client/skills/builtin/push-plan/skill.ts",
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

export function analyzeRunConcepts(events: AgentXRayEvent[]): {
  matches: ConceptRunMatch[];
  litCount: number;
  totalCount: number;
} {
  const matches: ConceptRunMatch[] = AGENT_CONCEPTS.map((concept) => ({
    concept,
    matchedSeqs: events.filter((ev) => concept.match(ev)).map((ev) => ev.seq),
  }));
  const litCount = matches.filter((m) => m.matchedSeqs.length > 0).length;
  return { matches, litCount, totalCount: AGENT_CONCEPTS.length };
}
