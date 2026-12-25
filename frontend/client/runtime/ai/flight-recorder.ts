/**
 * @module runtime/ai/flight-recorder
 * @description Agent X-Ray 本机全量飞行记录仪（Zero-Truncation Local JSONL Flight Recorder）。
 *
 * 对应《Agent 工程风险与踩坑台账》中的 `[P-17]`（Agent 全链路内部状态默认隐身，导致排查与学习成为黑盒）。
 *
 * 架构职责与存储布局：
 * - 磁盘目录：`<home>/agent-runs/`（POSIX 目录权限 `0o700`，文件权限 `0o600`），**严格仅驻留用户本机**，
 *   绝不上传至 FastAPI 后端或 PostgreSQL，仅由 `127.0.0.1` 的 `/local/agent/runs/*` 路由提供给 X-Ray 透视台读取；
 * - 索引文件：`<home>/agent-runs/index.json`（临时文件 + `renameSync` 原子写），维护倒序运行摘要与 FIFO 清理（上限 `500` 条）；
 * - 档案文件：`<home>/agent-runs/<sessionId>/<runId>.jsonl`，每发生一次内部事件即刻同步追加一行未截断原始 JSON；
 * - 实时发布/订阅：维护进程内 `activeRuns` 与 `runListeners` 广播表，支撑前端 `/local/agent/runs/:runId/stream` 实时流式透视；
 * - 历史兼容桥接：自动扫描并适配旧版 `trace.ts` 落盘的 `code-search/trace.jsonl`、`reviews/.../ai-trace.jsonl` 与 `branch-review-trace.jsonl`，
 *   统一呈现为 `legacy:*` 运行记录。
 *
 * 容错与性能不变量：
 * 1. **故障完全隔离**：所有写盘、更新索引与事件广播均被 `try/catch` 严密包裹，磁盘满、权限异常或订阅者报错绝不中断主对话或 Skill 执行；
 * 2. **两级按需加载**：单次档案 `<= 2MB` 时整包内联返回；超过 `2MB` 时保留全量事件清单，仅将单条 `> 64KB` 的巨型正文标记为 `deferred`
 *    （附 1200 字符预览），前端展开该事件时再经 `readAgentXRayEvent()` 拉取 100% 原始字节；
 * 3. **防路径穿越**：所有 `sessionId`、旧轨迹 `runId` 段名均经 `SAFE_SEGMENT` 与 `isInsideDir()` 双重校验。
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 本机透视档案默认保留上限（FIFO 自动清理超出上限的最旧档案及其空会话目录）。 */
export const MAX_XRAY_RUNS = 500;
/** 单次档案低于该体积（2MB）时整包内联返回；超过时保留全部事件清单，仅超大单条正文按需拉取全量字节。 */
export const INLINE_RUN_MAX_BYTES = 2 * 1024 * 1024;
/** 大文件模式下单条事件正文超过该字节数（64KB）时标记 `deferred`，展开即拉取 100% 原始字节。 */
export const OVERSIZED_EVENT_BYTES = 64 * 1024;

/**
 * 一次 X-Ray 运行档案的顶层业务类型：
 * - `"chat"`：主对话回合（`runChatAgentTurn` 及其中断恢复续跑）；
 * - `"skill"`：独立触发的隔离 Skill（如 `/code-search`、`/staging-review`）；
 * - `"action"`：动作确认卡片或 `TaskPlan` 批处理执行；
 * - `"legacy_trace"`：从旧版 `trace.ts` 文件即时解析转换的历史轨迹。
 */
export type AgentXRayRunKind = "chat" | "skill" | "action" | "legacy_trace";

/** 运行档案生命周期状态。 */
export type AgentXRayRunStatus = "running" | "succeeded" | "failed" | "cancelled";

/**
 * 飞行记录仪支持的 15 种结构化内部事件类型（覆盖 Agent 全链路 8 层架构）：
 * - `run_start` / `run_end`：整次运行起止与汇总统计；
 * - `context_assembled`：系统提示词、历史压缩记忆、长期记忆、工具与 Skill 索引的上下文拼装明细；
 * - `agent_start`：主 Agent、协调器或子仓 Worker 启动及全量 Tool Schema 快照；
 * - `llm_request` / `llm_response`：发往模型网关的完整 HTTP Wire 请求与响应报文；
 * - `tool_execution`：工具入参、原始输出与截断后给模型的双版本输出；
 * - `guardrail_event`：任意 `P-01 ~ P-22` 工程护栏触发记录（截断、去重、Schema 纠偏、重试、死循环等）；
 * - `budget_tick`：Token、轮次、墙钟余量预算打点；
 * - `subagent_lifecycle`：并发多仓 Sub-Agent 派发、完成或失败事件；
 * - `evidence_ledger`：确定性代码证据账本核验结果；
 * - `action_execution`：动作卡片与 `TaskPlan` 步骤及 `$task:*` 上游绑定解析轨迹；
 * - `graph_checkpoint`：`StateGraph` 节点迁移、中断与恢复检查点；
 * - `reflection_eval`：Critic 证据评估与反思修订裁决；
 * - `memory_event`：长期记忆召回/保存与滚动压缩事件。
 */
export type AgentXRayEventKind =
  | "run_start"
  | "context_assembled"
  | "agent_start"
  | "llm_request"
  | "llm_response"
  | "tool_execution"
  | "guardrail_event"
  | "budget_tick"
  | "subagent_lifecycle"
  | "evidence_ledger"
  | "action_execution"
  | "graph_checkpoint"
  | "reflection_eval"
  | "memory_event"
  | "run_end";

/**
 * 事件对应的源码坐标，用于在 X-Ray 透视台将每个运行时节点精确溯源回具体源码文件与函数。
 */
export type AgentXRaySource = {
  /** 相对于仓库根目录的文件路径（如 `"frontend/client/runtime/ai/chat-agent.ts"`）。 */
  file: string;
  /** 函数或方法名（如 `"runChatAgentTurn"`）。 */
  fn: string;
};

/**
 * 落盘于 `.jsonl` 中的单条完整飞行记录事件结构。
 */
export type AgentXRayEvent = {
  /** 运行内从 1 开始单调递增的事件序号。 */
  seq: number;
  /** 事件产生时刻的 ISO-8601 UTC 时间戳。 */
  ts: string;
  /** 所属运行的唯一 ID。 */
  runId: string;
  /** 产生该事件的 Agent 节点标识（如 `"system"`、`"main"`、`"coordinator"`、`"worker:repoA"`、`"critic:reflection"`）。 */
  agentId: string;
  /** 可选，父 Agent 标识，透视台据此构造多层级父子执行树。 */
  parentAgentId?: string;
  /** 可选，并发波次编号（多仓检索/分析时区分第几波派发）。 */
  wave?: number;
  /** 可选，该 Agent 循环内的轮次号。 */
  round?: number;
  /** 可选，该操作耗时（毫秒）。 */
  durationMs?: number;
  /** 可选，精确源码定位坐标；历史事件缺失时读取阶段会通过 `inferRecordedEventSource()` 自动补齐。 */
  source?: AgentXRaySource;
  /** 事件语义分类。 */
  kind: AgentXRayEventKind;
  /** 面向人类阅读的事件短标题。 */
  title: string;
  /** 无截断的事件详情负载对象。 */
  data: Record<string, unknown>;
};

