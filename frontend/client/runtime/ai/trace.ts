/**
 * @module runtime/ai/trace
 * @description 轻量级审查轨迹（Legacy Trace）JSONL 落盘与本机敏感路径脱敏模块。
 *
 * 与 `flight-recorder.ts` 的职责区分：
 * - `trace.ts` 是面向单次版本审查 / 独立 Skill 的精简轨迹记录器（每步正文截断至 `20_000` 字符，且强制脱敏本机路径，对应 `[P-12]`），
 *   方便随审查快照一起展示或供用户排查审查过程；
 * - `flight-recorder.ts` 是面向 Agent X-Ray 透视台的 0 截断全量飞行记录仪（`[P-17]`），仅留本机 `~/.cwm-client/agent-runs/`。
 *
 * 安全边界（对应 `[P-12]`）：
 * - 轨迹目录强制使用 `0o700`、轨迹文件强制使用 `0o600` 权限，仅当前用户可读写；
 * - 每写入一行前均调用 `redactLocalPaths()` 将调用方传入的 `secretPaths`（如本机根目录、克隆目录、Home 目录）替换为 `[本机目录]`，
 *   防止本机用户名与绝对目录结构随轨迹泄露。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 单条轨迹正文字符上限（约 20KB），防止单次大 Diff 或长工具返回把单次审查轨迹文件撑爆。 */
const MAX_BODY = 20_000;

/**
 * 写入轨迹前的事件草稿联合类型（不含自动分配的 `seq` 与时间戳 `at`）。
 *
 * 覆盖子循环从发起 Prompt、思考、工具调用、模型响应到异常报错的 5 类基础生命周期事件。
 */
export type TraceDraft =
  | {
      /** 发送给 LLM 的初始或单轮提示词快照。 */
      type: "prompt";
      /** 本次调用使用的模型标识。 */
      model: string;
      /** 系统提示词正文（落盘时会被 `clip()` 截断至 `MAX_BODY`）。 */
      system: string;
      /** 用户提示词正文（落盘时会被 `clip()` 截断至 `MAX_BODY`）。 */
      user: string;
      /** 可选，网关返回或本地估算的输入 Token 数。 */
      tokensIn?: number;
      /** 可选，`systemHash(system)` 生成的 SHA-256 指纹，便于校验不同轮次/运行是否共用同一套提示词模板。 */
      systemHash?: string;
    }
  | {
      /** 推理模型的思考过程片段（如 `reasoning_content`）。 */
      type: "thinking";
      /** 思考文本正文（落盘时截断至 `MAX_BODY`）。 */
      content: string;
    }
  | {
      /** 一次工具调用及其返回结果记录。 */
      type: "tool";
      /** 工具名称（例如 `list_range_commits`、`search_code`）。 */
      name: string;
      /** 模型传入并解析后的参数对象。 */
      args: Record<string, unknown>;
      /** 工具原始返回值（落盘时经 `clipJson()` 保护体积）。 */
      result: unknown;
      /** 供人类快速扫读的单行结果摘要（通常由 `summarizeToolResult()` 生成）。 */
      resultSummary: string;
      /** 工具执行耗时（毫秒）。 */
      durationMs: number;
    }
  | {
      /** LLM 返回的最终或本轮正文输出。 */
      type: "response";
      /** 响应正文（落盘时截断至 `MAX_BODY`）。 */
      content: string;
      /** 可选，输出 Token 数。 */
      tokensOut?: number;
      /** 可选，调用方结构化解析（如 JSON 抽取）是否成功的标记。 */
      parsed?: boolean;
    }
  | {
      /** 执行过程中的错误事件（如网关报错、预算中断或解析失败）。 */
      type: "error";
      /** 面向排查的错误信息。 */
      message: string;
    };

/**
 * 落盘后的完整轨迹事件行类型，在 `TraceDraft` 基础上附加单调递增序号与 ISO 时间戳。
 */
export type TraceStep = TraceDraft & {
  /** 从 1 开始单调递增的步骤序号。 */
  seq: number;
  /** 事件写入时刻的 ISO-8601 UTC 时间戳。 */
  at: string;
};

/**
 * 将文本中出现的本机敏感路径批量替换为占位符 `[本机目录]`（对应 `[P-12]`）。
 *
 * 为什么要按路径长度降序排序后再替换：
 * - 当 `paths` 同时包含父目录（如 `/Users/alice`）和子目录（如 `/Users/alice/work/repo-a`）时，
 *   如果先替换短路径，长路径会变成 `[本机目录]/work/repo-a`，导致子目录结构仍然部分泄露；
 * - 去重并按长度降序排列后，总是优先匹配并整体替换最具体的长路径，彻底抹除路径层级。
 *
 * @param text - 待脱敏的序列化文本（通常是整行 JSON 字符串）。
 * @param paths - 需要脱敏的本机路径列表（自动忽略空串并去重）。
 * @returns 脱敏后的文本。
 */
