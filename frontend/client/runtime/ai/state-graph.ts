/**
 * @module runtime/ai/state-graph
 * @description 受 LangGraph 启发的轻量级确定性有向状态图引擎与持久化检查点（Checkpointer）基础设施。
 *
 * 对应《Agent 工程风险与踩坑台账》中的：
 * - `[P-21]`（重型隔离 Skill 状态机化与按 `threadId` 磁盘断点续跑）；
 * - `[P-22]`（主对话 `runChatAgentTurn` 接入 `StateGraph` + `LazyInterruptFileCheckpointer`，实现 Tool-level HITL 审批中断与跨进程无损恢复）。
 *
 * 核心能力一览：
 * 1. **强类型共享状态**：每个节点接收当前完整状态 `TState`，仅返回局部增量 `Partial<TState>`，由引擎做不可变浅合并；
 * 2. **普通边与条件路由边**：支持静态 `addEdge()` 与基于实时状态的动态 `addConditionalEdges()` 短路跳转；
 * 3. **HITL `interruptBefore` 暂停与恢复**：进入目标节点前自动冻结落盘 `status: "interrupted"` 检查点并返回，
 *    待用户审批后携带 `resume: true` 与 `statePatch` 唤醒同一 `threadId`，精准跳过当前节点的首次重复中断并续跑后续回路；
 * 4. **三级可插拔 Checkpointer**：
 *    - `MemoryCheckpointer`：纯内存存储，适合单元测试或无需持久化的短生命周期图；
 *    - `FileCheckpointer`：按 `threadId` 落盘至 `<home>/agent-checkpoints/<threadId>.json`（原子写 + `0o600` + 单线程保留最近 60 个检查点 + 全局上限 200 线程自动淘汰）；
 *    - `LazyInterruptFileCheckpointer`：普通对话全程纯内存零磁盘 I/O，一旦遇到 `interrupted` 立即将整条历史链原子刷盘，后续读写自动切到磁盘（兼顾性能与崩溃恢复）；
 * 5. **原生 X-Ray 透视埋点**：每个节点执行/中断/失败自动写入 `graph_checkpoint` 事件，并在首条事件附带静态拓扑 `topology` 供前端流程图渲染。
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentXRaySource, FlightRecorder } from "./flight-recorder.ts";

/** 状态图虚拟入口哨兵节点 ID（调用方通过 `addEdge(GRAPH_START, firstNode)` 声明首个业务节点）。 */
export const GRAPH_START = "__start__";
/** 状态图虚拟终态哨兵节点 ID（迁移至此节点时结束执行循环并返回 `status: "completed"`）。 */
export const GRAPH_END = "__end__";
/** `FileCheckpointer` 磁盘目录默认保留的最大线程文件数；超限时按文件修改时间淘汰最旧线程。 */
export const MAX_CHECKPOINT_THREADS = 200;
/** 单条检查点状态中单个字符串字段的序列化硬上限（64KB），防止极端大工具输出撑爆检查点 JSON 文件。 */
export const MAX_CHECKPOINT_STRING_CHARS = 64_000;

/**
 * 图节点在 Agent 架构中的逻辑角色标签（用于 X-Ray 流程图配色与节点分组展示）：
 * - `"planner"`：规划/决策节点（如主对话 LLM 推理）；
 * - `"supervisor"`：多 Agent 协调/调度节点；
 * - `"executor"`：工具或子任务执行节点；
 * - `"critic"`：质量评审与反思修订节点；
 * - `"workflow"`：通用确定性流程/审批注入节点。
 */
export type GraphNodeRole = "planner" | "supervisor" | "executor" | "critic" | "workflow";

/**
 * 注册图节点时附加的可选展示与溯源元数据。
 */
export type GraphNodeMeta = {
  /** 面向人类展示的节点中文标题（未提供时回退为节点 ID）。 */
  label?: string;
  /** 节点逻辑角色，默认 `"workflow"`。 */
  role?: GraphNodeRole;
  /** 可选，节点的详细职责描述（显示在拓扑图悬停提示中）。 */
  description?: string;
  /** 可选，节点实现对应的源码坐标（写入 `graph_checkpoint` 事件供透视台溯源）。 */
  source?: AgentXRaySource;
};

/**
 * 检查点及整次图执行的生命周期状态：
 * - `"running"`：节点执行完成且已确定下一跳，流程正常推进中；
 * - `"interrupted"`：命中 `interruptBefore` 主动暂停，等待人工审批或外部状态注入；
 * - `"completed"`：节点执行完成后下一跳为 `GRAPH_END`，流程正常结束；
 * - `"failed"`：节点抛出未捕获异常并已落盘现场快照（`nextNode` 指向失败节点自身以便重试）。
 */
export type GraphCheckpointStatus = "running" | "interrupted" | "completed" | "failed";

/**
 * 触发本次检查点迁移所走边的语义类别：
 * - `"start"`：入口边；
 * - `"normal"`：静态无条件边；
 * - `"conditional"`：经条件路由函数动态裁决的分支边；
 * - `"interrupt"`：命中 `interruptBefore` 断点暂停产生的伪边；
 * - `"end"`：通往 `GRAPH_END` 的终结边。
 */
export type GraphEdgeKind = "start" | "normal" | "conditional" | "interrupt" | "end";

/**
 * 状态图单步落盘的不可变检查点快照。
 *
 * @template TState - 状态图承载的业务状态对象类型。
 */