/** 调用 `recorder.emit()` 时传入的事件草稿（`seq`、`ts`、`runId` 由记录仪自动填充）。 */
export type AgentXRayEventDraft = Omit<AgentXRayEvent, "seq" | "ts" | "runId">;

/**
 * 单次运行的实时累计统计指标（随每次 `emit()` 增量更新，持久化进 `index.json`）。
 */
export type AgentXRayRunStats = {
  /** 累计收到的 LLM 响应次数。 */
  llmCalls: number;
  /** 累计工具调用次数。 */
  toolCalls: number;
  /** 累计护栏触发次数（含截断、去重、Schema 纠偏、重试、死循环等）。 */
  guardrails: number;
  /** 去重统计的参与 Sub-Agent 数量。 */
  subAgents: number;
  /** 累计网关实测输入 Token 总量。 */
  promptTokens: number;
  /** 累计网关实测输出 Token 总量。 */
  completionTokens: number;
  /** 可选，累计 `StateGraph` 检查点写入次数。 */
  checkpoints?: number;
  /** 可选，累计 Critic 反思评估/修订次数。 */
  reflections?: number;
  /** 可选，累计记忆读写/压缩事件次数。 */
  memoryOps?: number;
};

/**
 * 单次运行档案的索引摘要（保存在 `index.json` 中供列表页毫秒级加载，无需扫描全部 `.jsonl`）。
 */
export type AgentXRayRunSummary = {
  /** 运行唯一 ID（新录制为 UUID，旧轨迹为 `legacy:<skillId>:...`）。 */
  runId: string;
  /** 数据来源：新飞行记录仪（`"recorder"`）或旧轨迹适配（`"legacy_trace"`）。 */
  source: "recorder" | "legacy_trace";
  /** 运行业务类型。 */
  kind: AgentXRayRunKind;
  /** 关联的对话会话 ID（独立旧轨迹时为空串）。 */
  sessionId: string;
  /** 可选，绑定到该次运行的助手回复消息 ID（便于从对话气泡直达对应的 X-Ray 透视抽屉）。 */
  messageId?: string;
  /** 可选，关联的动作卡片 ID。 */
  actionCardId?: string;
  /** 可选，关联的 Skill ID（如 `"code-search"`）。 */
  skillId?: string;
  /** 触发本次运行的用户原始提问或指令摘要。 */
  userPrompt: string;
  /** 主执行使用的模型名称。 */
  model: string;
  /** 运行当前状态。 */
  status: AgentXRayRunStatus;
  /** 开始时间（ISO-8601 UTC 字符串）。 */
  startedAt: string;
  /** 可选，结束时间（运行中为空）。 */
  finishedAt?: string;
  /** 可选，总耗时（毫秒）。 */
  durationMs?: number;
  /** 已落盘事件总条数。 */
  eventCount: number;
  /** `.jsonl` 文件实际字节数。 */
  totalBytes: number;
  /** 各类执行指标累计统计。 */
  stats: AgentXRayRunStats;
  /** 本机 `.jsonl` 文件的绝对路径。 */
  filePath: string;
  /** 可选，运行失败或中断恢复时的错误说明。 */
  error?: string;
};

/**
 * 返回给前端透视台的单条事件信封（在大文件模式下承载延迟加载标记与原始负载字节数）。
 */
export type AgentXRayEventEnvelope = AgentXRayEvent & {
  /** 为 `true` 时表示 `data` 仅为 1200 字符预览占位，前端展开时需按 `seq` 拉取完整事件。 */
  deferred?: boolean;
  /** 该事件 `data` 序列化后的原始 UTF-8 字节数。 */
  payloadBytes?: number;
};

/**
 * 读取单次运行完整详情的返回结构（摘要 + 事件信封数组）。
 */
export type AgentXRayRunDetail = {
  /** 最新运行摘要（含实时统计的 `eventCount` 与 `totalBytes`）。 */
  run: AgentXRayRunSummary;
  /** 按 `seq` 升序排列的全部事件信封。 */
  events: AgentXRayEventEnvelope[];
};

/**
 * 实时透视 SSE 订阅流的消息协议联合类型：
 * - `type: "event"`：每落盘一条新事件立即实时推送；
 * - `type: "done"`：运行结束并写入 `run_end` 后推送最终摘要并关闭订阅。
 */
export type AgentXRayStreamMessage =
  { type: "event"; event: AgentXRayEvent } | { type: "done"; run: AgentXRayRunSummary };

/**
 * 单次 Agent 运行持有的飞行记录仪句柄接口。
 */
export type FlightRecorder = {
  /** 本次运行的唯一 UUID。 */
  readonly runId: string;
  /** 本次运行落盘 `.jsonl` 的本机绝对路径。 */
  readonly filePath: string;
  /** 追加一条结构化事件到磁盘、更新统计并广播给在线订阅者（异常被内部吞并并返回 `null`）。 */
  emit: (draft: AgentXRayEventDraft) => AgentXRayEvent | null;
  /** 在助手消息落库后，将 `messageId` 回填绑定到本次运行索引，供聊天界面点击「透视」精准定位。 */
  bindMessage: (messageId: string) => void;
  /** 运行中途动态补全或修正元信息（例如主对话内路由命中 Skill 或切换了实际模型后更新）。 */
  updateMeta: (
    patch: Partial<Pick<AgentXRayRunSummary, "skillId" | "actionCardId" | "model">>,
  ) => void;
  /** 幂等地结束本次运行：补发 `run_end` 事件、从活跃表移除、落盘最终索引、通知并清理全部订阅者。 */
  finish: (
    status: Exclude<AgentXRayRunStatus, "running">,
    error?: string,
    detail?: Record<string, unknown>,
  ) => AgentXRayRunSummary;
  /** 返回当前运行摘要的浅拷贝快照（含独立拷贝的 `stats`），防止调用方外部意外篡改内部状态。 */
  summary: () => AgentXRayRunSummary;
};

/** 索引文件 `agent-runs/index.json` 的磁盘结构。 */
type RunsIndexFile = {
  /** 索引文件格式版本号（当前为 `1`）。 */
  version: 1;
  /** 按最近启动时间倒序排列的运行摘要列表。 */
  runs: AgentXRayRunSummary[];
};

/** 合法单段路径名白名单正则（防 `../` 路径穿越与非法文件名字符）。 */
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** 类型守卫：校验路径片段非空、非 `.` / `..` 且仅含安全文件名字符。 */
function isValidSegment(raw: string | undefined): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw !== "." &&
    raw !== ".." &&
    SAFE_SEGMENT.test(raw)
  );
}

/**
 * 当前进程内存中的活跃运行表（`runId -> summary`）。
 * 既用于实时查询正在运行中的任务，也用于在客户端重启后识别 `index.json` 中遗留的僵尸 `"running"` 记录。
 */
const activeRuns = new Map<string, AgentXRayRunSummary>();