export function redactLocalPaths(text: string, paths: string[]) {
  const ordered = [...new Set(paths.filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );
  // 使用 split().join() 做字面量全量替换，避免路径中含反斜杠（Windows `C:\...`）或正则元字符时触发转义错误
  return ordered.reduce((value, item) => value.split(item).join("[本机目录]"), text);
}

/**
 * 为工具返回结果生成简短的单行人类可读摘要，用于轨迹步骤与前端步骤条预览。
 *
 * 摘要规则：
 * 1. 若返回对象包含 `error` 字段，直接输出 `"拒绝：<前80字符>"`，突出工具参数校验或业务拦截原因；
 * 2. 否则按数组条目数统计（非数组非空值记为 1 条），并尝试提取首条记录的短 SHA（前 7 位）或文件路径 `path` 作为定位线索。
 *
 * @param value - 工具执行的任意返回值。
 * @returns 简短中文摘要字符串（例如 `"12 条，首条 a1b2c3d"` 或 `"拒绝：路径越界"`）。
 */
export function summarizeToolResult(value: unknown): string {
  if (value && typeof value === "object" && "error" in value)
    return "拒绝：" + String((value as { error: unknown }).error).slice(0, 80);
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const first = list[0] as { sha?: string; path?: string } | undefined;
  const hint = first?.sha ? String(first.sha).slice(0, 7) : first?.path ? String(first.path) : "";
  return list.length + " 条" + (hint ? "，首条 " + hint : "");
}

/**
 * 计算系统提示词的 SHA-256 十六进制指纹。
 *
 * 用途：
 * - 在轨迹中仅通过固定长度哈希即可快速比对不同审查/运行所用的 System Prompt 版本是否一致，
 *   便于回归排查提示词变动对模型输出的影响。
 *
 * @param prompt - 完整的系统提示词原文。
 * @returns 64 位小写十六进制 SHA-256 字符串。
 */
export function systemHash(prompt: string) {
  return createHash("sha256").update(prompt).digest("hex");
}

/**
 * 将过长字符串截断至 `MAX_BODY` 并追加中文截断标记，避免单条轨迹体积失控。
 */
function clip(value: string) {
  return value.length > MAX_BODY ? value.slice(0, MAX_BODY) + "\n…(已截断)" : value;
}

/**
 * 对工具返回的结构化值进行体积保护：
 * - 格式化后的 JSON 长度未超过 `MAX_BODY` 时保留原始结构对象，方便轨迹查看器结构化展开；
 * - 超出上限时退化为截断后的格式化文本片段，防止单个大 Diff 撑爆 JSONL 文件。
 */
function clipJson(value: unknown) {
  const text = JSON.stringify(value, null, 2);
  return text.length <= MAX_BODY ? value : text.slice(0, MAX_BODY) + "\n…(已截断)";
}

/**
 * 打开（创建或重置）一个本机 JSONL 审查轨迹写入器。
 *
 * 生命周期与文件行为：
 * - 调用时立即以 `0o700` 确保父目录存在，并以 `0o600` 覆写清空目标文件（保证每次新审查是干净轨迹，不混入旧轮次残留）；
 * - 每次 `write()` 同步追加一行脱敏后的 JSONL 并重申 `0o600` 权限，即便进程中途异常退出，已落盘步骤也不会丢失。
 *
 * @param file - 轨迹 JSONL 文件的绝对路径。
 * @param secretPaths - 需要在写入前统一替换为 `[本机目录]` 的敏感本机路径集合。
 * @returns 包含增量写入函数 `write`、已调用工具名列表读取器 `tools()` 与总步骤数读取器 `steps()` 的句柄对象。
 */
export function openTrace(file: string, secretPaths: string[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // 同一次审查内逐步追加；新一次审查整份覆盖，避免轨迹里留下上一轮步骤。
  fs.writeFileSync(file, "", { mode: 0o600 });
  // JSONL 中反斜杠和引号已经转义，路径也须使用相同的 JSON 字符串表示（含对象键）。
  const encodedPaths = secretPaths.map((item) => JSON.stringify(item).slice(1, -1));
  const tools: string[] = [];
  let seq = 0;
  const write = (step: TraceDraft) => {
    seq += 1;
    // 单独收集工具调用序列，供审查摘要记录本次 AI 实际动用了哪些查数工具
    if (step.type === "tool") tools.push(step.name);
    // 按事件类型分别对大字段执行体积截断，避免整行 JSON 过长
    const body =
      step.type === "prompt"
        ? { ...step, system: clip(step.system), user: clip(step.user) }
        : step.type === "thinking" || step.type === "response"
          ? { ...step, content: clip(step.content) }
          : step.type === "tool"
            ? { ...step, result: clipJson(step.result) }
            : step;
    // 对序列化后的整行 JSON 做统一路径脱敏，确保 args/result/system/error 中的任何路径字段都不会漏网
    const line = redactLocalPaths(
      JSON.stringify({ seq, at: new Date().toISOString(), ...body }),
      encodedPaths,
    );
    fs.appendFileSync(file, line + "\n");
    // 每次追加后重申 0o600 权限，防止跨进程或不同 umask 下文件权限放宽（对应 [P-12]）
    fs.chmodSync(file, 0o600);
  };
  return {
    write,
    tools: () => tools,
    steps: () => seq,
  };
}
