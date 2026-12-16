import { Check, ChevronDown, ChevronRight, Code2, Copy, FileCode2, ListTree } from "lucide-react";
import { useMemo, useState } from "react";
import type { AgentXRaySource } from "../../../api/xray.ts";

export const JSON_KEY_COMMENTS: Record<string, string> = {
  // Event envelope
  seq: "全局递增事件序号（按写入磁盘顺序排列）",
  ts: "事件落盘 ISO-8601 时间戳",
  runId: "本次 Agent 运行档案唯一 ID",
  agentId: "触发该事件的 Agent 实例标识（main / coordinator / worker:* / skill:* / action:*）",
  parentAgentId: "上游父 Agent 标识（用于构建执行树与 Sub-Agent 派发关系）",
  wave: "Multi-Agent 并发波次编号（每波最多并发派发 4 仓）",
  round: "ReAct 循环轮次号（从 1 开始，主对话上限 30 轮）",
  durationMs: "该步骤或请求的实际耗时（毫秒）",
  kind: "事件大类（标识处于 8 层 Agent 工程链路中的哪一环）",
  title: "事件的人类可读摘要标题",
  source: "该事件对应的源码定位（所属文件与入口方法）",
  file: "触发该事件的源码文件路径（相对仓库根目录）",
  fn: "触发该事件的入口函数或路由方法名",
  data: "该事件的完整结构化原始载荷（0 截断）",
  deferred: "是否超过 2MB 阈值而延迟加载正文（点击可拉取 100% 原始字节）",
  payloadBytes: "该条 JSONL 记录的原始 UTF-8 字节大小",

  // Context assembly
  model: "当前调用的大模型名称",
  modelContextLimit: "按模型名称解析出的上下文窗口上限（tokens）",
  historyWindow: "滑动窗口保留的历史消息最大条数（CHAT_HISTORY_WINDOW）",
  totalHistoryMessages: "该会话数据库中的全部历史消息总数",
  trimmedHistoryMessages: "超出滑动窗口而被裁剪（未发给模型）的旧消息条数",
  systemParts: "系统提示词的分段组成（基础身份 + 规则 + 技能索引 + 引用）",
  systemBase: "系统基础身份与职责设定 Prompt",
  rules: "核心约束规则文本（写操作必须走确认卡片等）",
  ruleCount: "注入的规则条目数量",
  mentions: "用户通过 @ 引用的实体列表（需求/仓库/Workspace/版本）",
  skillIndexPrompt: "渐进披露的 Skill 简短目录索引（不含完整正文，节省 Token）",
  inlineSkillPrompt: "用户显式激活的 inline Skill 完整指令正文",
  compactedMemoryBlock: "压缩早期历史后注入 System Prompt 的结构化记忆摘要",
  compacted: "该条历史消息是否已被折叠进压缩记忆",
  compaction: "当前会话的压缩记忆元信息（截止序号与估算 Token）",
  system: "拼接后的最终 System Prompt 全文",
  systemTokensEstimated: "System Prompt 估算 Token 数",
  history: "完整历史消息明细（含每条是否在窗口内及隐藏状态回写）",
  inWindow: "该条历史消息是否落在滑动窗口内（true=已发给模型）",
  trimmedByWindow: "是否因超出滑动窗口而被截掉（true=未发给模型）",
  hasActionCards: "该条历史消息是否附带操作卡片（用于状态回写给模型）",
  injectedActionCardsText: "实际注入到历史正文末尾的卡片执行状态摘要",
  userPrompt: "本轮实际发送给模型的用户 Prompt 全文",
  userPromptTokensEstimated: "本轮用户输入估算 Token 数",
  skillSummaries: "当前可用 Skill 摘要列表",
  toolsCount: "本轮注册给模型的可用工具总数",
  tools: "注册给模型的 Function Calling JSON Schema 列表",

  // LLM wire request / response
  url: "大模型网关真实 HTTP 请求地址",
  method: "HTTP 请求方法",
  headers: "实际发出的完整 HTTP 请求头（本机透视台 0 脱敏，含 Authorization）",
  Authorization: "大模型网关鉴权头（仅存本机 ~/.cwm-client/，绝不上传服务端）",
  timeoutMs: "本次 HTTP 请求超时阈值（毫秒）",
  estimatedPromptTokens: "发送前对请求体估算的输入 Token 数",
  body: "发往大模型网关的完整 JSON Request Body",
  messages: "按轮次不断增长的完整对话消息数组（含 system/user/assistant/tool）",
  role: "消息发送角色（system / user / assistant / tool）",
  content: "消息正文或模型最终输出文本",
  tool_calls: "模型本轮要求执行的函数调用列表（含 id、函数名与 JSON 实参）",
  tool_call_id: "关联对应 tool_calls[].id 的回传标识",
  toolCalls: "解析后的结构化工具调用指令列表",
  thinking: "推理模型的完整思维链（reasoning_content / thinking）",
  finishReason: "模型本轮停止生成的原因（stop / tool_calls / length 等）",
  ok: "本次 HTTP 请求或工具调用是否成功",
  status: "HTTP 状态码或当前节点执行结果状态",
  contentType: "HTTP 响应 Content-Type",
  stream: "是否使用 SSE 流式响应接收模型输出",
  sseChunkCount: "本轮流式响应累计收到的 SSE 数据块数量",
  usage: "模型网关返回的实测 Token 消耗（及缺失时的本地估算）",
  promptTokens: "网关实测输入 Token 数（Prompt Tokens）",
  completionTokens: "网关实测输出 Token 数（Completion Tokens）",
  estimatedCompletionTokens: "网关未返回 usage 时的本地输出 Token 估算",
  temperature: "采样温度（0 表示偏确定性输出）",
  forced: "是否处于四维预算兜底的强制无工具收口轮",
  forceAnswer: "是否强制禁用工具并要求模型直接给出结论",
  synthesis: "是否因推理模型正文为空而触发的 P-07 无工具兜底合成",

  // Tool execution & P-01 truncation
  name: "被调用的工具名称",
  toolName: "被调用的工具名称",
  toolCallId: "该次工具调用对应的 tool_call_id",
  callId: "该次工具调用对应的 tool_call_id",
  rawArguments: "模型返回的原始未解析 JSON 参数字符串",
  args: "模型传入该工具的原始实参对象",
  rejected: "该工具调用是否因参数错误或执行异常被拒绝",
  summary: "工具执行结果的单行中文摘要",
  rawResult: "工具返回的 100% 原始未截断数据",
  rawChars: "工具原始返回序列化后的总字符数",
  modelVisibleContent: "经 P-01 截断/包装后实际写入 role=tool 发回模型的字符串",
  modelVisibleChars: "实际发回模型的工具结果字符数",
  truncated: "是否触发 P-01 超长结果安全截断（保留合法 JSON 包装）",
  originalChars: "截断前的原始字符长度",
  limitChars: "该工具允许发回模型的最大字符上限",
  proposal: "写操作工具生成的待用户确认卡片（HITL ActionCard 提案）",
  error: "执行过程中的错误或异常信息",

  // Guardrails & Budget
  rule: "命中的工程护栏编号（对应 docs/agent-pitfalls.md 中的 P-01 ~ P-16）",
  maxRounds: "允许的最大 ReAct 轮次上限（主对话为 30 轮）",
  maxToolCallsPerRound: "单轮最多允许执行的工具调用数（防止单轮工具风暴）",
  maxToolRounds: "Skill/Worker 循环允许的最大工具调用轮次上限",
  toolRounds: "当前已消耗的工具调用轮次数",
  tokens: "当前累计消耗的总 Token 数",
  maxTokens: "本次循环的 Token 预算上限",
  remainingMs: "距离绝对超时截止时间（deadline）的剩余毫秒数",
  reserveMs: "为最后一次无工具收口预留的安全时间窗口（毫秒）",
  failed: "当前累计工具失败次数",
  maxFailures: "允许的最大连续/累计工具失败次数",
  forceReasons: "触发强制无工具收口的具体原因列表（rounds / tokens / time_reserve / failures）",
  lastPromptTokens: "最近一轮 LLM 请求的输入 Token 数",
  totalPromptTokens: "本轮对话累计消耗的输入 Token 总和",
  totalCompletionTokens: "本轮对话累计消耗的输出 Token 总和",
  injectedPrompt: "护栏自动注入给模型的纠偏或收口提示词",
  injectedSystemPrompt: "护栏自动注入给模型的系统级收口或纠偏提示词",

  // Multi-Agent / code-search / EvidenceLedger
  phase: "生命周期或动作执行所处阶段（start / end / resolve_bindings / step_start / step_done）",
  scopeMode: "检索范围模式（workspace / explicit_repos / all_local）",
  readyRepos: "本机已就绪（已克隆）可检索的仓库清单",
  missingRepos: "尚未在本机克隆的仓库清单",
  compactCatalogThreshold: "触发仓库目录精简（P-15）的仓库数阈值",
  compactCatalogTriggered: "是否已触发 P-15 精简仓库目录（省略弱字段防上下文膨胀）",
  followUpAnchorMatched: "是否从上一轮回答提取到了同话题追问锚点",
  repo: "目标仓库别名",
  branch: "目标仓库当前 Git 分支",
  headSha: "目标仓库当前 HEAD Commit SHA",
  objective: "派发给仓级 Sub-Agent 的核查目标",
  seedTerms: "建议优先检索的关键词/标识符列表",
  expectedContracts: "上游或下游已知的接口/Topic/表名契约",
  budget: "分配给该 Sub-Agent 的独立四维预算配额",
  rawOutput: "模型或 Sub-Agent 返回的未经清洗原始文本",
  parsedResult: "经结构化解析后的 Sub-Agent 成果（含入站/出站契约）",
  inboundContracts: "该仓库暴露的入站契约（HTTP / RPC / MQ 消费等）",
  outboundContracts: "该仓库发出的出站调用（Feign / MQ 生产 / DB 写入等）",
  workerEvidenceEntries: "该 Sub-Agent 在运行过程中实际读取过的文件证据条目",
  verification: "EvidenceLedger 确定性坐标核验结果（防路径/行号幻觉）",
  totalRefsChecked: "最终报告中提取并校验的代码引用总数",
  verifiedCount: "在实读文件账本中验证通过的引用数",
  unverifiedRefs: "未在实读记录中找到的疑似幻觉引用列表",
  abbreviatedRefs: "使用缩写路径但已成功唯一解析到真实文件的引用列表",
  observedEntries: "全链路所有工具实读/命中的完整文件证据清单",

  // Review & Repo Summary & Action Execution
  acceptedFindings: "通过白名单 SHA 校验保留下来的真实审查发现",
  rejectedFindings: "被白名单拦截丢弃的幻觉或越界发现",
  strippedAbsoluteFiles: "被剥离的绝对路径/越界文件路径列表",
  priorRevision: "用户此前手工修订保存的历史仓库画像（合并时必须保留）",
  parsedBeforeMerge: "模型本次新生成、尚未合并用户修订前的仓库画像",
  mergedFinal: "合并用户历史修订后的最终仓库画像",
  cardId: "操作确认卡片（ActionCard）ID",
  intent: "写操作意图标识（如 create_requirement / create_workspace / task_plan）",
  taskId: "多步任务计划（TaskPlan）中的子步骤 ID",
  dependsOn: "当前任务步骤依赖的上游步骤 ID 列表",
  beforePayload: "解析 $task:* 前置引用之前的原始步骤参数",
  afterPayload: "注入上游产物（解析 $task:*）后的最终执行参数",

  // StateGraph & Checkpointer
  graphId:
    "StateGraph 工作流标识（如 code-search-workflow / impact-analysis-workflow / task-plan-dag）",
  threadId: "工作流持久化的线程标识（对应 LangGraph thread_id，用于断点恢复）",
  checkpointId: "当前落盘检查点唯一快照 ID",
  parentCheckpointId: "前驱检查点 ID（构成可回溯的 Time-Travel 快照链）",
  step: "StateGraph 已执行的节点步数序号",
  nodeId: "当前执行的 StateGraph 节点 ID",
  nodeLabel: "StateGraph 节点的中文职责说明",
  nodeRole: "该节点在多 Agent 体系中的角色（planner / supervisor / executor / critic / workflow）",
  nextNode: "沿出边转移到的下一个节点 ID（__end__ 表示工作流正常结束）",
  edgeKind: "转移边类型（normal 普通边 / conditional 条件边 / interrupt HITL 暂停 / end 终结）",
  edgeLabel: "条件边或转移边的具体决策标签",
  resumed: "本次节点执行是否从磁盘 Checkpointer 断点恢复",
  resumedFromCheckpointId: "本次断点恢复所基于的历史检查点 ID",
  stateKeysChanged: "当前节点执行后发生变更的 State 字段名列表",
  stateSummary: "当前检查点落盘的精简 State 快照摘要",
  topology: "该 StateGraph 声明的完整节点与有向边拓扑定义",

  // Evaluator / Critic Reflection
  verdict: "Critic 评估裁决结果（pass 通过 / revise 触发反思修订 / warn 保留提示）",
  willRevise: "预算与问题条件是否满足触发自动反思重写",
  adopted: "修订稿是否优于或持平初稿而被采纳（防退化保护）",
  improved: "反思修订后未核验或缩写引用数是否实质下降",
  beforeUnverifiedCount: "反思修订前的未核验坐标数",
  afterUnverifiedCount: "反思修订后的未核验坐标数",
  beforeAbbreviatedCount: "反思修订前的缩写路径数",
  afterAbbreviatedCount: "反思修订后的缩写路径数",
  issues: "Critic 评估发现的具体坐标/证据问题清单",
  remainingIssues: "反思修订后仍残留的问题清单",
  reflectionsRun: "本轮实际执行的 Critic 反思修订次数",

  // Schema Validation, Backoff Retry & Doom-Loop
  validationErrors: "JSON Schema 运行时前置校验发现的参数错误明细（P-19）",
  attempt: "指数退避重试的当前失败尝试序号（P-20）",
  maxAttempts: "允许的最大请求尝试总次数",
  delayMs: "本次退避重试等待的毫秒数（含 Jitter 或 Retry-After）",
  backoffStrategy: "退避计算策略（exponential_jitter 指数抖动 / retry_after 遵循响应头）",
  pattern: "跨轮死循环检测命中的异常模式（exact_repeat / empty_search_thrashing / repeated_error）",
  severity: "死循环检测严重级别（warning 注入纠偏提示 / break 强制摘除工具熔断）",
  repeatCount: "跨轮重复或连续异常的累计次数",
  recentCalls: "触发死循环检测的最近若干次工具调用轨迹",

  // Long-Term Memory, History Search, Compaction & Routing
  longTermMemoryBlock: "从本机长期记忆库自动召回并注入 System Prompt 的跨会话记忆段",
  recalledCount: "本轮召回命中的长期记忆条数",
  totalStored: "本机长期记忆库当前总条目数",
  matchedTerms: "触发该条长期记忆召回的关键词/实体匹配项",
  extractedMemories: "会话压缩时自动提炼并沉淀进本机长期记忆的决策/偏好",
  routes: "本次运行解析出的各角色（chat/coordinator/worker/compact）多模型路由明细",
  allowlistedTools: "声明式自定义隔离 Skill 实际装配的受控只读白名单工具列表",
  mcpToolsCount: "本轮动态接入的本机 MCP 工具数量",
  outcome: "单步写操作执行器返回的详细结果对象",
  stop: "循环终止原因（rounds / tokens / timeout）",
  legacy: "是否由本机旧版 trace.jsonl 实时适配映射而来",
  legacyType: "旧版 trace.jsonl 中的原始记录类型",
};