/** 当前进程内存中的实时透视订阅者注册表（`runId -> Set<listener>`）。 */
const runListeners = new Map<string, Set<(msg: AgentXRayStreamMessage) => void>>();

/** 在非 Windows 系统尽力收紧目录/文件权限位，Windows 无 POSIX 权限模型直接跳过。 */
function secureMode(target: string, mode: number) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略不支持 chmod 的文件系统异常
  }
}

/** 将任意外部字符串（如 `sessionId`）清洗为安全的单级目录名，并裁剪至 96 字符上限。 */
function safeSegment(raw: string, fallback = "_standalone"): string {
  const cleaned = (raw || "").trim().replace(/[^A-Za-z0-9._-]+/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned.slice(0, 96);
}

/**
 * 校验目标路径 `targetPath` 是否严格位于 `baseDir` 目录内部（既防御路径穿越，也在多测试目录共享进程内存时按 `home` 隔离 `activeRuns`）。
 */
function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 计算 X-Ray 飞行记录仪根目录（`<home>/agent-runs`）。
 */
export function agentRunsDirectory(home: string): string {
  return path.join(home, "agent-runs");
}

/** 计算索引文件绝对路径（`<home>/agent-runs/index.json`）。 */
function indexFilePath(home: string): string {
  return path.join(agentRunsDirectory(home), "index.json");
}

/** 读取索引文件；文件缺失或 JSON 损坏时安全降级为空索引，保证透视台永不崩盘。 */
function readIndex(home: string): RunsIndexFile {
  const file = indexFilePath(home);
  if (!fs.existsSync(file)) return { version: 1, runs: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RunsIndexFile>;
    const runs = Array.isArray(parsed.runs) ? parsed.runs : [];
    return { version: 1, runs };
  } catch {
    return { version: 1, runs: [] };
  }
}

/** 通过「临时文件 + `renameSync` 原子替换」持久化索引文件，并强制目录 `0o700` 与文件 `0o600` 权限。 */
function writeIndex(home: string, index: RunsIndexFile) {
  const dir = agentRunsDirectory(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  secureMode(dir, 0o700);
  const file = indexFilePath(home);
  const tmp = file + "." + process.pid + "." + randomUUID().slice(0, 8) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), { mode: 0o600 });
  secureMode(tmp, 0o600);
  fs.renameSync(tmp, file);
  secureMode(file, 0o600);
}

/**
 * 向索引插入或置顶更新单条运行摘要，并按 FIFO 策略清理超出 `maxRuns` 上限的最旧档案文件。
 * 删除旧 `.jsonl` 后若其所属会话子目录变空，顺手清理空目录，防止长期运行残留大量空文件夹。
 */
function upsertIndexRun(home: string, summary: AgentXRayRunSummary, maxRuns: number) {
  const index = readIndex(home);
  const next = index.runs.filter((item) => item.runId !== summary.runId);
  next.unshift({ ...summary, stats: { ...summary.stats } });
  if (next.length > maxRuns) {
    const removed = next.splice(maxRuns);
    for (const stale of removed) {
      try {
        if (stale.filePath && fs.existsSync(stale.filePath)) {
          fs.unlinkSync(stale.filePath);
          const parent = path.dirname(stale.filePath);
          if (
            parent !== agentRunsDirectory(home) &&
            fs.existsSync(parent) &&
            fs.readdirSync(parent).length === 0
          ) {
            fs.rmdirSync(parent);
          }
        }
      } catch {
        // FIFO 磁盘清理采用尽力而为策略，单个文件占用失败不阻塞新运行写入
      }
    }
  }
  writeIndex(home, { version: 1, runs: next });
}

/** 向指定 `runId` 的全部实时订阅者广播消息（拷贝快照遍历并逐个捕获异常，防止某个断开的 SSE 回调影响其余监听者）。 */
function broadcast(runId: string, msg: AgentXRayStreamMessage) {
  const set = runListeners.get(runId);
  if (!set || set.size === 0) return;
  for (const listener of [...set]) {
    try {
      listener(msg);
    } catch {
      // 隔离单个订阅者的回调异常
    }
  }
}

/**
 * 订阅指定 `runId` 的实时飞行事件流（供 `/local/agent/runs/:runId/stream` SSE 接口使用）。
 *
 * @param runId - 目标运行 ID。
 * @param listener - 每当新事件落盘或运行结束时触发的回调函数。
 * @returns 取消订阅函数；当某 `runId` 下订阅者清零时自动回收 Map 条目防止内存泄漏。
 */
export function subscribeAgentXRayRun(
  runId: string,
  listener: (msg: AgentXRayStreamMessage) => void,
): () => void {
  const set = runListeners.get(runId) ?? new Set<(msg: AgentXRayStreamMessage) => void>();
  set.add(listener);
  runListeners.set(runId, set);
  return () => {
    const current = runListeners.get(runId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) runListeners.delete(runId);
  };
}

/** 判断指定 `runId` 是否正在当前进程内存中活跃运行。 */
export function isAgentXRayRunActive(runId: string): boolean {
  return activeRuns.has(runId);
}

/**
 * 列出指定 `home` 目录下当前正在运行中的所有活跃 Agent 任务（按启动时间倒序）。
 * 通过 `isInsideDir()` 过滤，确保并发测试或不同状态目录互不干扰。
 */
