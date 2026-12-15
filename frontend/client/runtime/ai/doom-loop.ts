/**
 * @module runtime/ai/doom-loop
 * @description ReAct 跨轮语义死循环检测器（Semantic Doom Loop Detector）。
 *
 * 对应《Agent 工程风险与踩坑台账》中的 `[P-21]`（跨轮重复参数/空查打转死循环）与 `[P-22]`（HITL 断点快照恢复）。
 *
 * 与单轮去重（`[P-06]`）的职责互补：
 * - 单轮去重只拦截 LLM 在**同一轮**里并发吐出完全相同的 `(name, args)`；
 * - 本模块维护跨轮滚动历史窗口（最多最近 48 条），专门捕获模型在**不同轮次之间**陷入的 3 类语义死循环：
 *   1. `exact_repeat_across_rounds`：跨轮次以完全相同参数（忽略 JSON 键顺序）重复调用同一工具，且结果哈希未变或非正常返回；
 *   2. `repeated_error_loop`：同一工具在近期连续多次返回错误（即使模型不断微调参数仍反复撞墙）；
 *   3. `empty_search_thrashing`：针对查询/搜索/读取类工具，跨多轮不断微调关键词却始终 0 命中。
 *
 * 两段式分级处置（先纠偏、再熔断）：
 * - 首次命中阈值时返回 `severity: "warning"`：由主对话或子循环向 `messages` 注入系统纠偏提示，给模型一次换策略或直接收口的机会；
 * - 再次触发（或重复次数达到硬上限）时升级为 `severity: "break"`：调用方立即摘除全部 `tools`，强制模型基于已有证据收口作答。
 *
 * 状态可序列化性（对应 `[P-22]`）：
 * - 通过 `exportSnapshot()` / `importSnapshot()` 支持将检测器内部状态持久化进 `StateGraph` 检查点，
 *   确保 HITL 审批中断并在进程重启后恢复时，跨轮死循环计数不会归零。
 */
import { createHash } from "node:crypto";

/**
 * 跨轮语义死循环的 3 种判定模式：
 * - `"exact_repeat_across_rounds"`：跨不同轮次重复调用完全相同的 `(toolName, canonicalArgs)` 且结果无进展；
 * - `"empty_search_thrashing"`：检索类工具跨多轮持续返回空结果（原地微调关键词打转）；
 * - `"repeated_error_loop"`：同一工具近期反复报错失败。
 */
export type DoomLoopPattern =
  "exact_repeat_across_rounds" | "empty_search_thrashing" | "repeated_error_loop";

/**
 * 命中死循环检测规则后返回的结构化告警/熔断决策对象。
 */
export type DoomLoopDetection = {
  /** 固定为 `true`，便于类型窄化。 */
  detected: true;
  /**
   * 处置严重级别：
   * - `"warning"`：首次预警，调用方将 `message` 注入下一轮上下文引导模型切换策略；
   * - `"break"`：硬熔断，调用方下一轮摘除 `tools` 强制模型基于现有信息总结收口。
   */
  severity: "warning" | "break";
  /** 命中的死循环模式类型。 */
  pattern: DoomLoopPattern;
  /** 触发该模式的工具名。 */
  toolName: string;
  /** 累计触发次数（按模式分别为：跨轮重复轮数 / 近期报错次数 / 连续空查轮数）。 */
  repeatCount: number;
  /** 最近参与判定的至多 4 条调用摘要（写入 X-Ray `guardrail_event` 便于复盘）。 */
  recentCalls: Array<{
    /** 该次调用发生的 ReAct 轮次号。 */
    round: number;
    /** 工具名。 */
    toolName: string;
    /** 截断后的规范化参数摘要。 */
    argsSummary: string;
    /** 该次调用结果分类。 */
    outcome: "ok" | "empty" | "error";
  }>;
  /** 面向模型与透视台的中文纠偏/熔断说明文案。 */
  message: string;
};

/**
 * 内部滚动窗口中保存的单条工具调用指纹记录。
 */
type RecordedCall = {
  /** 调用所在的 ReAct 轮次编号。 */
  round: number;
  /** 工具名称。 */
  toolName: string;
  /** 经键排序规范化后的完整参数 JSON 键，用于跨轮精确比对。 */
  argsKey: string;
  /** 截断至 140 字符的可读参数摘要，用于告警上下文与透视台展示。 */
  argsSummary: string;
  /** 调用结果语义三分类：`"ok"`（有实质内容）、`"empty"`（合法空集）、`"error"`（报错或异常）。 */
  outcome: "ok" | "empty" | "error";
  /** 序列化输出内容的 12 位 SHA-256 短哈希，用于判断同参重调是否产生了新变化。 */
  outputHash: string;
};