export type GraphCheckpoint<TState = Record<string, unknown>> = {
  /** 检查点唯一 ID（形如 `cp-<step>-<6位hex>`）。 */
  checkpointId: string;
  /** 可选，前驱检查点 ID，串联形成可时间旅行回放的链表。 */
  parentCheckpointId?: string;
  /** 所属执行线程 ID（同一 `threadId` 下的中断、恢复、多轮续跑共享同一条检查点链）。 */
  threadId: string;
  /** 所属状态图定义 ID（如 `"chat-agent-loop"`）。 */
  graphId: string;
  /** 线程内全局单调递增的步骤编号（跨越中断与多次恢复持续累加）。 */
  step: number;
  /** 刚刚执行完毕（或准备执行而被中断/失败）的当前节点 ID。 */
  nodeId: string;
  /** 可选，节点展示名称。 */
  nodeLabel?: string;
  /** 可选，节点逻辑角色。 */
  nodeRole?: GraphNodeRole;
  /** 下一步待进入的目标节点 ID（恢复执行时引擎直接从该节点起步；中断/失败时指向当前节点自身）。 */
  nextNode: string;
  /** 本步状态迁移所经边的类型。 */
  edgeKind: GraphEdgeKind;
  /** 可选，边标签（如条件分支名或 `interruptBefore(apply_approval)`）。 */
  edgeLabel?: string;
  /** 本检查点的生命周期状态。 */
  status: GraphCheckpointStatus;
  /** 本步结束时刻的完整状态深拷贝快照。 */
  state: TState;
  /** 相对节点执行前发生变化的顶层状态键列表（便于透视台高亮「这一步改了什么」）。 */
  stateKeysChanged: string[];
  /** 可选，标记该检查点是否为一次 `resume` 唤醒后的首个落盘点。 */
  resumed?: boolean;
  /** 可选，当 `status === "failed"` 时记录抛出的错误消息。 */
  error?: string;
  /** 检查点创建时刻的 ISO-8601 UTC 时间戳。 */
  createdAt: string;
  /** 可选，当前节点执行耗时（毫秒，中断暂停点无执行耗时）。 */
  durationMs?: number;
};

/**
 * 单个执行线程的概览摘要（用于列出可恢复/历史线程列表，避免把全部检查点状态反序列化到前端）。
 */
export type GraphThreadSummary = {
  /** 线程 ID。 */
  threadId: string;
  /** 所属状态图 ID。 */
  graphId: string;
  /** 最新检查点的状态。 */
  status: GraphCheckpointStatus;
  /** 最新检查点 ID。 */
  latestCheckpointId: string;
  /** 当前线程累计保存的检查点数量。 */
  checkpointCount: number;
  /** 最后落盘的节点 ID。 */
  lastNodeId: string;
  /** 下一次恢复时将要执行的节点 ID。 */
  nextNode: string;
  /** 最新检查点的创建时间。 */
  updatedAt: string;
  /** 可选，若最新状态为失败则附带错误信息。 */
  error?: string;
};

/**
 * 状态图检查点持久化存储抽象接口。
 * 调用方可按场景在 `MemoryCheckpointer`、`FileCheckpointer` 与 `LazyInterruptFileCheckpointer` 间无痛切换。
 */
export interface GraphCheckpointer<TState = Record<string, unknown>> {
  /** 追加保存一条新检查点。 */
  save(checkpoint: GraphCheckpoint<TState>): void;
  /** 按时间顺序加载指定 `threadId` 的完整检查点链。 */
  loadThread(threadId: string): GraphCheckpoint<TState>[];
  /** 读取指定 `threadId` 的最新一条检查点（线程不存在时返回 `null`）。 */
  latest(threadId: string): GraphCheckpoint<TState> | null;
  /** 按 `threadId` 与 `checkpointId` 精确读取历史中某一个时间点的检查点（支持时间旅行回放）。 */
  get(threadId: string, checkpointId: string): GraphCheckpoint<TState> | null;
  /** 列出当前存储中全部线程的最新概览摘要（按 `updatedAt` 倒序）。 */
  listThreads(): GraphThreadSummary[];
  /**
   * 可选，原地安全更新某线程最新检查点的 `state`（例如主对话中待审批动作卡片在后端落库生成 `cardId` 后，
   * 需要把 `cardId` 回填绑定进刚刚中断落盘的 `pendingApprovals` 状态中，供恢复时精确映射）。
   */
  updateLatestState?(
    threadId: string,
    updater: (state: TState) => TState,
  ): GraphCheckpoint<TState> | null;
}

/**
 * 传入每个节点处理函数的运行时只读执行上下文。
 */
export type GraphNodeContext = {
  /** 当前执行线程 ID。 */
  threadId: string;
  /** 当前状态图 ID。 */
  graphId: string;
  /** 当前正在执行的全局步号（从 1 开始）。 */
  step: number;
  /** 可选，外部取消信号（长耗时节点应透传至子操作以支持实时取消）。 */
  signal?: AbortSignal;
};

/** 节点业务处理函数签名：可同步或异步返回待浅合并的状态增量，或返回 `void` 表示不改状态。 */
type GraphNodeHandler<TState> = (
  state: TState,
  ctx: GraphNodeContext,
) => Promise<Partial<TState> | void> | Partial<TState> | void;

/** 条件路由决策函数签名：直接返回目标分支名/节点 ID，或返回附带展示标签的 `{ next, label }`。 */
type ConditionalRouter<TState> = (state: TState) => string | { next: string; label?: string };

/** 内部节点注册表条目。 */
type NodeRegistration<TState> = {
  id: string;
  handler: GraphNodeHandler<TState>;
  meta: GraphNodeMeta;
};

/** 内部边注册表条目（普通静态边或动态条件路由边）。 */
type EdgeRegistration<TState> =
  | { kind: "normal"; from: string; to: string; label?: string }
  | {
      kind: "conditional";
      from: string;
      router: ConditionalRouter<TState>;
      targets?: Record<string, string>;
    };

/**
 * 状态图的静态拓扑结构描述（写入首条 `graph_checkpoint` 事件，供 X-Ray 透视台绘制完整流程图）。
 */
export type GraphTopology = {
  /** 状态图 ID。 */
  graphId: string;
  /** 全部已注册业务节点的描述数组。 */
  nodes: Array<{ id: string; label: string; role: GraphNodeRole; description?: string }>;
  /** 全部静态边及已声明 `targets` 的条件边清单。 */
  edges: Array<{
    from: string;
    to: string;
    kind: "normal" | "conditional";
    label?: string;
  }>;
};