export function listActiveAgentRuns(home: string): AgentXRayRunSummary[] {
  const dir = agentRunsDirectory(home);
  const items: AgentXRayRunSummary[] = [];
  for (const active of activeRuns.values()) {
    if (active.status === "running" && isInsideDir(dir, active.filePath)) {
      items.push({ ...active, stats: { ...active.stats } });
    }
  }
  return items.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/**
 * 为单次 Agent 运行创建全保真、零截断的本机飞行记录仪（对应 `[P-17]`）。
 *
 * 生命周期流程：
 * 1. 创建 `<home>/agent-runs/<sessionFolder>/<runId>.jsonl`（权限 `0o600`），登记到 `activeRuns` 并更新 `index.json`；
 * 2. 自动写入第 1 条 `run_start` 事件；
 * 3. 运行期间持续调用 `emit()` 追加事件、累加统计并广播 SSE；
 * 4. 结束时调用 `finish()` 写入 `run_end`、移除 `activeRuns`、刷盘最终摘要并广播 `done` 释放订阅者。
 *
 * 所有磁盘写入均做故障隔离，保证任何 I/O 异常都不会阻断正常对话或 Skill 执行。
 *
 * @param options - 状态目录、会话 ID、运行类型、用户提问、模型名与可选关联标识。
 * @returns 飞行记录仪控制句柄 `FlightRecorder`。
 */
export function createFlightRecorder(options: {
  /** 客户端状态根目录。 */
  home: string;
  /** 关联会话 ID（无会话上下文的独立调用会落入 `_standalone` 子目录）。 */
  sessionId: string;
  /** 运行类型（排除只读转换用的 `legacy_trace`）。 */
  kind: Exclude<AgentXRayRunKind, "legacy_trace">;
  /** 触发本次运行的原始用户提示词。 */
  userPrompt: string;
  /** 主模型标识。 */
  model: string;
  /** 可选，关联 Skill ID。 */
  skillId?: string;
  /** 可选，关联动作卡片 ID。 */
  actionCardId?: string;
  /** 可选，初始关联的助手消息 ID（也可稍后调用 `bindMessage()` 补绑）。 */
  messageId?: string;
  /** 可选，`run_start` / `run_end` 事件的源码坐标。 */
  source?: AgentXRaySource;
  /** 可选，覆盖默认保留上限 `MAX_XRAY_RUNS`（500）。 */
  maxRuns?: number;
}): FlightRecorder {
  const runId = randomUUID();
  const maxRuns = Math.max(1, options.maxRuns ?? MAX_XRAY_RUNS);
  const sessionFolder = safeSegment(options.sessionId, "_standalone");
  const runDir = path.join(agentRunsDirectory(options.home), sessionFolder);
  const filePath = path.join(runDir, `${runId}.jsonl`);
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  const summary: AgentXRayRunSummary = {
    runId,
    source: "recorder",
    kind: options.kind,
    sessionId: options.sessionId,
    ...(options.messageId ? { messageId: options.messageId } : {}),
    ...(options.actionCardId ? { actionCardId: options.actionCardId } : {}),
    ...(options.skillId ? { skillId: options.skillId } : {}),
    userPrompt: options.userPrompt,
    model: options.model,
    status: "running",
    startedAt,
    eventCount: 0,
    totalBytes: 0,
    stats: {
      llmCalls: 0,
      toolCalls: 0,
      guardrails: 0,
      subAgents: 0,
      promptTokens: 0,
      completionTokens: 0,
    },
    filePath,
  };

  let seq = 0;
  let finished = false;
  // 按 agentId 去重记录参与本次运行的子 Agent 集合，避免同一子 Agent 多次生命周期事件被重复计数
  const seenSubAgents = new Set<string>();

  try {
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    secureMode(agentRunsDirectory(options.home), 0o700);
    secureMode(runDir, 0o700);
    fs.writeFileSync(filePath, "", { mode: 0o600 });
    secureMode(filePath, 0o600);
    activeRuns.set(runId, summary);
    upsertIndexRun(options.home, summary, maxRuns);
  } catch {
    // 磁盘初始化失败时静默降级，绝不中断主对话回合
  }

  /** 追加单条事件到 JSONL、同步更新内存统计并实时推送给透视台订阅者。 */
  const emit = (draft: AgentXRayEventDraft): AgentXRayEvent | null => {
    try {
      seq += 1;
      const event: AgentXRayEvent = {
        seq,
        ts: new Date().toISOString(),
        runId,
        ...draft,
      };
      const line = JSON.stringify(event) + "\n";
      const bytes = Buffer.byteLength(line, "utf8");
      fs.appendFileSync(filePath, line, "utf8");
      summary.eventCount = seq;
      summary.totalBytes += bytes;

      // 按事件类型增量维护顶层汇总指标，供 X-Ray 列表页直接渲染徽章与 Token 统计
      if (event.kind === "llm_response") {
        summary.stats.llmCalls += 1;
        const usage = event.data.usage as
          { promptTokens?: number; completionTokens?: number } | undefined;
        if (typeof usage?.promptTokens === "number" && Number.isFinite(usage.promptTokens)) {
          summary.stats.promptTokens += usage.promptTokens;
        }
        if (
          typeof usage?.completionTokens === "number" &&
          Number.isFinite(usage.completionTokens)
        ) {
          summary.stats.completionTokens += usage.completionTokens;
        }
      } else if (event.kind === "tool_execution") {
        summary.stats.toolCalls += 1;
      } else if (event.kind === "guardrail_event") {
        summary.stats.guardrails += 1;
      } else if (event.kind === "graph_checkpoint") {
        summary.stats.checkpoints = (summary.stats.checkpoints ?? 0) + 1;
      } else if (event.kind === "reflection_eval") {
        summary.stats.reflections = (summary.stats.reflections ?? 0) + 1;
      } else if (event.kind === "memory_event") {
        summary.stats.memoryOps = (summary.stats.memoryOps ?? 0) + 1;
      } else if (event.kind === "subagent_lifecycle") {
        if (event.agentId && !seenSubAgents.has(event.agentId)) {
          seenSubAgents.add(event.agentId);
          summary.stats.subAgents = seenSubAgents.size;
        }
      } else if (
        event.kind === "agent_start" &&
        event.parentAgentId &&
        !seenSubAgents.has(event.agentId)
      ) {
        // 兼容直接带 parentAgentId 启动的子 Agent（如 Critic 或自定义子循环）
        seenSubAgents.add(event.agentId);
        summary.stats.subAgents = seenSubAgents.size;
      }

      broadcast(runId, { type: "event", event });
      return event;
    } catch {
      return null;
    }
  };

  const runSource: AgentXRaySource = options.source ?? {
    file: "frontend/client/runtime/ai/flight-recorder.ts",
    fn: "createFlightRecorder",
  };

  // 自动记录第 1 条运行启动锚点事件
  emit({
    agentId: "system",
    source: runSource,
    kind: "run_start",
    title: options.skillId ? `启动 Skill /${options.skillId}` : "启动 Agent 对话回合",
    data: {
      kind: options.kind,
      sessionId: options.sessionId,
      ...(options.skillId ? { skillId: options.skillId } : {}),
      ...(options.actionCardId ? { actionCardId: options.actionCardId } : {}),
      model: options.model,
      userPrompt: options.userPrompt,
      filePath,
    },
  });

  const bindMessage = (messageId: string) => {
    if (!messageId) return;
    summary.messageId = messageId;
    try {
      upsertIndexRun(options.home, summary, maxRuns);
    } catch {
      // 索引更新采用尽力而为策略
    }
  };

  const updateMeta = (
    patch: Partial<Pick<AgentXRayRunSummary, "skillId" | "actionCardId" | "model">>,
  ) => {
    if (patch.skillId !== undefined) summary.skillId = patch.skillId;
    if (patch.actionCardId !== undefined) summary.actionCardId = patch.actionCardId;
    if (patch.model !== undefined) summary.model = patch.model;
    try {
      upsertIndexRun(options.home, summary, maxRuns);
    } catch {
      // 索引更新采用尽力而为策略
    }
  };

  const finish = (
    status: Exclude<AgentXRayRunStatus, "running">,
    error?: string,
    detail?: Record<string, unknown>,
  ): AgentXRayRunSummary => {
    // 幂等保护：允许 try/catch 与 finally 双路径安全调用，只有首次生效
    if (finished) return { ...summary, stats: { ...summary.stats } };
    finished = true;
    const finishedMs = Date.now();
    summary.status = status;
    summary.finishedAt = new Date(finishedMs).toISOString();
    summary.durationMs = Math.max(1, finishedMs - startedMs);
    if (error) summary.error = error;

    emit({
      agentId: "system",
      source: runSource,
      kind: "run_end",
      durationMs: summary.durationMs,
      title:
        status === "succeeded"
          ? "Agent 运行完成"
          : status === "cancelled"
            ? "Agent 运行已取消"
            : `Agent 运行失败${error ? `：${error.slice(0, 80)}` : ""}`,
      data: {
        status,
        durationMs: summary.durationMs,
        stats: { ...summary.stats },
        ...(error ? { error } : {}),
        ...(detail && Object.keys(detail).length ? { errorDetail: detail } : {}),
      },
    });

    activeRuns.delete(runId);
    try {
      upsertIndexRun(options.home, summary, maxRuns);
    } catch {
      // 索引持久化采用尽力而为策略
    }
    const snapshot = { ...summary, stats: { ...summary.stats } };
    broadcast(runId, { type: "done", run: snapshot });
    // 释放该运行的所有订阅者引用，避免长驻客户端进程累积内存
    runListeners.delete(runId);
    return snapshot;
  };

  return {
    runId,
    filePath,
    emit,
    bindMessage,
    updateMeta,
    finish,
    summary: () => ({ ...summary, stats: { ...summary.stats } }),
  };
}

/**
 * 旧版 `trace.ts` 单行 JSONL 结构的宽松兼容类型（用于将历史审查/检索轨迹平滑映射进 X-Ray 视图）。
 */
type LegacyTraceLine = {
  seq?: number;
  at?: string;
  type?: "prompt" | "thinking" | "tool" | "response" | "error";
  model?: string;
  system?: string;
  user?: string;
  tokensIn?: number;
  systemHash?: string;
  content?: string;
  name?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  resultSummary?: string;
  durationMs?: number;
  tokensOut?: number;
  parsed?: boolean;
  message?: string;
};

/**
 * 从旧版 `prompt` 行的 JSON 用户输入中反推 `agentId` 与可读标题：
 * - 含 `question` → 协调器主问答；
 * - 含 `repo.alias` → 单仓 Sub-Agent（`worker:<alias>`）；
 * - 含 `versionName` → 版本审查协调器。
 */
function parseLegacyPromptMeta(userRaw: string): {
  agentId: string;
  question?: string;
  repoAlias?: string;
} {
  try {
    const parsed = JSON.parse(userRaw) as {
      question?: string;
      repo?: { alias?: string };
      versionName?: string;
    };
    if (typeof parsed.question === "string") {
      return { agentId: "coordinator", question: parsed.question };
    }
    if (parsed.repo?.alias) {
      return { agentId: `worker:${parsed.repo.alias}`, repoAlias: parsed.repo.alias };
    }
    if (parsed.versionName) {
      return { agentId: "coordinator", question: `版本审查 ${parsed.versionName}` };
    }
  } catch {
    // 非 JSON 形态的普通文本 Prompt，直接按默认协调器处理
  }
  return { agentId: "coordinator" };
}

/** 按工具名推断旧轨迹中工具调用的源码坐标，方便透视台在缺失显式 `source` 时仍能精准溯源。 */
function resolveLegacyToolSource(toolName: string): AgentXRaySource {
  if (toolName === "analyze_repos") {
    return {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "createAnalyzeReposBatchTool",
    };
  }
  if (
    toolName === "list_repos" ||
    toolName === "search_code" ||
    toolName === "find_contracts" ||
    toolName === "read_code_slice" ||
    toolName === "find_files"
  ) {
    return {
      file: "frontend/client/skills/shared-tools/code-search-tools.ts",
      fn: toolName,
    };
  }
  if (
    toolName === "compare_staging" ||
    toolName === "list_range_commits" ||
    toolName === "diff_file_list" ||
    toolName === "show_commit_meta" ||
    toolName === "list_script_candidates" ||
    toolName === "show_file_diff"
  ) {
    return {
      file: "frontend/client/skills/shared-tools/review-tools.ts",
      fn: toolName,
    };
  }
  return {
    file: "frontend/client/runtime/ai/agent-loop.ts",
    fn: `runAgentLoop → ${toolName}`,
  };
}

/** 按旧轨迹所属的 Skill 与角色推断对应的入口源码坐标。 */
function resolveLegacySkillSource(skillId: string, isWorker: boolean): AgentXRaySource {
  if (isWorker) {
    return {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "runSingleRepoWorker",
    };
  }
  if (skillId === "code-search") {
    return {
      file: "frontend/client/skills/builtin/code-search/skill.ts",
      fn: "codeSearchSkillHandler.executeFromChat",
    };
  }
  if (skillId === "staging-review") {
    return {
      file: "frontend/client/skills/builtin/staging-review/skill.ts",
      fn: "reviewSnapshot",
    };
  }
  if (skillId === "branch-review") {
    return {
      file: "frontend/client/skills/builtin/branch-review/skill.ts",
      fn: "runBranchReview",
    };
  }
  return { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" };
}

/**
 * 将单个旧版 `trace.ts` JSONL 文件实时解析适配为标准 `AgentXRayRunSummary` 与 `AgentXRayEvent[]`。
 *
 * 适配规则：
 * - `prompt` → `llm_request`（同时识别多仓子 Worker 切换 `currentAgent`）；
 * - `thinking` / `response` → `llm_response`；
 * - `tool` → `tool_execution`（识别 `…(已截断)` 或 `truncated: true` 计入 `guardrails`）；
 * - `error` → `run_end` 并把整次状态标记为 `"failed"`。
 */
function parseLegacyTraceFile(
  runId: string,
  skillId: string,
  filePath: string,
): { run: AgentXRayRunSummary; events: AgentXRayEvent[] } | null {
  if (!fs.existsSync(filePath)) return null;
  let raw = "";
  let totalBytes = 0;
  try {
    const stat = fs.statSync(filePath);
    totalBytes = stat.size;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const events: AgentXRayEvent[] = [];
  const stats: AgentXRayRunStats = {
    llmCalls: 0,
    toolCalls: 0,
    guardrails: 0,
    subAgents: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
  let model = "";
  let userPrompt = `历史轨迹 /${skillId}`;
  let startedAt = "";
  let finishedAt = "";
  let currentAgent = "coordinator";
  const subAgents = new Set<string>();
  let hasError = false;
  let lastError = "";

  for (const [idx, line] of lines.entries()) {
    let entry: LegacyTraceLine;
    try {
      entry = JSON.parse(line) as LegacyTraceLine;
    } catch {
      continue;
    }
    const seq = typeof entry.seq === "number" ? entry.seq : idx + 1;
    const ts = entry.at || new Date().toISOString();
    if (!startedAt) startedAt = ts;
    finishedAt = ts;

    if (entry.type === "prompt") {
      if (!model && entry.model) model = entry.model;
      const meta = parseLegacyPromptMeta(entry.user || "");
      currentAgent = meta.agentId;
      if (meta.question && userPrompt.startsWith("历史轨迹")) {
        userPrompt = meta.question;
      }
      if (meta.repoAlias) {
        subAgents.add(meta.agentId);
        stats.subAgents = subAgents.size;
      }
      if (typeof entry.tokensIn === "number") stats.promptTokens += entry.tokensIn;
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        ...(meta.repoAlias ? { parentAgentId: "coordinator" } : {}),
        source: resolveLegacySkillSource(skillId, Boolean(meta.repoAlias)),
        kind: "llm_request",
        title: meta.repoAlias
          ? `Sub-Agent 初始 Prompt · ${meta.repoAlias}`
          : "初始 Prompt（旧 Trace）",
        data: {
          legacyType: "prompt",
          model: entry.model || model,
          systemHash: entry.systemHash,
          estimatedPromptTokens: entry.tokensIn,
          body: {
            model: entry.model || model,
            messages: [
              { role: "system", content: entry.system || "" },
              { role: "user", content: entry.user || "" },
            ],
          },
        },
      });
    } else if (entry.type === "thinking") {
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
        kind: "llm_response",
        title: "模型思考过程（旧 Trace）",
        data: {
          legacyType: "thinking",
          thinking: entry.content || "",
          thinkingChars: (entry.content || "").length,
        },
      });
    } else if (entry.type === "tool") {
      stats.toolCalls += 1;
      const resultText =
        typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result ?? null);
      const truncated =
        resultText.includes("…(已截断)") ||
        Boolean(
          entry.result &&
          typeof entry.result === "object" &&
          (entry.result as { truncated?: unknown }).truncated === true,
        );
      if (truncated) stats.guardrails += 1;
      const toolName = entry.name || "unknown";
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        durationMs: entry.durationMs,
        source: resolveLegacyToolSource(toolName),
        kind: "tool_execution",
        title: `调用工具 ${toolName}`,
        data: {
          legacyType: "tool",
          name: toolName,
          args: entry.args || {},
          rawResult: entry.result,
          summary: entry.resultSummary || "",
          truncated,
        },
      });
    } else if (entry.type === "response") {
      stats.llmCalls += 1;
      if (typeof entry.tokensOut === "number") stats.completionTokens += entry.tokensOut;
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
        kind: "llm_response",
        title: entry.parsed ? "模型最终/结构化输出（旧 Trace）" : "工具轮过场正文（旧 Trace）",
        data: {
          legacyType: "response",
          parsed: Boolean(entry.parsed),
          content: entry.content || "",
          contentChars: (entry.content || "").length,
          usage: {
            ...(typeof entry.tokensOut === "number" ? { completionTokens: entry.tokensOut } : {}),
          },
        },
      });
    } else if (entry.type === "error") {
      hasError = true;
      lastError = entry.message || "旧轨迹错误";
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        source: resolveLegacySkillSource(skillId, false),
        kind: "run_end",
        title: "执行错误（旧 Trace）",
        data: {
          legacyType: "error",
          error: lastError,
        },
      });
    }
  }

  const startMs = startedAt ? Date.parse(startedAt) : Date.now();
  const endMs = finishedAt ? Date.parse(finishedAt) : startMs;
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(1, endMs - startMs) : undefined;

  return {
    run: {
      runId,
      source: "legacy_trace",
      kind: "legacy_trace",
      sessionId: "",
      skillId,
      userPrompt,
      model: model || "unknown",
      status: hasError ? "failed" : "succeeded",
      startedAt: startedAt || new Date().toISOString(),
      finishedAt: finishedAt || startedAt || new Date().toISOString(),
      durationMs,
      eventCount: events.length,
      totalBytes,
      stats,
      filePath,
      ...(lastError ? { error: lastError } : {}),
    },
    events,
  };
}