/**
 * 递归规范化任意 JSON 值：对所有普通对象按字典序重排键名，数组保持原顺序。
 *
 * 为什么要做键排序规范化：
 * - LLM 在不同轮次可能对相同语义的参数输出不同的键顺序（如 `{"a":1,"b":2}` 与 `{"b":2,"a":1}`）；
 * - 若直接用原始字符串比对，会漏检大量语义完全一致的跨轮重复调用。
 */
function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * 将工具参数对象转为键顺序无关的规范化 JSON 字符串指纹。
 * 遇到不可序列化结构（如循环引用）时安全降级为 `"{}"`，绝不因检测器本身抛错影响主流程。
 *
 * @param args - 解析后的工具入参对象。
 * @returns 规范化 JSON 字符串键。
 */
export function normalizeToolArgsKey(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(canonicalizeValue(args));
  } catch {
    return "{}";
  }
}

/**
 * 启发式判断一次工具返回数据是否属于「语义为空（0 命中）」。
 *
 * 关键边界：
 * - 若对象包含 `"error"` 字段，**必须返回 `false`**：报错属于 `outcome: "error"` 而非空查询，
 *   避免把参数错误或鉴权失败误归类进 Pattern 3（空查打转）而逃过 Pattern 2（连续报错）。
 * - 适配本仓库全部内置工具与常见 MCP 返回结构：顶层空串、空数组，或常见列表字段
 *   （`items`/`matches`/`files`/`contracts`/`results`/`sessions`）为空数组，或 `total === 0` / `count === 0`。
 *
 * @param data - 工具执行的返回值。
 * @returns 是否判定为空结果。
 */
export function isToolOutputEmpty(data: unknown): boolean {
  if (data === null || data === undefined) return true;
  if (typeof data === "string") return data.trim().length === 0;
  if (Array.isArray(data)) return data.length === 0;
  if (typeof data === "object") {
    const obj = data as Record<string, unknown>;
    // 显式排除报错对象：含 error 键的结果应交由 error 路径统计
    if ("error" in obj) return false;
    if (Array.isArray(obj.items) && obj.items.length === 0) return true;
    if (Array.isArray(obj.matches) && obj.matches.length === 0) return true;
    if (Array.isArray(obj.files) && obj.files.length === 0) return true;
    if (Array.isArray(obj.contracts) && obj.contracts.length === 0) return true;
    if (Array.isArray(obj.results) && obj.results.length === 0) return true;
    if (Array.isArray(obj.sessions) && obj.sessions.length === 0) return true;
    if (obj.total === 0 || obj.count === 0) return true;
  }
  return false;
}

/**
 * 匹配「查询/检索/读取类工具」的名称前缀正则（含外部 `mcp__` 前缀工具）。
 * 仅此类工具启用 Pattern 3（空查打转检测），避免误伤正常返回空对象的状态确认类或写提案类工具。
 */
const SEARCH_LIKE_TOOL_PATTERN = /^(?:search_|find_|list_|get_|read_|query_|mcp__)/i;

/** 计算文本的 12 位 SHA-256 十六进制短哈希，用于快速比较工具输出内容是否发生实质变化。 */
function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/**
 * `DoomLoopDetector` 的可持久化纯 JSON 快照结构。
 * 用于写入 `ChatAgentGraphState.doomSnapshot`，支持 HITL 审批中断后跨请求/跨进程无损恢复检测状态。
 */
export type DoomLoopSnapshot = {
  /** 滚动窗口内已记录的工具调用指纹列表（最多 48 条）。 */
  history: RecordedCall[];
  /** 各去重警告键（`exact:*` / `err:*` / `empty:*`）已发出的警告次数映射，用于判定是否升级为 `break`。 */
  warningsIssued: Record<string, number>;
};

/**
 * 跨 ReAct 轮次的语义死循环检测器。
 *
 * 检测以下 3 类死循环并执行「先 `warning` 纠偏、后 `break` 熔断」两段策略：
 * 1. **跨轮完全重复**（`exact_repeat_across_rounds`）：相同 `(toolName, canonicalArgs)` 跨 `>= 2` 个不同轮次调用，
 *    且输出哈希未变或处于 `empty`/`error` 态；第 2 轮发 `warning`，达 3 轮或已警告过则升级为 `break`；
 * 2. **连续报错循环**（`repeated_error_loop`）：最近 8 次调用中同一工具报错 `>= 3` 次；
 *    首次发 `warning`，达 4 次或已警告过则升级为 `break`；
 * 3. **空查原地打转**（`empty_search_thrashing`）：查询类工具在最近 10 次调用中跨 `>= 3` 个不同轮次持续 0 命中；
 *    首次发 `warning`，达 4 轮或已警告过则升级为 `break`。
 */