const KIND_VALUE_HINTS: Record<string, string> = {
  run_start: "整次运行的起点边界",
  context_assembled: "Prompt 组装、滑动窗口裁剪与 Skill 索引注入",
  agent_start: "Agent 实例启动并注册工具 Schema 列表",
  llm_request: "向大模型网关发出的原始 HTTP 请求",
  llm_response: "大模型网关返回的思考、正文与工具调用指令",
  tool_execution: "本机或后端工具执行及 P-01 截断对比",
  guardrail_event: "触发工程护栏（截断/白名单/预算收口/HITL 门禁等）",
  budget_tick: "每轮四维预算水位采样（Tokens/轮次/时间/失败次数）",
  subagent_lifecycle: "仓级 Sub-Agent 派发与成果回收",
  evidence_ledger: "代码引用坐标的确定性账本核验（反幻觉）",
  action_execution: "确认卡片 / 多步 TaskPlan 的确定性执行轨迹",
  run_end: "整次运行的终点边界与总耗时统计",
};

const FINISH_REASON_HINTS: Record<string, string> = {
  tool_calls: "模型决定调用工具，将继续执行工具并进入下一轮 ReAct 循环",
  stop: "模型自然结束生成，输出最终答复",
  length: "达到单次输出 Token 上限而被网关截断",
  content_filter: "触发模型侧安全过滤",
};