/**
 * 将虚拟旧轨迹 ID（`legacy:code-search:<jobId>` 或 `legacy:staging-review|branch-review:<releaseId>:<runId>`）
 * 映射为本机真实文件路径，并通过 `isValidSegment()` 与 `isInsideDir()` 严防路径穿越攻击。
 */
function resolveLegacyRunFile(
  home: string,
  runId: string,
): { skillId: string; filePath: string } | null {
  if (!runId.startsWith("legacy:")) return null;
  const parts = runId.split(":");
  if (parts[1] === "code-search" && parts.length === 3 && isValidSegment(parts[2])) {
    const baseDir = path.join(home, "code-search");
    const filePath = path.join(baseDir, parts[2], "trace.jsonl");
    if (!isInsideDir(baseDir, filePath)) return null;
    return {
      skillId: "code-search",
      filePath,
    };
  }
  if (
    (parts[1] === "staging-review" || parts[1] === "branch-review") &&
    parts.length === 4 &&
    isValidSegment(parts[2]) &&
    isValidSegment(parts[3])
  ) {
    const fileName = parts[1] === "staging-review" ? "ai-trace.jsonl" : "branch-review-trace.jsonl";
    const baseDir = path.join(home, "reviews");
    const filePath = path.join(baseDir, parts[2], parts[3], fileName);
    if (!isInsideDir(baseDir, filePath)) return null;
    return {
      skillId: parts[1],
      filePath,
    };
  }
  return null;
}

