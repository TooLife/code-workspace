/** 单文件 diff 发给模型的字符上限，避免占满 token。 */
export const MAX_SCRIPT_DIFF_CHARS = 4096;
/** 每个仓库最多交给模型的候选路径数。 */
export const MAX_SCRIPT_CANDIDATES = 30;

export type ScriptChangeItem = {
  repository: string;
  /** 版本内分支名；staging 上多出的变更用 staging。 */
  branch: string;
  path: string;
  reason: string;
};

export type ScriptChanges = {
  status: "none" | "found" | "incomplete";
  items: ScriptChangeItem[];
};

export type ScriptCandidate = {
  path: string;
  status: "A" | "M" | "D" | "R";
  /** 该路径出现在哪些比对范围（如 production..staging）。 */
  ranges: string[];
};

/** SQL、Mapper、疑似实体/领域模型 Java，才进入脚本变更候选。 */
export function isScriptCandidatePath(filePath: string) {
  const normalized = filePath.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:[\\/]/.test(normalized)) return false;
  if (normalized.split("/").includes("..")) return false;
  const lower = normalized.toLowerCase();
  if (lower.endsWith(".sql")) return true;
  if (lower.endsWith("mapper.xml")) return true;
  if (lower.includes("/mapper/") && lower.endsWith(".xml")) return true;
  if (
    lower.endsWith(".java") &&
    (lower.includes("/entity/") || /\/(entities|domain|domains|model|models|po|pos)\//.test(lower))
  )
    return true;
  return false;
}

export function safeRelativePath(filePath: unknown) {
  if (typeof filePath !== "string" || !filePath.trim()) return "";
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(normalized) ||
    normalized.split("/").includes("..")
  )
    return "";
  return normalized;
}

export function mergeScriptCandidates(
  rows: Array<{ path: string; status: string; range: string }>,
): ScriptCandidate[] {
  const map = new Map<string, ScriptCandidate>();
  for (const row of rows) {
    const path = safeRelativePath(row.path);
    if (!path || !isScriptCandidatePath(path)) continue;
    const status = (row.status[0] || "M") as ScriptCandidate["status"];
    if (!"AMDR".includes(status)) continue;
    const existing = map.get(path);
    if (existing) {
      if (!existing.ranges.includes(row.range)) existing.ranges.push(row.range);
      continue;
    }
    map.set(path, { path, status, ranges: [row.range] });
    if (map.size >= MAX_SCRIPT_CANDIDATES) break;
  }
  return [...map.values()];
}

const MARKER = "---script-changes---";

/** 从模型正文拆出覆盖说明与脚本变更 JSON；无标记时整段作 summary，脚本记 incomplete。 */
export function splitScriptChangesOutput(content: string): {
  summary: string;
  scriptChanges: ScriptChanges;
} {
  const index = content.lastIndexOf(MARKER);
  if (index < 0)
    return {
      summary: content.trim(),
      scriptChanges: { status: "incomplete", items: [] },
    };
  const summary = content.slice(0, index).trim();
  const raw = content.slice(index + MARKER.length).trim();
  return { summary, scriptChanges: parseScriptChangesJson(raw) };
}

export function parseScriptChangesJson(raw: string): ScriptChanges {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return { status: "incomplete", items: [] };
  try {
    return acceptScriptChanges(JSON.parse(raw.slice(start, end + 1)));
  } catch {
    return { status: "incomplete", items: [] };
  }
}

export function acceptScriptChanges(value: unknown): ScriptChanges {
  const row = (value ?? {}) as { status?: unknown; items?: unknown };
  const status =
    row.status === "none" || row.status === "found" || row.status === "incomplete"
      ? row.status
      : "incomplete";
  const items: ScriptChangeItem[] = [];
  if (Array.isArray(row.items)) {
    for (const item of row.items.slice(0, 100)) {
      const entry = item as Partial<ScriptChangeItem>;
      const path = safeRelativePath(entry.path);
      const branch = typeof entry.branch === "string" ? entry.branch.trim() : "";
      if (
        typeof entry.repository !== "string" ||
        !entry.repository.trim() ||
        !branch ||
        branch.includes("..") ||
        !path ||
        typeof entry.reason !== "string" ||
        !entry.reason.trim()
      )
        continue;
      items.push({
        repository: entry.repository.trim().slice(0, 200),
        branch: branch.slice(0, 200),
        path: path.slice(0, 500),
        reason: entry.reason.trim().slice(0, 300),
      });
    }
  }
  if (status === "found" && !items.length) return { status: "incomplete", items: [] };
  if (status === "none") return { status: "none", items: [] };
  return { status, items };
}

export function scriptChangesText(changes: ScriptChanges | undefined) {
  // 旧报告没有该字段时不追加，避免误报「未完成」。
  if (!changes) return "";
  if (changes.status === "incomplete") return "脚本变更：未完成识别";
  if (changes.status === "none" || !changes.items.length) return "脚本变更：无";
  const lines = ["脚本变更："];
  for (const item of changes.items)
    lines.push(
      "- " +
        item.repository +
        "（分支" +
        (item.branch || "未知") +
        "）：" +
        item.path +
        "（" +
        item.reason +
        "）",
    );
  return lines.join("\n");
}