const ROLE_HINTS: Record<string, string> = {
  system: "系统级角色与规则指令",
  user: "用户输入或护栏注入指令",
  assistant: "模型回复（可能携带 tool_calls）",
  tool: "工具执行结果的回传消息",
};

const PHASE_HINTS: Record<string, string> = {
  start: "启动阶段",
  end: "结束与回收阶段",
  card_start: "用户点击确认执行卡片",
  card_done: "卡片本轮执行结束",
  card_error: "卡片执行异常终止",
  resolve_bindings: "解析 $task:* 上游步骤动态绑定参数",
  step_start: "子步骤开始执行",
  step_done: "子步骤执行成功",
  step_error: "子步骤执行失败",
};

export function describeJsonField(key: string, value: unknown): string {
  const base = JSON_KEY_COMMENTS[key] || "";
  if (key === "kind" && typeof value === "string" && KIND_VALUE_HINTS[value]) {
    return KIND_VALUE_HINTS[value];
  }
  if (key === "finishReason" && typeof value === "string" && FINISH_REASON_HINTS[value]) {
    return FINISH_REASON_HINTS[value];
  }
  if (key === "role" && typeof value === "string" && ROLE_HINTS[value]) {
    return ROLE_HINTS[value];
  }
  if (key === "phase" && typeof value === "string" && PHASE_HINTS[value]) {
    return `${base ? `${base} · ` : ""}${PHASE_HINTS[value]}`;
  }
  if (key === "truncated" && value === true) {
    return "已触发 P-01 截断（rawResult 保留未截断原文，modelVisibleContent 为模型所见）";
  }
  if (key === "forced" && value === true) {
    return "已触发预算兜底：本轮禁用工具强制收口输出结论";
  }
  if (key === "trimmedByWindow" && value === true) {
    return "该历史消息已滑出窗口，本次未发给模型";
  }
  if (key === "inWindow" && value === true) {
    return "在滑动窗口内，已包含在本次 messages[] 中";
  }
  if (key === "status" && typeof value === "string") {
    if (value === "succeeded" || value === "complete") return "执行成功";
    if (value === "partial_failed") return "两阶段部分失败（已保留第一阶段产物可重试）";
    if (value === "waiting_confirm" || value === "pending") return "已暂停，等待用户人工确认";
    if (value === "incomplete") return "触达预算上限，已按已有证据收口";
    if (value === "failed") return "执行失败";
    if (value === "cancelled") return "已被用户取消";
  }
  return base;
}