/** 扫描本机旧目录（`<home>/code-search` 与 `<home>/reviews`）并汇总所有旧版轨迹的运行摘要。 */
function scanLegacyTraceSummaries(home: string): AgentXRayRunSummary[] {
  const results: AgentXRayRunSummary[] = [];

  const codeSearchDir = path.join(home, "code-search");
  if (fs.existsSync(codeSearchDir)) {
    try {
      for (const entry of fs.readdirSync(codeSearchDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SAFE_SEGMENT.test(entry.name)) continue;
        const file = path.join(codeSearchDir, entry.name, "trace.jsonl");
        const parsed = parseLegacyTraceFile(
          `legacy:code-search:${entry.name}`,
          "code-search",
          file,
        );
        if (parsed) results.push(parsed.run);
      }
    } catch {
      // 忽略不可读的旧目录
    }
  }

  const reviewsDir = path.join(home, "reviews");
  if (fs.existsSync(reviewsDir)) {
    try {
      for (const relEntry of fs.readdirSync(reviewsDir, { withFileTypes: true })) {
        if (!relEntry.isDirectory() || !SAFE_SEGMENT.test(relEntry.name)) continue;
        const relPath = path.join(reviewsDir, relEntry.name);
        for (const runEntry of fs.readdirSync(relPath, { withFileTypes: true })) {
          if (!runEntry.isDirectory() || !SAFE_SEGMENT.test(runEntry.name)) continue;
          const runPath = path.join(relPath, runEntry.name);
          const aiFile = path.join(runPath, "ai-trace.jsonl");
          if (fs.existsSync(aiFile)) {
            const parsed = parseLegacyTraceFile(
              `legacy:staging-review:${relEntry.name}:${runEntry.name}`,
              "staging-review",
              aiFile,
            );
            if (parsed) results.push(parsed.run);
          }
          const branchFile = path.join(runPath, "branch-review-trace.jsonl");
          if (fs.existsSync(branchFile)) {
            const parsed = parseLegacyTraceFile(
              `legacy:branch-review:${relEntry.name}:${runEntry.name}`,
              "branch-review",
              branchFile,
            );
            if (parsed) results.push(parsed.run);
          }
        }
      }
    } catch {
      // 忽略不可读的旧审查目录
    }
  }

  return results;
}

/**
 * 僵尸运行状态自愈：
 * 若磁盘索引中某条记录仍显示 `status === "running"`，但当前进程内存 `activeRuns` 中并不存在该 `runId`，
 * 说明客户端进程曾在该次运行中途崩溃或重启；读取时将其归一为 `status: "failed"`，避免前端一直显示无限旋转中。
 */