/** 合法单段文件名正则（防止 `threadId` 注入路径分隔符或 `..`）。 */
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** 将任意 `threadId` 清洗为安全的单段文件名（最长 96 字符），非法输入回退为随机线程名。 */
function safeThreadSegment(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .slice(0, 96);
  if (!cleaned || cleaned === "." || cleaned === ".." || !SAFE_SEGMENT.test(cleaned)) {
    return `thread_${randomUUID().slice(0, 8)}`;
  }
  return cleaned;
}

/**
 * 深拷贝并清洗检查点状态对象：
 * - 剔除无法 JSON 序列化的 `function` 与 `symbol`；
 * - 对超过 `maxStringChars`（默认 64KB）的巨型字符串做带原长标注的截断保护，避免单个超长字段把检查点文件撑到几十 MB；
 * - 遇到循环引用等异常时降级返回空对象，避免检查点序列化拖垮主流程。
 */
function safeCloneJson<T>(value: T, maxStringChars = MAX_CHECKPOINT_STRING_CHARS): T {
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v: unknown) => {
        if (typeof v === "function" || typeof v === "symbol") return undefined;
        if (typeof v === "string" && v.length > maxStringChars) {
          return v.slice(0, maxStringChars) + `…[truncated ${v.length} chars]`;
        }
        return v;
      }),
    ) as T;
  } catch {
    return {} as T;
  }
}

/**
 * 为 X-Ray `graph_checkpoint` 遥测事件生成紧凑的状态摘要：
 * 磁盘 Checkpointer 保存完整状态以支持无损恢复，而遥测流只保留截断字符串、数组长度+前 3 项样本或对象键名清单，
 * 防止每次节点迁移都在飞行记录仪里重复拷贝庞大的完整 `messages[]` 历史。
 */
function summarizeStateForTelemetry(state: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (value === undefined) continue;
    if (typeof value === "string") {
      summary[key] = value.length > 240 ? `${value.slice(0, 240)}…(${value.length} chars)` : value;
    } else if (Array.isArray(value)) {
      summary[key] = { count: value.length, sample: value.slice(0, 3) };
    } else if (value && typeof value === "object") {
      const keys = Object.keys(value as Record<string, unknown>);
      summary[key] = keys.length <= 8 ? safeCloneJson(value) : { keys: keys.slice(0, 12) };
    } else {
      summary[key] = value;
    }
  }
  return summary;
}

/** 比对节点执行前后的顶层状态键，找出发生变更的键名列表（供检查点差异审计与透视台高亮）。 */
function diffStateKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const key of keys) {
    try {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
        changed.push(key);
      }
    } catch {
      if (before[key] !== after[key]) changed.push(key);
    }
  }
  return changed;
}

/** 计算本机 StateGraph 检查点存储根目录（`<home>/agent-checkpoints`）。 */
export function agentCheckpointsDirectory(home: string): string {
  return path.join(home, "agent-checkpoints");
}

/** 在非 Windows 系统上尽力收紧目录/文件权限（`0o700` / `0o600`）。 */
function secureMode(target: string, mode: number) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 尽力而为收紧权限
  }
}

/**
 * 基于本机磁盘文件的持久化 Checkpointer，按 `threadId` 存储版本化 StateGraph 检查点链。
 *
 * 工程特性：
 * - 每次写入采用「临时文件 + `renameSync` 原子替换」并设置 `0o600` 权限，防止写盘中断撕裂文件；
 * - 单条线程仅保留最近 `60` 个检查点，防止极端多轮循环无限膨胀；
 * - 全局线程数超出 `maxThreads`（默认 200）时按文件 `mtimeMs` 自动淘汰最旧线程；
 * - 所有持久化异常均做故障隔离（不向核心 Agent 抛错），支撑崩溃恢复、HITL 跨进程续跑与时间旅行回放。
 */
export class FileCheckpointer<
  TState = Record<string, unknown>,