export class DoomLoopDetector {
  /** 最近工具调用的定长滚动窗口（上限 48 条，防止超长任务内存线性增长）。 */
  private readonly history: RecordedCall[] = [];
  /** 记录每个模式键已经发过多少次警告，确保同问题被警告后若模型仍不听劝，下一次直接升级为硬熔断。 */
  private readonly warningsIssued = new Map<string, number>();

  /**
   * 导出当前检测器内部状态的深拷贝快照，供 StateGraph Checkpointer 落盘持久化。
   */
  exportSnapshot(): DoomLoopSnapshot {
    return {
      history: this.history.map((item) => ({ ...item })),
      warningsIssued: Object.fromEntries(this.warningsIssued.entries()),
    };
  }

  /**
   * 从持久化快照恢复检测器状态（会先清空当前内存数据，并对损坏/超长字段做防御性裁剪）。
   *
   * @param snapshot - 从检查点加载的 `DoomLoopSnapshot`；为 `null`/`undefined` 时重置为空检测器。
   */
  importSnapshot(snapshot?: DoomLoopSnapshot | null): void {
    this.history.length = 0;
    this.warningsIssued.clear();
    if (!snapshot) return;
    if (Array.isArray(snapshot.history)) {
      // 最多恢复末尾 48 条，保持与在线运行期完全一致的窗口边界
      for (const item of snapshot.history.slice(-48)) {
        if (item && typeof item.toolName === "string") {
          this.history.push({ ...item });
        }
      }
    }
    if (snapshot.warningsIssued && typeof snapshot.warningsIssued === "object") {
      for (const [k, v] of Object.entries(snapshot.warningsIssued)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) {
          this.warningsIssued.set(k, v);
        }
      }
    }
  }

  /**
   * 记录一条刚刚完成的工具调用，并立即按优先级依次检测 3 种跨轮死循环模式。
   *
   * 检测优先级：Pattern 1（精确跨轮重复） > Pattern 2（连续报错） > Pattern 3（空查打转）。
   * 命中任一模式即刻返回 `DoomLoopDetection`，未命中返回 `null`。
   *
   * @param input - 本次工具调用的轮次、名称、参数对象、输出结果及可选错误信息。
   * @returns 命中死循环时返回检测结果对象，否则返回 `null`。
   */
  record(input: {
    /** 当前 ReAct 轮次编号（必须按轮次严格递增，否则跨轮去重统计会失真）。 */
    round: number;
    /** 工具名称。 */
    toolName: string;
    /** 解析后的工具参数对象。 */
    args: Record<string, unknown>;
    /** 工具返回值（可能为正常数据、空集或 `{ error }` 对象）。 */
    output: unknown;
    /** 可选，执行抛错或前置校验拦截产生的错误文案。 */
    error?: string;
  }): DoomLoopDetection | null {
    const argsKey = normalizeToolArgsKey(input.args);
    const argsSummary = argsKey.length > 140 ? argsKey.slice(0, 139) + "…" : argsKey;
    // 判定语义结果：显式 error 字符串或返回对象含 error 字段统一归为 "error"，其次判空，最后为 "ok"
    const isError =
      Boolean(input.error) ||
      Boolean(input.output && typeof input.output === "object" && "error" in input.output);
    const outcome: RecordedCall["outcome"] = isError
      ? "error"
      : isToolOutputEmpty(input.output)
        ? "empty"
        : "ok";
    const serialized = (() => {
      try {
        return JSON.stringify(input.output) ?? "null";
      } catch {
        return String(input.output);
      }
    })();
    const outputHash = shortHash(serialized);

    const current: RecordedCall = {
      round: input.round,
      toolName: input.toolName,
      argsKey,
      argsSummary,
      outcome,
      outputHash,
    };
    this.history.push(current);
    // 维持 48 条滚动窗口上限，淘汰最久远记录
    if (this.history.length > 48) {
      this.history.shift();
    }

    // 模式 1：跨不同轮次的精确同参重复调用（输出哈希不变，或均为失败/空结果）
    // 注意：若同一轮次因并发出现多条相同调用，Set(round) 只计 1 轮，避免把单轮去重场景误报为跨轮死循环；
    // 若两次同参调用返回了不同的有效输出（如写操作后重新查询状态变了），outputHash 不同且 outcome === "ok" 不会被误拦截。
    const exactSame = this.history.filter(
      (item) =>
        item.toolName === current.toolName &&
        item.argsKey === current.argsKey &&
        (item.outputHash === current.outputHash || item.outcome !== "ok"),
    );
    const exactDistinctRounds = new Set(exactSame.map((item) => item.round)).size;
    if (exactDistinctRounds >= 2) {
      const warnKey = `exact:${current.toolName}:${current.argsKey}`;
      const priorWarns = this.warningsIssued.get(warnKey) ?? 0;
      this.warningsIssued.set(warnKey, priorWarns + 1);
      // 首次跨 2 轮先发 warning 纠偏；达 3 轮或此前已警告过仍再犯，直接升级为 break 硬熔断
      const severity = exactDistinctRounds >= 3 || priorWarns >= 1 ? "break" : "warning";
      return {
        detected: true,
        severity,
        pattern: "exact_repeat_across_rounds",
        toolName: current.toolName,
        repeatCount: exactDistinctRounds,
        recentCalls: exactSame.slice(-4).map((item) => ({
          round: item.round,
          toolName: item.toolName,
          argsSummary: item.argsSummary,
          outcome: item.outcome,
        })),
        message:
          severity === "break"
            ? `检测到跨轮重复死循环：工具 ${current.toolName} 以完全相同参数跨 ${exactDistinctRounds} 轮重复调用，已熔断并强制基于现有信息收口。`
            : `检测到跨轮重复调用：工具 ${current.toolName} 已以相同参数调用 ${exactDistinctRounds} 次且结果未变，请不要重复调用，改换策略或直接总结。`,
      };
    }

    // 模式 2：同一工具在近期（最近 8 次调用窗口内）反复报错
    // 即便模型每次都微调了参数（躲开了模式 1），连续 3 次报错也说明工具前置条件缺失或方向错误
    if (outcome === "error") {
      const recentErrors = this.history
        .slice(-8)
        .filter((item) => item.toolName === current.toolName && item.outcome === "error");
      if (recentErrors.length >= 3) {
        const warnKey = `err:${current.toolName}`;
        const priorWarns = this.warningsIssued.get(warnKey) ?? 0;
        this.warningsIssued.set(warnKey, priorWarns + 1);
        const severity = recentErrors.length >= 4 || priorWarns >= 1 ? "break" : "warning";
        return {
          detected: true,
          severity,
          pattern: "repeated_error_loop",
          toolName: current.toolName,
          repeatCount: recentErrors.length,
          recentCalls: recentErrors.slice(-4).map((item) => ({
            round: item.round,
            toolName: item.toolName,
            argsSummary: item.argsSummary,
            outcome: item.outcome,
          })),
          message:
            severity === "break"
              ? `检测到连续工具报错死循环：${current.toolName} 已连续失败 ${recentErrors.length} 次，停止继续重试并基于已有信息作答。`
              : `工具 ${current.toolName} 近期已失败 ${recentErrors.length} 次，请停止反复试错，改用其他工具或如实向用户说明限制。`,
        };
      }
    }

    // 模式 3：查询/检索类工具跨多轮空查打转（最近 10 次调用内跨 >= 3 个不同轮次均 0 命中）
    // 典型场景：模型不断变换同义关键词调用 search_code / search_requirements，始终无结果却停不下来
    if (outcome === "empty" && SEARCH_LIKE_TOOL_PATTERN.test(current.toolName)) {
      const recentEmpty = this.history
        .slice(-10)
        .filter((item) => item.toolName === current.toolName && item.outcome === "empty");
      const emptyRounds = new Set(recentEmpty.map((item) => item.round)).size;
      if (emptyRounds >= 3) {
        const warnKey = `empty:${current.toolName}`;
        const priorWarns = this.warningsIssued.get(warnKey) ?? 0;
        this.warningsIssued.set(warnKey, priorWarns + 1);
        const severity = emptyRounds >= 4 || priorWarns >= 1 ? "break" : "warning";
        return {
          detected: true,
          severity,
          pattern: "empty_search_thrashing",
          toolName: current.toolName,
          repeatCount: emptyRounds,
          recentCalls: recentEmpty.slice(-4).map((item) => ({
            round: item.round,
            toolName: item.toolName,
            argsSummary: item.argsSummary,
            outcome: item.outcome,
          })),
          message:
            severity === "break"
              ? `检测到跨轮空查打转（${current.toolName} 连续 ${emptyRounds} 轮均返回空结果），已熔断工具调用并强制总结现有证据。`
              : `工具 ${current.toolName} 已连续 ${emptyRounds} 轮返回空结果，请停止微调关键词原地打转，切换检索手段或基于已有发现作答。`,
        };
      }
    }

    return null;
  }
}