function normalizeRunSummary(item: AgentXRayRunSummary): AgentXRayRunSummary {
  if (item.status === "running" && !activeRuns.has(item.runId)) {
    return {
      ...item,
      status: "failed",
      error: item.error || "运行未正常结束（客户端已重启）",
      stats: { ...item.stats },
    };
  }
  return { ...item, stats: { ...item.stats } };
}

/**
 * 列出指定本机状态目录下的全部 Agent X-Ray 运行记录（合并磁盘索引、内存活跃态及可选旧轨迹，按开始时间倒序）。
 *
 * @param home - 客户端状态根目录。
 * @param options - 可选过滤项：`sessionId`（仅查指定会话）、`includeLegacy`（默认 `true` 包含旧轨迹）。
 * @returns 排序后的运行摘要列表。
 */
export function listAgentXRayRuns(
  home: string,
  options?: { sessionId?: string; includeLegacy?: boolean },
): AgentXRayRunSummary[] {
  const indexed = readIndex(home).runs;
  const byId = new Map<string, AgentXRayRunSummary>();
  for (const item of indexed) {
    byId.set(item.runId, normalizeRunSummary(item));
  }
  // 用内存实时快照覆盖磁盘索引中的同一 runId，保证正在执行的任务展示最新的 eventCount 与 stats
  for (const active of activeRuns.values()) {
    if (isInsideDir(agentRunsDirectory(home), active.filePath)) {
      byId.set(active.runId, { ...active, stats: { ...active.stats } });
    }
  }

  let list = [...byId.values()];
  if (options?.sessionId) {
    list = list.filter((item) => item.sessionId === options.sessionId);
  }
  if (options?.includeLegacy !== false) {
    list = [...list, ...scanLegacyTraceSummaries(home)];
  }
  return list.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/** 在内存活跃表与磁盘索引中按 `runId` 查找新飞行记录仪的运行摘要。 */
function findRecorderRunSummary(home: string, runId: string): AgentXRayRunSummary | null {
  const active = activeRuns.get(runId);
  if (active && isInsideDir(agentRunsDirectory(home), active.filePath)) {
    return { ...active, stats: { ...active.stats } };
  }
  const index = readIndex(home);
  const found = index.runs.find((item) => item.runId === runId);
  return found ? normalizeRunSummary(found) : null;
}

/** 逐行读取 `.jsonl` 事件文件，自动忽略并发追加时可能出现的半截尾行以保障实时读安全。 */
function readJsonlEvents(filePath: string): AgentXRayEvent[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const events: AgentXRayEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as AgentXRayEvent);
    } catch {
      // 跳过正在写入中的不完整尾行
    }
  }
  return events;
}

/**
 * 为未显式记录 `source` 字段的早期录盘事件补推源码坐标（`file` + `fn`），
 * 保证透视台点击任意节点均可跳转到对应的核心模块说明与代码位置。
 */