> implements GraphCheckpointer<TState> {
  private readonly dir: string;
  private readonly maxThreads: number;

  /**
   * @param home - 客户端状态根目录。
   * @param maxThreads - 磁盘最多保留的线程文件数量（最小夹逼为 10，默认 200）。
   */
  constructor(home: string, maxThreads = MAX_CHECKPOINT_THREADS) {
    this.dir = agentCheckpointsDirectory(home);
    this.maxThreads = Math.max(10, maxThreads);
  }

  private threadFile(threadId: string): string {
    return path.join(this.dir, `${safeThreadSegment(threadId)}.json`);
  }

  /** 原子覆写单条线程的检查点链（保留最近 60 步），并在写完后触发过期线程清理。 */
  private writeThreadFile(threadId: string, checkpoints: GraphCheckpoint<TState>[]): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    secureMode(this.dir, 0o700);
    const trimmed = checkpoints.slice(-60);
    const target = this.threadFile(threadId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ threadId, checkpoints: trimmed }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, target);
    secureMode(target, 0o600);
    this.pruneOldThreads();
  }

  /** 判断指定 `threadId` 是否已在磁盘上存在检查点文件（供 `LazyInterruptFileCheckpointer` 跨重启探测）。 */
  hasThread(threadId: string): boolean {
    return fs.existsSync(this.threadFile(threadId));
  }

  /** 追加落盘单条检查点（自动经 `safeCloneJson` 脱敏/限长，写盘失败静默隔离）。 */
  save(checkpoint: GraphCheckpoint<TState>): void {
    try {
      const existing = this.loadThread(checkpoint.threadId);
      const safeCheckpoint: GraphCheckpoint<TState> = {
        ...checkpoint,
        state: safeCloneJson(checkpoint.state),
      };
      this.writeThreadFile(checkpoint.threadId, [...existing, safeCheckpoint]);
    } catch {
      // 检查点落盘故障绝不可导致核心 Agent 崩溃
    }
  }

  /**
   * 批量按 `checkpointId` 去重追加多条检查点（专供 `LazyInterruptFileCheckpointer` 首次遇到中断时
   * 将内存中缓冲的前置检查点一次性原子刷盘）。
   */
  saveMany(threadId: string, checkpoints: GraphCheckpoint<TState>[]): void {
    if (!checkpoints.length) return;
    try {
      const existing = this.loadThread(threadId);
      const existingIds = new Set(existing.map((item) => item.checkpointId));
      const appended = checkpoints
        .filter((item) => !existingIds.has(item.checkpointId))
        .map((item) => ({ ...item, state: safeCloneJson(item.state) }));
      if (!appended.length) return;
      this.writeThreadFile(threadId, [...existing, ...appended]);
    } catch {
      // 检查点落盘故障绝不可导致核心 Agent 崩溃
    }
  }

  /**
   * 原地更新指定线程最新一条检查点的 `state` 并原子回写磁盘。
   * 典型用途：在 `interruptBefore(apply_approval)` 暂停后，上层向后端创建动作卡片拿到真实 `cardId`，
   * 通过本方法把 `cardId` 写回最新检查点的 `pendingApprovals[]`，从而让恢复接口能把卡片结果精准对回 `toolCallId`。
   */
  updateLatestState(
    threadId: string,
    updater: (state: TState) => TState,
  ): GraphCheckpoint<TState> | null {
    try {
      const existing = this.loadThread(threadId);
      if (!existing.length) return null;
      const last = existing[existing.length - 1]!;
      const updatedState = safeCloneJson(updater(safeCloneJson(last.state)));
      const updated: GraphCheckpoint<TState> = {
        ...last,
        state: updatedState,
      };
      const next = [...existing.slice(0, -1), updated];
      this.writeThreadFile(threadId, next);
      return updated;
    } catch {
      return null;
    }
  }

  /** 按文件最后修改时间倒序保留最新 `maxThreads` 个线程文件，静默清理更早文件。 */
  private pruneOldThreads(): void {
    try {
      const files = fs
        .readdirSync(this.dir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => {
          const full = path.join(this.dir, name);
          const stat = fs.statSync(full);
          return { full, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of files.slice(this.maxThreads)) {
        try {
          fs.unlinkSync(stale.full);
        } catch {
          // 忽略单文件删除失败
        }
      }
    } catch {
      // 忽略目录遍历异常
    }
  }

  /** 加载指定线程的完整检查点数组；文件不存在或损坏时安全返回空数组。 */
  loadThread(threadId: string): GraphCheckpoint<TState>[] {
    const target = this.threadFile(threadId);
    if (!fs.existsSync(target)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(target, "utf8")) as {
        checkpoints?: GraphCheckpoint<TState>[];
      };
      return Array.isArray(raw.checkpoints) ? raw.checkpoints : [];
    } catch {
      return [];
    }
  }

  /** 获取指定线程最新一条检查点。 */
  latest(threadId: string): GraphCheckpoint<TState> | null {
    const list = this.loadThread(threadId);
    return list.length > 0 ? list[list.length - 1]! : null;
  }

  /** 按 `checkpointId` 精确查询指定线程中的历史检查点。 */
  get(threadId: string, checkpointId: string): GraphCheckpoint<TState> | null {
    const list = this.loadThread(threadId);
    return list.find((item) => item.checkpointId === checkpointId) ?? null;
  }

  /** 扫描检查点目录并汇总全部有效线程的最新摘要（按 `updatedAt` 倒序）。 */
  listThreads(): GraphThreadSummary[] {
    if (!fs.existsSync(this.dir)) return [];
    const summaries: GraphThreadSummary[] = [];
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (!name.endsWith(".json")) continue;
        const full = path.join(this.dir, name);
        try {
          const raw = JSON.parse(fs.readFileSync(full, "utf8")) as {
            threadId?: string;
            checkpoints?: GraphCheckpoint<TState>[];
          };
          const list = Array.isArray(raw.checkpoints) ? raw.checkpoints : [];
          if (!list.length) continue;
          const last = list[list.length - 1]!;
          summaries.push({
            threadId: raw.threadId || last.threadId,
            graphId: last.graphId,
            status: last.status,
            latestCheckpointId: last.checkpointId,
            checkpointCount: list.length,
            lastNodeId: last.nodeId,
            nextNode: last.nextNode,
            updatedAt: last.createdAt,
            ...(last.error ? { error: last.error } : {}),
          });
        } catch {
          // 跳过损坏的单线程文件，保证其余线程可正常列出
        }
      }
    } catch {
      return [];
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

/**
 * 纯内存 Checkpointer 实现。
 * 适用于无须跨进程恢复的普通图执行、单元测试，以及作为 `LazyInterruptFileCheckpointer` 的内存缓冲层。
 */
export class MemoryCheckpointer<
  TState = Record<string, unknown>,
> implements GraphCheckpointer<TState> {
  private readonly store = new Map<string, GraphCheckpoint<TState>[]>();

  /** 克隆并追加单条检查点到进程内存。 */
  save(checkpoint: GraphCheckpoint<TState>): void {
    const list = this.store.get(checkpoint.threadId) ?? [];
    list.push({ ...checkpoint, state: safeCloneJson(checkpoint.state) });
    this.store.set(checkpoint.threadId, list);
  }

  /** 返回指定线程的检查点列表浅拷贝。 */
  loadThread(threadId: string): GraphCheckpoint<TState>[] {
    return [...(this.store.get(threadId) ?? [])];
  }

  /** 获取指定线程最新检查点。 */
  latest(threadId: string): GraphCheckpoint<TState> | null {
    const list = this.store.get(threadId);
    return list && list.length > 0 ? list[list.length - 1]! : null;
  }

  /** 按 `checkpointId` 查找历史检查点。 */
  get(threadId: string, checkpointId: string): GraphCheckpoint<TState> | null {
    return (
      (this.store.get(threadId) ?? []).find((item) => item.checkpointId === checkpointId) ?? null
    );
  }

  /** 列出内存中所有线程的概览摘要（按 `updatedAt` 倒序）。 */
  listThreads(): GraphThreadSummary[] {
    const out: GraphThreadSummary[] = [];
    for (const [threadId, list] of this.store.entries()) {
      if (!list.length) continue;
      const last = list[list.length - 1]!;
      out.push({
        threadId,
        graphId: last.graphId,
        status: last.status,
        latestCheckpointId: last.checkpointId,
        checkpointCount: list.length,
        lastNodeId: last.nodeId,
        nextNode: last.nextNode,
        updatedAt: last.createdAt,
        ...(last.error ? { error: last.error } : {}),
      });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** 原地克隆并更新最新检查点的 `state`。 */
  updateLatestState(
    threadId: string,
    updater: (state: TState) => TState,
  ): GraphCheckpoint<TState> | null {
    const list = this.store.get(threadId);
    if (!list || !list.length) return null;
    const last = list[list.length - 1]!;
    const updated: GraphCheckpoint<TState> = {
      ...last,
      state: safeCloneJson(updater(safeCloneJson(last.state))),
    };
    list[list.length - 1] = updated;
    return updated;
  }
}

/**
 * 惰性中断刷盘 Checkpointer（对应 `[P-22]`，专为主对话 `runChatAgentTurn` 设计）。
 *
 * 设计动机（兼顾零 I/O 性能与崩溃安全恢复）：
 * - 普通不涉及人工审批的对话回合全程只在 `MemoryCheckpointer` 中缓冲检查点，磁盘零写入、零垃圾文件；
 * - 一旦某步触发 HITL 工具审批中断（`checkpoint.status === "interrupted"`），立即通过 `disk.saveMany()`
 *   将该线程自起始以来内存中的整条检查点链一次性原子刷盘，并把 `threadId` 标为已持久化；
 * - 此后该线程在恢复续跑（哪怕经历了页面刷新或客户端进程重启，`disk.hasThread()` 仍可识别）期间的每一步读写
 *   都会直接穿透到磁盘 `FileCheckpointer`，确保连续多断点审批全程崩溃安全。
 */
export class LazyInterruptFileCheckpointer<
  TState = Record<string, unknown>,
> implements GraphCheckpointer<TState> {
  private readonly disk: FileCheckpointer<TState>;
  private readonly memory = new MemoryCheckpointer<TState>();
  private readonly persistedThreads = new Set<string>();

  /**
   * @param home - 客户端状态根目录。
   * @param maxThreads - 磁盘最多保留的持久化线程数，默认 200。
   */
  constructor(home: string, maxThreads = MAX_CHECKPOINT_THREADS) {
    this.disk = new FileCheckpointer<TState>(home, maxThreads);
  }

  /** 检查线程是否已经提升为磁盘持久化态（先查内存 Set 缓存，未命中时再探测磁盘以支持重启后无缝识别）。 */
  private isPersisted(threadId: string): boolean {
    if (this.persistedThreads.has(threadId)) return true;
    if (this.disk.hasThread(threadId)) {
      this.persistedThreads.add(threadId);
      return true;
    }
    return false;
  }

  /**
   * 保存检查点：
   * - 已持久化线程直接写盘；
   * - 未持久化线程先写内存；若本步状态为 `"interrupted"`，立即触发整链提升刷盘。
   */
  save(checkpoint: GraphCheckpoint<TState>): void {
    const threadId = checkpoint.threadId;
    if (this.isPersisted(threadId)) {
      this.disk.save(checkpoint);
      return;
    }
    this.memory.save(checkpoint);
    if (checkpoint.status === "interrupted") {
      this.persistedThreads.add(threadId);
      this.disk.saveMany(threadId, this.memory.loadThread(threadId));
    }
  }

  loadThread(threadId: string): GraphCheckpoint<TState>[] {
    if (this.isPersisted(threadId)) return this.disk.loadThread(threadId);
    return this.memory.loadThread(threadId);
  }

  latest(threadId: string): GraphCheckpoint<TState> | null {
    if (this.isPersisted(threadId)) return this.disk.latest(threadId);
    return this.memory.latest(threadId);
  }

  get(threadId: string, checkpointId: string): GraphCheckpoint<TState> | null {
    if (this.isPersisted(threadId)) return this.disk.get(threadId, checkpointId);
    return this.memory.get(threadId, checkpointId);
  }

  /** 仅列出已落盘的持久化线程（未触发中断的瞬态内存对话不污染磁盘线程清单）。 */
  listThreads(): GraphThreadSummary[] {
    return this.disk.listThreads();
  }

  updateLatestState(
    threadId: string,
    updater: (state: TState) => TState,
  ): GraphCheckpoint<TState> | null {
    if (this.isPersisted(threadId)) {
      return this.disk.updateLatestState(threadId, updater);
    }
    return this.memory.updateLatestState(threadId, updater);
  }
}

/**
 * `StateGraph.invoke()` 的执行与恢复选项。
 *
 * @template TState - 状态图业务状态类型。
 */
export type StateGraphInvokeOptions<TState> = {
  /** 可选，显式指定执行线程 ID（恢复或跨轮续跑时必须传同一个 `threadId`；未指定时自动生成）。 */
  threadId?: string;
  /** 可选，检查点存储实现（传入后才支持落盘、断点续跑与时间旅行）。 */
  checkpointer?: GraphCheckpointer<TState>;
  /** 可选，为 `true` 时自动从该 `threadId` 的最新检查点恢复执行。 */
  resume?: boolean;
  /** 可选，指定从该 `threadId` 历史中的某一个特定 `checkpointId` 恢复（优先级高于 `resume: true`）。 */
  resumeFromCheckpointId?: string;
  /** 可选，声明需要暂停等待人工介入（HITL）的目标节点 ID 列表（进入节点前自动中断）。 */
  interruptBefore?: string[];
  /** 可选，在恢复检查点后叠加合并进 `state` 的外部补丁（例如注入用户审批结果 `approvalResolutions`）。 */
  statePatch?: Partial<TState>;
  /** 可选，X-Ray 飞行记录仪实例，自动记录每个检查点迁移。 */
  recorder?: FlightRecorder;
  /** 可选，在 X-Ray 透视台执行树中的 Agent ID，默认 `graph:<graphId>`。 */
  agentId?: string;
  /** 可选，父 Agent ID。 */
  parentAgentId?: string;
  /** 可选，外部取消信号（每次进入新节点前校验，并透传给节点 `ctx.signal`）。 */
  signal?: AbortSignal;
};

/**
 * `StateGraph.invoke()` 完成（正常结束或命中 `interruptBefore` 暂停）时的返回值。
 */
export type StateGraphInvokeResult<TState> = {
  /** 图执行停止时刻的最终聚合状态。 */
  state: TState;
  /** 停止状态：正常到达 `GRAPH_END` 为 `"completed"`，命中断点暂停为 `"interrupted"`。 */
  status: GraphCheckpointStatus;
  /** 实际使用的执行线程 ID（上层需持久化以备后续 `resume` 唤醒）。 */
  threadId: string;
  /** 本次 `invoke()` 调用期间新产生的所有检查点快照列表。 */
  checkpoints: GraphCheckpoint<TState>[];
  /** 若本次调用是从历史检查点恢复而来，记录所恢复的父 `checkpointId`。 */
  resumedFromCheckpointId?: string;
  /** 若 `status === "interrupted"`，记录被暂停拦截的目标节点 ID。 */
  interruptedAtNode?: string;
};

/**
 * 受 LangGraph 启发的轻量级确定性有向状态图运行时（对应 `[P-21]`、`[P-22]`）：
 * - 在节点间流转强类型共享 `TState`；
 * - 支持静态普通边与基于状态的动态条件路由边；
 * - 内置 `interruptBefore` 人工介入（HITL）暂停与精确恢复语义；
 * - 配合 `GraphCheckpointer` 实现每步快照、崩溃续跑与时间旅行回放；
 * - 原生集成 X-Ray `graph_checkpoint` 遥测与静态拓扑导出。
 */
export class StateGraph<TState extends Record<string, unknown>> {
  /** 当前状态图的唯一业务标识（如 `"chat-agent-loop"`、`"code-search-graph"`）。 */
  readonly graphId: string;
  /** 单次 `invoke()` 允许执行的最大节点步数硬上限（防止路由条件写错导致无限死环）。 */
  private readonly maxSteps: number;
  /** 默认源码溯源坐标。 */
  private readonly source: AgentXRaySource;
  /** 节点 ID → 节点处理器与元信息映射表。 */
  private readonly nodes = new Map<string, NodeRegistration<TState>>();
  /** 源节点 ID → 出边注册表（每个节点支持一条静态边或一个条件路由器）。 */
  private readonly edges = new Map<string, EdgeRegistration<TState>>();

  /**
   * 创建一个新的状态图实例。
   *
   * @param graphId - 状态图唯一标识。
   * @param options - 可选最大执行步数上限（默认 `24`，下限夹逼为 `2`）及默认源码坐标。
   */
  constructor(graphId: string, options?: { maxSteps?: number; source?: AgentXRaySource }) {
    this.graphId = graphId;
    this.maxSteps = Math.max(2, options?.maxSteps ?? 24);
    this.source = options?.source ?? {
      file: "frontend/client/runtime/ai/state-graph.ts",
      fn: "StateGraph.invoke",
    };
  }

  /**
   * 注册一个业务处理节点（支持链式调用）。
   * 禁止使用保留哨兵 ID（`GRAPH_START` / `GRAPH_END`）作为普通节点名。
   */
  addNode(id: string, handler: GraphNodeHandler<TState>, meta: GraphNodeMeta = {}): this {
    if (!id || id === GRAPH_START || id === GRAPH_END) {
      throw new Error(`非法图节点 ID：${id}`);
    }
    this.nodes.set(id, { id, handler, meta });
    return this;
  }

  /** 注册一条从 `from`（可为 `GRAPH_START`）到 `to`（可为 `GRAPH_END`）的无条件有向边。 */
  addEdge(from: string, to: string, label?: string): this {
    this.edges.set(from, { kind: "normal", from, to, ...(label ? { label } : {}) });
    return this;
  }

  /**
   * 为 `from` 节点注册动态条件路由边。
   *
   * @param from - 源节点 ID。
   * @param router - 根据最新 `state` 返回分支键（或直接返回目标节点 ID）的纯路由函数。
   * @param targets - 可选的「分支键 → 目标节点 ID」静态映射表；提供后既用于运行时查表跳转，也用于 `describeTopology()` 静态导出所有可能分支给透视台流程图。
   */
  addConditionalEdges(
    from: string,
    router: ConditionalRouter<TState>,
    targets?: Record<string, string>,
  ): this {
    this.edges.set(from, { kind: "conditional", from, router, targets });
    return this;
  }

  /** 导出当前图的静态节点与边拓扑（写入首条 `graph_checkpoint` 事件，供 X-Ray 绘制完整状态机图）。 */
  describeTopology(): GraphTopology {
    const nodeList = [...this.nodes.values()].map((n) => ({
      id: n.id,
      label: n.meta.label || n.id,
      role: n.meta.role || "workflow",
      ...(n.meta.description ? { description: n.meta.description } : {}),
    }));
    const edgeList: GraphTopology["edges"] = [];
    for (const edge of this.edges.values()) {
      if (edge.kind === "normal") {
        edgeList.push({
          from: edge.from,
          to: edge.to,
          kind: "normal",
          ...(edge.label ? { label: edge.label } : {}),
        });
      } else if (edge.targets) {
        for (const [label, target] of Object.entries(edge.targets)) {
          edgeList.push({
            from: edge.from,
            to: target,
            kind: "conditional",
            label,
          });
        }
      }
    }
    return { graphId: this.graphId, nodes: nodeList, edges: edgeList };
  }

  /** 根据节点出边注册定义与当前 `state` 计算下一跳目标节点及边元数据；未声明出边时默认结束于 `GRAPH_END`。 */
  private resolveNextEdge(
    from: string,
    state: TState,
  ): { nextNode: string; edgeKind: GraphEdgeKind; edgeLabel?: string } {
    const edge = this.edges.get(from);
    if (!edge) {
      return { nextNode: GRAPH_END, edgeKind: "end" };
    }
    if (edge.kind === "normal") {
      return {
        nextNode: edge.to,
        edgeKind: edge.to === GRAPH_END ? "end" : "normal",
        ...(edge.label ? { edgeLabel: edge.label } : {}),
      };
    }
    const rawDecision = edge.router(state);
    const branchKey = typeof rawDecision === "string" ? rawDecision : rawDecision.next;
    const explicitLabel = typeof rawDecision === "string" ? undefined : rawDecision.label;
    // 若配置了 targets 映射表且分支键命中，则翻译为实际目标节点 ID；否则把分支键直接视作节点 ID
    const mapped = edge.targets && branchKey in edge.targets ? edge.targets[branchKey]! : branchKey;
    return {
      nextNode: mapped,
      edgeKind: "conditional",
      edgeLabel: explicitLabel || branchKey,
    };
  }

  /**
   * 从入口节点（或指定历史检查点）驱动状态图步进执行，直到抵达 `GRAPH_END` 或命中 `interruptBefore` 暂停。
   *
   * 关键执行语义：
   * 1. **检查点恢复与状态叠加顺序**：`{ ...initialState, ...existingCheckpoint.state, ...(statePatch ?? {}) }`，
   *    保证既补齐调用方新增的默认字段，又以检查点快照为主、且允许本次恢复注入的外部补丁（如审批结果）覆盖旧值；
   * 2. **防再次中断死锁（`skipInterruptForNode`）**：从 `status === "interrupted"` 恢复时，首步跳过对被中断节点自身的再次拦截，
   *    并在该节点开始执行前立即清空 `skipInterruptForNode = null`；这样若后续回路**再次**路由回该节点（例如多步 SQL 连续审批），
   *    第二次访问仍会准确暂停等待下一轮人工确认；
   * 3. **失败现场留痕**：任何节点抛错时先落盘 `status: "failed"`、`nextNode: currentNode` 的检查点再重新抛出异常，支持精准从故障节点重跑；
   * 4. **拓扑防膨胀**：仅在本次 `invoke()` 发出的首条 `graph_checkpoint` 事件里附带完整 `topology`，后续节点迁移不再重复传输。
   *
   * @param initialState - 初始状态（恢复模式下作为缺失字段的兜底基线）。
   * @param options - 线程、Checkpointer、恢复参数、中断列表、补丁与遥测配置。
   * @returns 最终状态、停止状态及本次新产生的检查点数组。
   */
  async invoke(
    initialState: TState,
    options: StateGraphInvokeOptions<TState> = {},
  ): Promise<StateGraphInvokeResult<TState>> {
    const threadId = options.threadId || `${this.graphId}-${randomUUID().slice(0, 8)}`;
    const checkpointer = options.checkpointer;
    const recorder = options.recorder;
    const agentId = options.agentId || `graph:${this.graphId}`;
    const parentAgentId = options.parentAgentId;
    const interruptSet = new Set(options.interruptBefore ?? []);
    const topology = this.describeTopology();

    let state: TState = { ...initialState };
    let currentNode: string;
    let step = 0;
    let parentCheckpointId: string | undefined;
    let resumedFromCheckpointId: string | undefined;
    // 一次性放行令牌：用于让刚刚从 `interrupted` 唤醒的节点越过 `interruptBefore` 守卫真正执行一次
    let skipInterruptForNode: string | null = null;
    const emittedCheckpoints: GraphCheckpoint<TState>[] = [];

    // 探测是否需要从历史检查点恢复（显式 `resumeFromCheckpointId` 优先于最新检查点 `resume: true`）
    const existingCheckpoint =
      checkpointer && (options.resume || options.resumeFromCheckpointId)
        ? options.resumeFromCheckpointId
          ? checkpointer.get(threadId, options.resumeFromCheckpointId)
          : checkpointer.latest(threadId)
        : null;

    if (existingCheckpoint) {
      state = {
        ...initialState,
        ...existingCheckpoint.state,
        ...(options.statePatch ?? {}),
      };
      currentNode = existingCheckpoint.nextNode;
      step = existingCheckpoint.step;
      parentCheckpointId = existingCheckpoint.checkpointId;
      resumedFromCheckpointId = existingCheckpoint.checkpointId;
      if (existingCheckpoint.status === "interrupted") {
        skipInterruptForNode = existingCheckpoint.nextNode;
      }
    } else {
      const startEdge = this.resolveNextEdge(GRAPH_START, state);
      currentNode = startEdge.nextNode;
    }

    /** 统一落盘检查点并向 X-Ray 飞行记录仪写入遥测事件（首条附带静态拓扑 `topology`）。 */
    const recordCheckpoint = (
      cp: GraphCheckpoint<TState>,
      includeTopology: boolean,
      nodeSource?: AgentXRaySource,
    ) => {
      checkpointer?.save(cp);
      emittedCheckpoints.push(cp);
      recorder?.emit({
        agentId,
        ...(parentAgentId ? { parentAgentId } : {}),
        ...(cp.durationMs === undefined ? {} : { durationMs: cp.durationMs }),
        source: nodeSource ?? this.source,
        kind: "graph_checkpoint",
        title:
          cp.status === "interrupted"
            ? `StateGraph 中断暂停 · ${cp.nodeLabel || cp.nextNode}（待人工恢复）`
            : cp.status === "failed"
              ? `StateGraph 节点失败落盘 · ${cp.nodeLabel || cp.nodeId}`
              : `StateGraph Checkpoint #${cp.step} · ${cp.nodeLabel || cp.nodeId} → ${cp.nextNode}`,
        data: {
          graphId: cp.graphId,
          threadId: cp.threadId,
          checkpointId: cp.checkpointId,
          ...(cp.parentCheckpointId ? { parentCheckpointId: cp.parentCheckpointId } : {}),
          step: cp.step,
          nodeId: cp.nodeId,
          ...(cp.nodeLabel ? { nodeLabel: cp.nodeLabel } : {}),
          ...(cp.nodeRole ? { nodeRole: cp.nodeRole } : {}),
          nextNode: cp.nextNode,
          edgeKind: cp.edgeKind,
          ...(cp.edgeLabel ? { edgeLabel: cp.edgeLabel } : {}),
          status: cp.status,
          resumed: Boolean(cp.resumed),
          ...(resumedFromCheckpointId ? { resumedFromCheckpointId } : {}),
          stateKeysChanged: cp.stateKeysChanged,
          stateSummary: summarizeStateForTelemetry(cp.state as Record<string, unknown>),
          ...(cp.error ? { error: cp.error } : {}),
          ...(includeTopology ? { topology } : {}),
        },
      });
    };

    let executedSteps = 0;
    let firstEmit = true;

    while (currentNode !== GRAPH_END) {
      if (options.signal?.aborted) {
        throw new Error("工作流已取消");
      }
      if (executedSteps >= this.maxSteps) {
        throw new Error(`StateGraph ${this.graphId} 超过最大节点步数上限（${this.maxSteps}）`);
      }

      const node = this.nodes.get(currentNode);
      if (!node) {
        throw new Error(`StateGraph ${this.graphId} 未找到节点：${currentNode}`);
      }

      // HITL `interruptBefore` 守卫：未携带一次性跳过令牌时冻结当前状态并落盘中断点
      if (interruptSet.has(currentNode) && skipInterruptForNode !== currentNode) {
        step += 1;
        const cp: GraphCheckpoint<TState> = {
          checkpointId: `cp-${step}-${randomUUID().slice(0, 6)}`,
          ...(parentCheckpointId ? { parentCheckpointId } : {}),
          threadId,
          graphId: this.graphId,
          step,
          nodeId: currentNode,
          nodeLabel: node.meta.label || currentNode,
          nodeRole: node.meta.role || "workflow",
          // 中断检查点的 nextNode 仍指向当前节点自身，保证下次 resume 时直接从该节点继续
          nextNode: currentNode,
          edgeKind: "interrupt",
          edgeLabel: `interruptBefore(${currentNode})`,
          status: "interrupted",
          state: { ...state },
          stateKeysChanged: [],
          resumed: Boolean(resumedFromCheckpointId && firstEmit),
          createdAt: new Date().toISOString(),
        };
        recordCheckpoint(cp, firstEmit, node.meta.source);
        return {
          state,
          status: "interrupted",
          threadId,
          checkpoints: emittedCheckpoints,
          ...(resumedFromCheckpointId ? { resumedFromCheckpointId } : {}),
          interruptedAtNode: currentNode,
        };
      }
      // 立即消耗一次性跳过令牌，确保后续循环再次回到该节点时仍能正常触发新一轮 HITL 暂停
      skipInterruptForNode = null;

      executedSteps += 1;
      step += 1;
      const before = { ...state };
      const started = Date.now();
      try {
        const patch = await node.handler(state, {
          threadId,
          graphId: this.graphId,
          step,
          signal: options.signal,
        });
        if (patch && typeof patch === "object") {
          state = { ...state, ...patch };
        }
      } catch (failure) {
        // 节点抛错时保留失败时刻的现场检查点再向外抛出，既方便透视台排障，也允许后续从该节点断点重跑
        const errorMsg = failure instanceof Error ? failure.message : "图节点执行失败";
        const failedCp: GraphCheckpoint<TState> = {
          checkpointId: `cp-${step}-${randomUUID().slice(0, 6)}`,
          ...(parentCheckpointId ? { parentCheckpointId } : {}),
          threadId,
          graphId: this.graphId,
          step,
          nodeId: currentNode,
          nodeLabel: node.meta.label || currentNode,
          nodeRole: node.meta.role || "workflow",
          nextNode: currentNode,
          edgeKind: "normal",
          status: "failed",
          state: { ...state },
          stateKeysChanged: diffStateKeys(before, state),
          resumed: Boolean(resumedFromCheckpointId && firstEmit),
          error: errorMsg,
          createdAt: new Date().toISOString(),
          durationMs: Math.max(1, Date.now() - started),
        };
        recordCheckpoint(failedCp, firstEmit, node.meta.source);
        throw failure;
      }

      // 节点成功返回后计算下一跳边并写入正常流转（或终态 completed）检查点
      const durationMs = Math.max(1, Date.now() - started);
      const transition = this.resolveNextEdge(currentNode, state);
      const isTerminal = transition.nextNode === GRAPH_END;
      const cp: GraphCheckpoint<TState> = {
        checkpointId: `cp-${step}-${randomUUID().slice(0, 6)}`,
        ...(parentCheckpointId ? { parentCheckpointId } : {}),
        threadId,
        graphId: this.graphId,
        step,
        nodeId: currentNode,
        nodeLabel: node.meta.label || currentNode,
        nodeRole: node.meta.role || "workflow",
        nextNode: transition.nextNode,
        edgeKind: transition.edgeKind,
        ...(transition.edgeLabel ? { edgeLabel: transition.edgeLabel } : {}),
        status: isTerminal ? "completed" : "running",
        state: { ...state },
        stateKeysChanged: diffStateKeys(before, state),
        resumed: Boolean(resumedFromCheckpointId && firstEmit),
        createdAt: new Date().toISOString(),
        durationMs,
      };
      recordCheckpoint(cp, firstEmit, node.meta.source);
      parentCheckpointId = cp.checkpointId;
      firstEmit = false;
      currentNode = transition.nextNode;
    }

    return {
      state,
      status: "completed",
      threadId,
      checkpoints: emittedCheckpoints,
      ...(resumedFromCheckpointId ? { resumedFromCheckpointId } : {}),
    };
  }
}