export function shortSourceFile(file: string): string {
  const normalized = file.replace(/^frontend\/client\//, "").replace(/^runtime\//, "");
  return normalized || file;
}

export function XRaySourceBadge({
  source,
  compact = false,
}: {
  source?: AgentXRaySource;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  if (!source?.file && !source?.fn) return null;
  const fullText = `${source.file} ▸ ${source.fn}`;
  const displayFile = compact ? shortSourceFile(source.file) : source.file;

  return (
    <span
      className={"xray-source-badge" + (compact ? " is-compact" : "")}
      title={`源码位置：${fullText}（点击复制）`}
      role="button"
      tabIndex={0}
      onClick={(event) => {
        event.stopPropagation();
        if (!navigator.clipboard?.writeText) return;
        void navigator.clipboard.writeText(fullText).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        });
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          if (!navigator.clipboard?.writeText) return;
          void navigator.clipboard.writeText(fullText).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
          });
        }
      }}
    >
      {copied ? <Check size={10} /> : <FileCode2 size={10} />}
      <span className="xray-source-file">{displayFile}</span>
      <span className="xray-source-sep">▸</span>
      <span className="xray-source-fn">{source.fn}</span>
    </span>
  );
}

const LONG_STRING_PREVIEW = 240;

function formatCompactPreview(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[${value.length} 项]`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length === 0) return "{}";
    const head = keys.slice(0, 3).join(", ");
    return `{${keys.length} 字段: ${head}${keys.length > 3 ? ", …" : ""}}`;
  }
  return String(value);
}

function JsonTreeNode({
  fieldKey,
  value,
  depth,
  defaultExpandDepth,
  expandOverride,
  isLast,
}: {
  fieldKey?: string;
  value: unknown;
  depth: number;
  defaultExpandDepth: number;
  expandOverride: "all" | "shallow" | null;
  isLast: boolean;
}) {
  const isArray = Array.isArray(value);
  const isObject = value !== null && typeof value === "object" && !isArray;
  const isContainer = isArray || isObject;

  const [localOpen, setLocalOpen] = useState<boolean | null>(null);
  const [stringExpanded, setStringExpanded] = useState(false);

  const isOpen = useMemo(() => {
    if (localOpen !== null) return localOpen;
    if (expandOverride === "all") return true;
    if (expandOverride === "shallow") return depth < 1;
    return depth < defaultExpandDepth;
  }, [localOpen, expandOverride, depth, defaultExpandDepth]);

  const comment = fieldKey !== undefined ? describeJsonField(fieldKey, value) : "";
  const comma = isLast ? "" : ",";

  if (!isContainer) {
    const isString = typeof value === "string";
    const isLongString = isString && value.length > LONG_STRING_PREVIEW;
    const showFullString = !isLongString || stringExpanded || expandOverride === "all";
    const renderedScalar = isString
      ? JSON.stringify(showFullString ? value : value.slice(0, LONG_STRING_PREVIEW) + "…")
      : value === null
        ? "null"
        : String(value);
    const valClass = isString
      ? "is-str"
      : typeof value === "number"
        ? "is-num"
        : typeof value === "boolean"
          ? "is-bool"
          : "is-null";

    return (
      <div className="xray-json-line" style={{ paddingLeft: `${depth * 14}px` }}>
        <span className="xray-json-spacer" />
        {fieldKey !== undefined ? (
          <>
            <span className="xray-json-key">"{fieldKey}"</span>
            <span className="xray-json-punct">: </span>
          </>
        ) : null}
        <span className={`xray-json-val ${valClass}`}>{renderedScalar}</span>
        {isLongString ? (
          <button
            type="button"
            className="xray-json-expand-str"
            onClick={() => setStringExpanded((prev) => !prev)}
          >
            {showFullString ? "收起长文本" : `展开全部 ${value.length} 字符`}
          </button>
        ) : null}
        {comma ? <span className="xray-json-punct">{comma}</span> : null}
        {comment ? <span className="xray-json-comment">// {comment}</span> : null}
      </div>
    );
  }

  const entries: Array<[string | number, unknown]> = isArray
    ? value.map((item, idx) => [idx, item])
    : Object.entries(value as Record<string, unknown>);
  const openBracket = isArray ? "[" : "{";
  const closeBracket = isArray ? "]" : "}";

  if (entries.length === 0) {
    return (
      <div className="xray-json-line" style={{ paddingLeft: `${depth * 14}px` }}>
        <span className="xray-json-spacer" />
        {fieldKey !== undefined ? (
          <>
            <span className="xray-json-key">"{fieldKey}"</span>
            <span className="xray-json-punct">: </span>
          </>
        ) : null}
        <span className="xray-json-punct">
          {openBracket}
          {closeBracket}
          {comma}
        </span>
        {comment ? <span className="xray-json-comment">// {comment}</span> : null}
      </div>
    );
  }

  return (
    <div className="xray-json-branch">
      <div className="xray-json-line is-clickable" style={{ paddingLeft: `${depth * 14}px` }}>
        <button
          type="button"
          className="xray-json-toggle"
          aria-expanded={isOpen}
          aria-label={isOpen ? "折叠节点" : "展开节点"}
          onClick={() => setLocalOpen(!isOpen)}
        >
          {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>
        {fieldKey !== undefined ? (
          <>
            <span className="xray-json-key">"{fieldKey}"</span>
            <span className="xray-json-punct">: </span>
          </>
        ) : null}
        {isOpen ? (
          <>
            <span className="xray-json-punct">{openBracket}</span>
            <span className="xray-json-count">
              {isArray ? `${entries.length} items` : `${entries.length} keys`}
            </span>
          </>
        ) : (
          <button
            type="button"
            className="xray-json-collapsed-pill"
            onClick={() => setLocalOpen(true)}
          >
            {formatCompactPreview(value)}
            {comma}
          </button>
        )}
        {comment ? <span className="xray-json-comment">// {comment}</span> : null}
      </div>

      {isOpen ? (
        <div className="xray-json-children">
          {entries.map(([childKey, childVal], index) => (
            <JsonTreeNode
              key={String(childKey)}
              fieldKey={isArray ? undefined : String(childKey)}
              value={childVal}
              depth={depth + 1}
              defaultExpandDepth={defaultExpandDepth}
              expandOverride={expandOverride}
              isLast={index === entries.length - 1}
            />
          ))}
          <div className="xray-json-line" style={{ paddingLeft: `${depth * 14}px` }}>
            <span className="xray-json-spacer" />
            <span className="xray-json-punct">
              {closeBracket}
              {comma}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function XRayJsonTree({
  value,
  title = "结构化注释 JSON",
  defaultExpandDepth = 2,
}: {
  value: unknown;
  title?: string;
  defaultExpandDepth?: number;
}) {
  const [mode, setMode] = useState<"tree" | "raw">("tree");
  const [expandOverride, setExpandOverride] = useState<"all" | "shallow" | null>(null);
  const [resetTick, setResetTick] = useState(0);
  const [copied, setCopied] = useState(false);

  const rawJson = useMemo(() => JSON.stringify(value, null, 2), [value]);

  return (
    <div className="xray-code-block xray-json-card">
      <div className="xray-code-head">
        <span className="xray-json-head-title">{title}</span>
        <div className="xray-json-head-actions">
          <div className="xray-segmented" role="group" aria-label="JSON 查看模式">
            <button
              type="button"
              className={mode === "tree" ? "active" : undefined}
              onClick={() => setMode("tree")}
            >
              <ListTree size={11} />
              <span>注释树</span>
            </button>
            <button
              type="button"
              className={mode === "raw" ? "active" : undefined}
              onClick={() => setMode("raw")}
            >
              <Code2 size={11} />
              <span>原始 JSON</span>
            </button>
          </div>
          {mode === "tree" ? (
            <>
              <button
                type="button"
                className="xray-mini-btn"
                onClick={() => {
                  setExpandOverride("all");
                  setResetTick((n) => n + 1);
                }}
              >
                展开全部
              </button>
              <button
                type="button"
                className="xray-mini-btn"
                onClick={() => {
                  setExpandOverride("shallow");
                  setResetTick((n) => n + 1);
                }}
              >
                折叠深层
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="xray-mini-btn"
            onClick={() => {
              if (!navigator.clipboard?.writeText) return;
              void navigator.clipboard.writeText(rawJson).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制原文"}</span>
          </button>
        </div>
      </div>

      {mode === "raw" ? (
        <pre>{rawJson}</pre>
      ) : (
        <div className="xray-json-tree" key={resetTick} aria-label="带中文注释的交互式 JSON 树">
          <JsonTreeNode
            value={value}
            depth={0}
            defaultExpandDepth={defaultExpandDepth}
            expandOverride={expandOverride}
            isLast
          />
        </div>
      )}
    </div>
  );
}