function inferRecordedEventSource(
  event: AgentXRayEvent,
  runKind: AgentXRayRunKind,
): AgentXRaySource {
  if (event.kind === "run_start" || event.kind === "run_end") {
    return runKind === "action"
      ? { file: "frontend/client/agent-routes.ts", fn: "POST /local/agent/actions/:cardId/execute" }
      : { file: "frontend/client/agent-routes.ts", fn: "POST /local/agent/sessions/:id/turns" };
  }
  if (event.kind === "llm_request" || event.kind === "llm_response") {
    return { file: "frontend/client/runtime/ai/llm-client.ts", fn: "completeChat" };
  }
  if (event.kind === "evidence_ledger") {
    return {
      file: "frontend/client/runtime/code-search/evidence.ts",
      fn: "EvidenceLedger.verifyMarkdownCitations",
    };
  }
  if (event.kind === "subagent_lifecycle") {
    return {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "runSingleRepoWorker",
    };
  }
  if (event.kind === "action_execution") {
    const phase = typeof event.data.phase === "string" ? event.data.phase : "";
    if (phase === "resolve_bindings") {
      return {
        file: "frontend/client/agent-action-executor.ts",
        fn: "resolveUpstreamBindingsForTask",
      };
    }
    if (phase === "card_start" || phase === "card_done") {
      return {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/actions/:cardId/execute",
      };
    }
    return { file: "frontend/client/agent-action-executor.ts", fn: "executeTaskPlan" };
  }
  if (event.kind === "context_assembled") {
    if (event.agentId === "main") {
      return {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/sessions/:id/turns",
      };
    }
    if (event.agentId === "coordinator") {
      return {
        file: "frontend/client/skills/builtin/code-search/skill.ts",
        fn: "codeSearchSkillHandler.executeFromChat",
      };
    }
    if (event.agentId.startsWith("skill:staging-review")) {
      return {
        file: "frontend/client/skills/builtin/staging-review/skill.ts",
        fn: "reviewSnapshot",
      };
    }
    if (event.agentId.startsWith("skill:branch-review")) {
      return {
        file: "frontend/client/skills/builtin/branch-review/skill.ts",
        fn: "runBranchReview",
      };
    }
    if (event.agentId.startsWith("skill:repo-summary")) {
      return { file: "frontend/client/skills/builtin/repo-summary/skill.ts", fn: "runRepoSummary" };
    }
    if (event.agentId.startsWith("skill:push-plan")) {
      return { file: "frontend/client/skills/builtin/push-plan/skill.ts", fn: "suggestPushPlan" };
    }
    return { file: "frontend/client/agent-routes.ts", fn: "POST /local/agent/sessions/:id/turns" };
  }
  if (event.kind === "tool_execution") {
    const toolName = String(event.data.toolName || event.data.name || "");
    if (event.agentId === "main") {
      if (toolName === "run_skill" || toolName === "load_skill") {
        return { file: "frontend/client/agent-routes.ts", fn: `buildSkillMetaTools.${toolName}` };
      }
      if (toolName === "propose_task_plan") {
        return { file: "frontend/client/agent-task-plan-tool.ts", fn: "createTaskPlanTool" };
      }
      if (toolName.startsWith("propose_update_")) {
        return {
          file: "frontend/client/agent-update-tools.ts",
          fn: `createChatUpdateTools.${toolName}`,
        };
      }
      if (
        toolName === "propose_open_workspace_tool" ||
        toolName === "propose_dispatch_workers" ||
        toolName === "propose_archive_release" ||
        toolName === "propose_send_notification" ||
        toolName === "propose_manage_repository_group" ||
        toolName === "list_repository_groups" ||
        toolName === "list_notification_channels" ||
        toolName === "get_review_notification_preview" ||
        toolName === "get_workspace_git_status" ||
        toolName === "list_workspace_sessions" ||
        toolName === "get_workspace_progress_feedback" ||
        toolName === "get_workspace_artifacts" ||
        toolName === "inspect_worker_batch" ||
        toolName === "answer_worker_decision"
      ) {
        return {
          file: "frontend/client/agent-workflow-tools.ts",
          fn: `createChatWorkflowTools.${toolName}`,
        };
      }
      return {
        file: "frontend/client/agent-tools.ts",
        fn: `createChatAgentTools.${toolName || "execute"}`,
      };
    }
    return resolveLegacyToolSource(toolName);
  }
  if (event.kind === "guardrail_event") {
    const rule = typeof event.data.rule === "string" ? event.data.rule : "";
    if (rule.startsWith("P-01")) {
      return event.agentId === "main"
        ? { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "serializeToolOutput" }
        : { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "serializeLoopToolOutput" };
    }
    if (rule.startsWith("P-16")) {
      return {
        file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
        fn: "createAnalyzeReposBatchTool.execute",
      };
    }
    if (rule.includes("branch_review")) {
      return {
        file: "frontend/client/skills/builtin/branch-review/skill.ts",
        fn: "parseBranchReviewDetailed",
      };
    }
    if (rule.includes("staging_script_changes")) {
      return {
        file: "frontend/client/skills/builtin/staging-review/skill.ts",
        fn: "splitScriptChangesOutput",
      };
    }
    if (rule.includes("repo_summary")) {
      return {
        file: "frontend/client/skills/builtin/repo-summary/skill.ts",
        fn: "mergeRepoSummaryPrior",
      };
    }
    if (rule.includes("push_plan")) {
      return {
        file: "frontend/client/skills/builtin/push-plan/skill.ts",
        fn: "parsePushPlanSuggestion",
      };
    }
    if (rule.startsWith("P-10") || rule.startsWith("P-11")) {
      return { file: "frontend/client/agent-action-executor.ts", fn: "executeTaskPlan" };
    }
    return event.agentId === "main"
      ? { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" }
      : { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" };
  }
  // 其余事件类型（如 agent_start、budget_tick 等）按主对话/子循环归属兜底
  return event.agentId === "main"
    ? { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" }
    : { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" };
}

/**
 * 将原始事件数组包装为前端信封，并在大文件模式（`!full && totalBytes > 2MB`）下对超过 `64KB` 的单条事件启用延迟加载：
 * - 延迟加载时保留全部时间线元信息与前 1200 字符预览，避免单个 10MB 档案瞬间卡死浏览器主线程；
 * - 用户点击展开该事件后，前端再调用 `readAgentXRayEvent()` 按 `seq` 获取 100% 原始字节。
 */
function wrapEnvelopes(
  events: AgentXRayEvent[],
  totalBytes: number,
  full: boolean,
  runKind: AgentXRayRunKind,
): AgentXRayEventEnvelope[] {
  const shouldDefer = !full && totalBytes > INLINE_RUN_MAX_BYTES;
  return events.map((rawEvent) => {
    const event: AgentXRayEvent = rawEvent.source
      ? rawEvent
      : { ...rawEvent, source: inferRecordedEventSource(rawEvent, runKind) };
    const serialized = JSON.stringify(event.data);
    const payloadBytes = Buffer.byteLength(serialized, "utf8");
    if (shouldDefer && payloadBytes > OVERSIZED_EVENT_BYTES) {
      return {
        ...event,
        deferred: true,
        payloadBytes,
        data: {
          _deferred: true,
          payloadBytes,
          preview: serialized.slice(0, 1200),
        },
      };
    }
    return { ...event, payloadBytes };
  });
}

/**
 * 读取指定 `runId` 的完整运行详情（统一兼容新飞行记录仪档案与 `legacy:*` 旧轨迹）。
 *
 * @param home - 客户端状态根目录。
 * @param runId - 目标运行 ID。
 * @param options - 可选，`full: true` 禁用大文件延迟折叠、强制内联 100% 原始事件正文。
 * @returns 运行摘要与事件信封列表；目标不存在时返回 `null`。
 */
export function readAgentXRayRun(
  home: string,
  runId: string,
  options?: { full?: boolean },
): AgentXRayRunDetail | null {
  const legacy = resolveLegacyRunFile(home, runId);
  if (legacy) {
    const parsed = parseLegacyTraceFile(runId, legacy.skillId, legacy.filePath);
    if (!parsed) return null;
    return {
      run: parsed.run,
      events: wrapEnvelopes(
        parsed.events,
        parsed.run.totalBytes,
        Boolean(options?.full),
        parsed.run.kind,
      ),
    };
  }

  const summary = findRecorderRunSummary(home, runId);
  if (!summary) return null;
  const events = readJsonlEvents(summary.filePath);
  const totalBytes = fs.existsSync(summary.filePath)
    ? fs.statSync(summary.filePath).size
    : summary.totalBytes;
  const enrichedSummary: AgentXRayRunSummary = {
    ...summary,
    eventCount: events.length,
    totalBytes,
  };
  return {
    run: enrichedSummary,
    events: wrapEnvelopes(events, totalBytes, Boolean(options?.full), summary.kind),
  };
}

/**
 * 按序号 `seq` 精确读取某次运行中的单条 100% 原始未折叠事件（用于前端展开 `deferred: true` 大事件）。
 *
 * @param home - 客户端状态根目录。
 * @param runId - 目标运行 ID。
 * @param seq - 事件序号（从 1 开始）。
 * @returns 完整事件对象；未找到时返回 `null`。
 */
export function readAgentXRayEvent(
  home: string,
  runId: string,
  seq: number,
): AgentXRayEvent | null {
  const detail = readAgentXRayRun(home, runId, { full: true });
  if (!detail) return null;
  return detail.events.find((item) => item.seq === seq) ?? null;
}

/**
 * 直接读取某次运行的原始 `.jsonl` 文件文本与推荐下载文件名（供 X-Ray 透视台「导出原始 JSONL」功能使用）。
 *
 * @param home - 客户端状态根目录。
 * @param runId - 目标运行 ID（支持新记录与 `legacy:*` 旧轨迹）。
 * @returns 文件名与完整 UTF-8 文本；目标文件不存在时返回 `null`。
 */
export function readAgentXRayRawFile(
  home: string,
  runId: string,
): { fileName: string; content: string } | null {
  const legacy = resolveLegacyRunFile(home, runId);
  if (legacy) {
    if (!fs.existsSync(legacy.filePath)) return null;
    return {
      fileName: `${runId.replace(/:/g, "_")}.jsonl`,
      content: fs.readFileSync(legacy.filePath, "utf8"),
    };
  }
  const summary = findRecorderRunSummary(home, runId);
  if (!summary || !fs.existsSync(summary.filePath)) return null;
  return {
    fileName: `agent-run-${summary.runId}.jsonl`,
    content: fs.readFileSync(summary.filePath, "utf8"),
  };
}

/**
 * 清空指定本机状态目录下的全部新飞行记录仪档案（不影响旧版 `reviews/` 与 `code-search/` 轨迹目录）。
 * 同时清理属于该目录的进程内存活跃表与订阅者，避免悬空引用。
 *
 * @param home - 客户端状态根目录。
 * @returns 本次清理前索引中记录的运行条数 `deletedRuns`。
 */
export function clearAgentXRayRuns(home: string): { deletedRuns: number } {
  const dir = agentRunsDirectory(home);
  const index = readIndex(home);
  const deletedRuns = index.runs.length;
  for (const [runId, active] of activeRuns.entries()) {
    if (isInsideDir(dir, active.filePath)) {
      activeRuns.delete(runId);
      runListeners.delete(runId);
    }
  }
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { deletedRuns };
}
