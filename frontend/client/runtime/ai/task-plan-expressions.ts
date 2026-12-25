/**
 * @module runtime/ai/task-plan-expressions
 * @description 通用任务节点输出引用表达式求值器与依赖拓扑校验器。
 *
 * 支持任意写工具或 MCP 节点之间的动态数据绑定，彻底消除硬编码 `requirement_ref` / `release_ref` 等固定字段特判：
 * - 精确值引用（保留原始类型）：`"$task:t1.id"`、`"$task:t1.slug"`、`"$task:t1.structured.count"`；
 * - 简写引用（向后兼容）：`"$task:t1"`（按上游节点 `defaultOutputKey` 或默认优先级链取值）；
 * - 字符串插值：`"为 ${$task:t1.key}（${$task:t2.name}）生成的方案"`。
 */

export type TaskOutputBindingSource = {
  result: Record<string, unknown>;
  defaultOutputKey?: string;
};

const EXACT_EXPR_RE = /^\$task:([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_.\[\]]+))?$/;
const INTERP_EXPR_RE = /\$\{\$task:([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_.\[\]]+))?\}/g;
const DEFAULT_OUTPUT_FALLBACK_KEYS = [
  "id",
  "slug",
  "name",
  "key",
  "batch_id",
  "workspace_id",
  "release_id",
  "text",
];

function splitPathSegments(fieldPath: string): string[] {
  return fieldPath
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .map((seg) => seg.trim())
    .filter(Boolean);
}

function readByPath(root: unknown, fieldPath: string): { found: boolean; value: unknown } {
  const segments = splitPathSegments(fieldPath);
  let cursor: unknown = root;
  for (const seg of segments) {
    if (cursor === null || cursor === undefined) return { found: false, value: undefined };
    if (Array.isArray(cursor)) {
      const idx = Number.parseInt(seg, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) {
        return { found: false, value: undefined };
      }
      cursor = cursor[idx];
      continue;
    }
    if (typeof cursor === "object") {
      const rec = cursor as Record<string, unknown>;
      if (!(seg in rec)) return { found: false, value: undefined };
      cursor = rec[seg];
      continue;
    }
    return { found: false, value: undefined };
  }
  return { found: cursor !== undefined, value: cursor };
}

function resolveSingleRef(
  taskId: string,
  fieldPath: string | undefined,
  outputsByTaskId: Record<string, TaskOutputBindingSource>,
): unknown {
  const entry = outputsByTaskId[taskId];
  if (!entry) {
    throw new Error(`前置步骤「${taskId}」尚未完成或不存在，无法解析 $task:${taskId}`);
  }
  const result = entry.result || {};
  if (fieldPath) {
    const direct = readByPath(result, fieldPath);
    if (direct.found) return direct.value;
    // 兼容 "$task:t1.result.xxx" 写法
    if (fieldPath.startsWith("result.")) {
      const stripped = readByPath(result, fieldPath.slice(7));
      if (stripped.found) return stripped.value;
    }
    throw new Error(`前置步骤「${taskId}」的输出中缺少字段「${fieldPath}」`);
  }

  const preferred = entry.defaultOutputKey?.trim();
  if (preferred) {
    const picked = readByPath(result, preferred);
    if (picked.found && picked.value !== "" && picked.value !== null) {
      return picked.value;
    }
  }
  for (const key of DEFAULT_OUTPUT_FALLBACK_KEYS) {
    const val = result[key];
    if (val !== undefined && val !== null && val !== "") {
      return val;
    }
  }
  throw new Error(`前置步骤「${taskId}」尚未产生可引用的默认输出标识`);
}

/** 递归检测任意参数结构中是否包含 `$task:*` 引用表达式。 */
export function hasTaskExpression(value: unknown): boolean {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (EXACT_EXPR_RE.test(trimmed)) return true;
    INTERP_EXPR_RE.lastIndex = 0;
    return INTERP_EXPR_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasTaskExpression(item));
  }
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasTaskExpression(entry),
    );
  }
  return false;
}

/** 递归提取参数中引用的全部上游步骤 ID（去重保序）。 */
export function extractTaskDependencies(value: unknown): string[] {
  const deps: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    deps.push(id);
  };

  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      const trimmed = node.trim();
      const exact = EXACT_EXPR_RE.exec(trimmed);
      if (exact) {
        add(exact[1]);
        return;
      }
      INTERP_EXPR_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = INTERP_EXPR_RE.exec(node)) !== null) {
        add(match[1]);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === "object") {
      for (const entry of Object.values(node as Record<string, unknown>)) {
        walk(entry);
      }
    }
  };

  walk(value);
  return deps;
}

/** 递归替换参数中的所有 `$task:<id>` / `$task:<id>.<path>` 与 `${$task:<id>.<path>}` 表达式。 */
export function resolveTaskExpressions(
  value: unknown,
  outputsByTaskId: Record<string, TaskOutputBindingSource>,
): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    const exact = EXACT_EXPR_RE.exec(trimmed);
    if (exact) {
      return resolveSingleRef(exact[1], exact[2], outputsByTaskId);
    }
    INTERP_EXPR_RE.lastIndex = 0;
    if (INTERP_EXPR_RE.test(value)) {
      INTERP_EXPR_RE.lastIndex = 0;
      return value.replace(INTERP_EXPR_RE, (_full, taskId: string, fieldPath?: string) => {
        const resolved = resolveSingleRef(taskId, fieldPath, outputsByTaskId);
        return typeof resolved === "string" ? resolved : String(resolved ?? "");
      });
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTaskExpressions(item, outputsByTaskId));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveTaskExpressions(v, outputsByTaskId);
    }
    return out;
  }
  return value;
}

/** 校验任务依赖 DAG 无未知步骤、无循环依赖（DFS 三色检测）。 */
export function validateTaskDependencyGraph(
  tasks: Array<{ id: string; depends_on?: string[] }>,
): void {
  const byId = new Map<string, string[]>();
  for (const task of tasks) {
    byId.set(task.id, Array.isArray(task.depends_on) ? task.depends_on : []);
  }
  for (const [id, deps] of byId.entries()) {
    for (const dep of deps) {
      if (!byId.has(dep)) {
        throw new Error(`步骤「${id}」依赖的前置步骤「${dep}」不存在`);
      }
    }
  }
  const state = new Map<string, 0 | 1 | 2>();
  const dfs = (nodeId: string, trail: string[]) => {
    const mark = state.get(nodeId) ?? 0;
    if (mark === 2) return;
    if (mark === 1) {
      const cycleStart = trail.indexOf(nodeId);
      const cycle = [...trail.slice(Math.max(0, cycleStart)), nodeId].join(" → ");
      throw new Error(`任务计划存在循环依赖：${cycle}`);
    }
    state.set(nodeId, 1);
    for (const dep of byId.get(nodeId) ?? []) {
      dfs(dep, [...trail, nodeId]);
    }
    state.set(nodeId, 2);
  };
  for (const id of byId.keys()) {
    if ((state.get(id) ?? 0) === 0) dfs(id, []);
  }
}
