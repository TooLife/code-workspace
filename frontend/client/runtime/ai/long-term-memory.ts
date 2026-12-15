/**
 * @module runtime/ai/long-term-memory
 * @description 跨会话本机持久化长期记忆引擎（Long-Term Memory Store & Recall）。
 *
 * 定位与设备边界（对应 `[P-12]`、`[P-21]`）：
 * - 存储于当前电脑客户端状态目录 `<home>/agent-memory.json`（POSIX `0o600` 权限，通过临时文件 + `renameSync` 原子写防撕裂），
 *   属于**本机私有持久化状态**，不上传至服务端数据库，避免不同设备与成员的个人偏好互相污染。
 * - 与 `compaction.ts`（会话内短期滚动摘要）形成两级记忆层次：
 *   1. 短期工作记忆（`compaction.ts`）：仅服务于单条会话内的早期历史延续；
 *   2. 长期语义记忆（本模块）：跨不同对话会话持续沉淀用户的研发偏好、项目事实、架构决策与踩坑教训，
 *      既可由 Agent 显式调用 `save_long_term_memory` / `search_long_term_memory` 工具主动读写，
 *      也可在会话压缩完成后由 `extractDurableMemoriesFromCompaction()` 自动蒸馏落库，并在每轮对话开启时自动按相关性召回注入。
 *
 * 零外部依赖检索算法：
 * - 不需要向量数据库或外部 Embedding 模型，在纯 Node 环境下基于「ASCII 标识词 + 中文 2-gram / 短词 + `@mention` 实体加权 + 置顶权重 + 14 天时间衰减」
 *   实现毫秒级确定性召回，支持 macOS 与 Windows 完全一致的离线体验。
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 本机长期记忆存储条数硬上限；超限时优先保留 `pinned: true` 的置顶记忆，按更新顺序淘汰最旧的非置顶记忆。 */
export const MAX_LONG_TERM_MEMORIES = 300;

/**
 * 长期记忆的 4 种业务分类：
 * - `"preference"`：用户个人协作偏好、输出习惯、代码风格或约定；
 * - `"project_fact"`：仓库职责、模块边界、环境配置等稳定项目事实；
 * - `"decision"`：已拍板的技术方案、排期约定或架构取舍结论；
 * - `"lesson"`：已验证的排障经验与避坑教训。
 */
export type LongTermMemoryKind = "preference" | "project_fact" | "decision" | "lesson";

/**
 * 单条持久化长期记忆实体结构。
 */
export type LongTermMemoryEntry = {
  /** 记忆唯一 ID（自动生成形如 `mem-<8位hex>`，也支持调用方显式传入用于覆写更新）。 */
  id: string;
  /** 记忆分类。 */
  kind: LongTermMemoryKind;
  /** 简短标题（最长 120 字符），参与去重与高权重召回匹配。 */
  title: string;
  /** 记忆正文内容（最长 1200 字符）。 */
  content: string;
  /** 关联标签数组（最多 12 个，例如仓库名、模块名或 `"auto-compaction"`），享有高匹配权重。 */
  tags: string[];
  /** 是否置顶：置顶记忆在每轮召回中自带 `+3.5` 基础分且无视关键词命中强制入围，同时免疫容量上限淘汰。 */
  pinned?: boolean;
  /** 可选，沉淀该条记忆时的来源会话 ID，便于溯源。 */
  sourceSessionId?: string;
  /** 累计被实际召回并注入 Prompt 的次数（衡量记忆活跃度）。 */
  hitCount: number;
  /** 创建时间（ISO-8601 UTC 字符串）。 */
  createdAt: string;
  /** 最近一次创建或去重更新的时间（ISO-8601 UTC 字符串，参与 14 天新鲜度加权）。 */
  updatedAt: string;
  /** 可选，最近一次被召回命中的时间（ISO-8601 UTC 字符串）。 */
  lastRecalledAt?: string;
};

/**
 * 经过相关性打分后返回的召回结果条目（在原记忆字段基础上附加分值与命中词清单，供 X-Ray 透视台展示）。
 */
export type RecalledLongTermMemory = LongTermMemoryEntry & {
  /** 综合相关性得分（保留 2 位小数），用于降序排序。 */
  score: number;
  /** 本次触发召回的命中词或 `@mention` 标签列表（最多保留 10 个，便于透视台解释「为何召回它」）。 */
  matchedTerms: string[];
};

/** 磁盘文件 `agent-memory.json` 的带版本号顶层包装结构。 */
type MemoryStoreFile = {
  /** 存储格式版本号（当前固定为 `1`）。 */
  version: 1;
  /** 按最近更新优先排列的记忆条目数组。 */
  items: LongTermMemoryEntry[];
};

/** 合法 `LongTermMemoryKind` 运行时校验集合。 */
const VALID_KINDS = new Set<LongTermMemoryKind>([
  "preference",
  "project_fact",
  "decision",
  "lesson",
]);

/**
 * 计算本机长期记忆存储文件的绝对路径（`<home>/agent-memory.json`）。
 *
 * @param home - 客户端状态根目录（如 `~/.cwm-client` 或测试临时目录）。
 * @returns 记忆 JSON 文件路径。
 */
export function longTermMemoryFilePath(home: string): string {
  return path.join(home, "agent-memory.json");
}

/**
 * 在非 Windows 平台上尽力收紧文件权限（如 `0o600`），防止同机其他账号读取用户私有记忆。
 * Windows 不支持 POSIX mode 位，直接跳过；权限设置失败不阻断主流程。
 */
function secureMode(target: string, mode: number) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 尽最大努力收紧权限，部分挂载文件系统（如只读属性或 SMB）不支持 chmod 时忽略
  }
}

/**
 * 以「写临时文件 + `renameSync` 原子替换」方式落盘记忆库。
 *
 * 为什么必须使用原子写：
 * - 多轮对话、手动编辑与后台压缩可能短时间内连续写盘；
 * - 若直接覆写目标文件，进程中途退出或并发读会读到半截损坏 JSON，导致全部历史记忆丢失。
 */
function writeStore(home: string, items: LongTermMemoryEntry[]) {
  fs.mkdirSync(home, { recursive: true });
  const target = longTermMemoryFilePath(home);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload: MemoryStoreFile = {
    version: 1,
    items: items.slice(0, MAX_LONG_TERM_MEMORIES),
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, target);
  secureMode(target, 0o600);
}

/**
 * 从本机状态目录加载并清洗全部长期记忆条目。
 *
 * 容错策略：
 * - 文件不存在、JSON 损坏或格式非法时安全返回空数组 `[]`，不抛出异常阻断对话；
 * - 对单条记录执行字段归一化与长度裁剪（非法 `kind` 回退为 `"project_fact"`，丢弃标题或正文为空的脏记录）。
 *
 * @param home - 客户端状态根目录。
 * @returns 清洗后的长期记忆条目数组。
 */
export function loadLongTermMemories(home: string): LongTermMemoryEntry[] {
  const target = longTermMemoryFilePath(home);
  if (!fs.existsSync(target)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(target, "utf8")) as Partial<MemoryStoreFile>;
    if (!Array.isArray(raw.items)) return [];
    return raw.items
      .filter((item): item is LongTermMemoryEntry => Boolean(item && typeof item === "object"))
      .map((item) => ({
        id: String(item.id || randomUUID()),
        kind: VALID_KINDS.has(item.kind) ? item.kind : "project_fact",
        title: String(item.title || "")
          .trim()
          .slice(0, 120),
        content: String(item.content || "")
          .trim()
          .slice(0, 1200),
        tags: Array.isArray(item.tags)
          ? item.tags
              .map((t) => String(t).trim())
              .filter(Boolean)
              .slice(0, 12)
          : [],
        ...(item.pinned ? { pinned: true } : {}),
        ...(item.sourceSessionId ? { sourceSessionId: String(item.sourceSessionId) } : {}),
        hitCount: typeof item.hitCount === "number" && item.hitCount >= 0 ? item.hitCount : 0,
        createdAt: String(item.createdAt || new Date().toISOString()),
        updatedAt: String(item.updatedAt || new Date().toISOString()),
        ...(item.lastRecalledAt ? { lastRecalledAt: String(item.lastRecalledAt) } : {}),
      }))
      .filter((item) => Boolean(item.title && item.content));
  } catch {
    return [];
  }
}

/** 将文本归一化为小写且折叠连续空白的指纹串，用于保存时的语义近似去重。 */
function normalizeFingerprint(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * 保存或去重更新一条本机长期记忆。
 *
 * 三重去重规则（满足任一即视为同一条记忆并就地合并更新，将其提升至列表顶部）：
 * 1. 显式传入的 `input.id` 命中已有记录；
 * 2. 相同 `kind` 且规范化后的 `title` 一致；
 * 3. 规范化后的 `content` 完全一致（防止不同会话反复沉淀同一句经验造成冗余）。
 *
 * 容量淘汰策略：
 * - 新增后若总数超过 `MAX_LONG_TERM_MEMORIES`（300），分离出所有 `pinned` 置顶条目完整保留，
 *   仅从非置顶条目末尾淘汰最久未更新的旧记录。
 *
 * @param home - 客户端状态根目录。
 * @param input - 待写入的记忆字段。
 * @returns 落盘后的记忆条目以及是否命中去重合并标记 `deduplicated`。
 * @throws 当 `title` 或 `content` 去除空白后为空时抛出错误。
 */
export function saveLongTermMemory(
  home: string,
  input: {
    /** 可选，指定时按 ID 精确覆写已有记忆；未指定时自动生成 `mem-<8位hex>`。 */
    id?: string;
    /** 记忆分类。 */
    kind: LongTermMemoryKind;
    /** 记忆标题（必填，自动裁剪至 120 字符）。 */
    title: string;
    /** 记忆正文（必填，自动裁剪至 1200 字符）。 */
    content: string;
    /** 可选，标签列表（自动去重并限制最多 12 个）。 */
    tags?: string[];
    /** 可选，是否置顶。 */
    pinned?: boolean;
    /** 可选，来源会话 ID。 */
    sourceSessionId?: string;
  },
): { entry: LongTermMemoryEntry; deduplicated: boolean } {
  const title = String(input.title || "")
    .trim()
    .slice(0, 120);
  const content = String(input.content || "")
    .trim()
    .slice(0, 1200);
  if (!title) throw new Error("长期记忆标题不能为空");
  if (!content) throw new Error("长期记忆内容不能为空");
  const kind: LongTermMemoryKind = VALID_KINDS.has(input.kind) ? input.kind : "project_fact";
  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 12)
    : [];

  const existing = loadLongTermMemories(home);
  const now = new Date().toISOString();
  const titleKey = normalizeFingerprint(title);
  const contentKey = normalizeFingerprint(content);

  // 按 ID / (分类+标题指纹) / 正文指纹顺序查找可合并的既有记录
  const matchIdx = existing.findIndex(
    (item) =>
      (input.id && item.id === input.id) ||
      (item.kind === kind && normalizeFingerprint(item.title) === titleKey) ||
      normalizeFingerprint(item.content) === contentKey,
  );

  if (matchIdx >= 0) {
    const prev = existing[matchIdx]!;
    // 合并新旧标签取并集，并保留原有的 hitCount 与 createdAt，刷新 updatedAt 且置顶到列表首位
    const mergedTags = [...new Set([...prev.tags, ...tags])].slice(0, 12);
    const updated: LongTermMemoryEntry = {
      ...prev,
      kind,
      title,
      content,
      tags: mergedTags,
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
      updatedAt: now,
    };
    const next = [updated, ...existing.filter((_, i) => i !== matchIdx)];
    writeStore(home, next);
    return { entry: updated, deduplicated: true };
  }

  const created: LongTermMemoryEntry = {
    id: input.id || `mem-${randomUUID().slice(0, 8)}`,
    kind,
    title,
    content,
    tags,
    ...(input.pinned ? { pinned: true } : {}),
    ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
    hitCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  const next = [created, ...existing];
  // 超出容量上限时保护所有置顶记忆，仅裁剪排在末尾的最老非置顶记忆
  if (next.length > MAX_LONG_TERM_MEMORIES) {
    const pinned = next.filter((item) => item.pinned);
    const unpinned = next.filter((item) => !item.pinned);
    writeStore(home, [
      ...pinned,
      ...unpinned.slice(0, Math.max(0, MAX_LONG_TERM_MEMORIES - pinned.length)),
    ]);
  } else {
    writeStore(home, next);
  }
  return { entry: created, deduplicated: false };
}

/**
 * 按记忆 ID 删除单条长期记忆。
 *
 * @param home - 客户端状态根目录。
 * @param id - 待删除的记忆 ID。
 * @returns 若成功找到并删除返回 `true`；目标 ID 不存在返回 `false`（不触发无意义的磁盘写入）。
 */
export function deleteLongTermMemory(home: string, id: string): boolean {
  const existing = loadLongTermMemories(home);
  const next = existing.filter((item) => item.id !== id);
  if (next.length === existing.length) return false;
  writeStore(home, next);
  return true;
}

/** 高频中英文虚词停用表，过滤掉无区分度的词项，避免几乎每条记忆都因包含「的/帮我/this」被误召回。 */
const STOP_TERMS = new Set([
  "的",
  "了",
  "是",
  "在",
  "我",
  "你",
  "我们",
  "一下",
  "帮我",
  "这个",
  "那个",
  "怎么",
  "什么",
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
]);

/**
 * 零依赖中英文混合检索分词器（用于记忆相关性打分）。
 *
 * 提取两类高价值词项（去重并封顶 48 词，防止超长提问导致打分开销剧增）：
 * 1. **ASCII 单词、代码标识符与业务编号**：匹配 `[a-z0-9#][a-z0-9._#/-]{1,40}`，
 *    能完整保留如 `#39001`、`D-022`、`V1.9.25`、`supply-goods-ms`、`src/api/chat.ts` 等研发强标识；
 * 2. **中文连续短词与 2-gram 滑动窗口**：不依赖 jieba 等重型分词词典，
 *    对长度 2~4 的连续汉字直接整词收录，同时拆出全部相邻 2 字组合（bigram），兼顾召回率与跨词表达容错。
 *
 * @param text - 查询提问或合并 `@mention` 后的待分词文本。
 * @returns 去重且去除停用词后的小写词项数组（最多 48 个）。
 */
export function tokenizeForMemorySearch(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  // 1. 提取 ASCII 词项、版本号、需求单号（#39001 / D-022 / V1.9.25）及代码路径片段
  for (const m of lower.matchAll(/[a-z0-9#][a-z0-9._#/-]{1,40}/g)) {
    const t = m[0];
    if (t.length >= 2 && !STOP_TERMS.has(t)) tokens.add(t);
  }
  // 2. 提取连续中文短词（<=4 字）及全部 2-gram，零外部 NLP 依赖实现中文模糊检索
  for (const seq of lower.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = seq[0];
    if (run.length <= 4 && !STOP_TERMS.has(run)) tokens.add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!STOP_TERMS.has(bi)) tokens.add(bi);
    }
  }
  return [...tokens].slice(0, 48);
}

/**
 * 对本机长期记忆执行确定性加权相关性召回（无需向量库或外部 Embedding 服务）。
 *
 * 打分模型（各项累加）：
 * - 置顶基分：`pinned === true` → `+3.5`（且即使 0 词命中也必定入围候选集）；
 * - 词项命中（对每个 `queryTerm` 取最高命中栏位，不重复叠加）：
 *   - 命中 `tags`：`+3.0`；
 *   - 命中 `title`：`+2.2`；
 *   - 命中 `content`：`+1.2`；
 * - `@mention` 实体直击加权（用户显式点名的仓库/需求/版本/Workspace）：任一栏位命中即 `+4.0`；
 * - 时间新鲜度微调：14 天内线性衰减，最高 `+0.8`（同分时优先近期记忆）。
 *
 * 排序与命中计数：
 * - 先按 `score` 降序，同分按 `updatedAt` 倒序；
 * - 当 `touchHitCount: true` 时回写被选中条目的 `hitCount + 1` 与 `lastRecalledAt`（写盘失败静默忽略，不阻断主查询）。
 *
 * @param home - 客户端状态根目录。
 * @param input - 查询文本、可选 `@mention` 标签、可选分类过滤、返回条数上限与是否更新命中计数。
 * @returns 召回结果数组及本机记忆库总条数 `totalStored`。
 */
export function recallLongTermMemories(
  home: string,
  input: {
    /** 当前用户提问或检索关键词；为空时返回按置顶与时间排序的 Top-N 记忆。 */
    query: string;
    /** 可选，用户通过 `@` 显式引用的实体标签（如仓库别名、需求编号），享有 `+4.0` 高权重。 */
    mentionLabels?: string[];
    /** 可选，限定仅召回某一类记忆。 */
    kind?: LongTermMemoryKind;
    /** 可选，最多返回条数（夹逼在 `[1, 20]`，默认 `5`）。 */
    limit?: number;
    /** 可选，是否把本次命中回写累加到 `hitCount` 与 `lastRecalledAt`（自动注入时开启，工具纯查询时可关闭）。 */
    touchHitCount?: boolean;
  },
): { recalled: RecalledLongTermMemory[]; totalStored: number } {
  const all = loadLongTermMemories(home);
  const candidates = input.kind ? all.filter((item) => item.kind === input.kind) : all;
  const limit = Math.max(1, Math.min(20, input.limit ?? 5));
  if (candidates.length === 0) {
    return { recalled: [], totalStored: all.length };
  }

  const queryTerms = tokenizeForMemorySearch(
    [input.query, ...(input.mentionLabels ?? [])].filter(Boolean).join(" "),
  );
  const mentionLowers = (input.mentionLabels ?? [])
    .map((m) => m.toLowerCase().trim())
    .filter((m) => m.length >= 2);
  const nowMs = Date.now();

  const scored: RecalledLongTermMemory[] = [];
  for (const entry of candidates) {
    const titleLow = entry.title.toLowerCase();
    const contentLow = entry.content.toLowerCase();
    const tagsLow = entry.tags.map((t) => t.toLowerCase());
    const matchedTerms: string[] = [];
    // 置顶记忆自带高基础分，确保核心长期偏好/规范稳定出现在每轮上下文中
    let score = entry.pinned ? 3.5 : 0;

    // 1. 分词命中打分：按标签(3.0) > 标题(2.2) > 正文(1.2) 的区分度赋权
    for (const term of queryTerms) {
      let hit = false;
      if (tagsLow.some((t) => t === term || t.includes(term))) {
        score += 3.0;
        hit = true;
      } else if (titleLow.includes(term)) {
        score += 2.2;
        hit = true;
      } else if (contentLow.includes(term)) {
        score += 1.2;
        hit = true;
      }
      if (hit && matchedTerms.length < 10) matchedTerms.push(term);
    }

    // 2. 显式 @mention 实体精准加权：用户点名了具体仓库或需求时，强力拉升该实体相关的历史记忆
    for (const mention of mentionLowers) {
      if (
        titleLow.includes(mention) ||
        contentLow.includes(mention) ||
        tagsLow.some((t) => t.includes(mention))
      ) {
        score += 4.0;
        if (!matchedTerms.includes(mention)) matchedTerms.push(mention);
      }
    }

    // 3. 轻度时间新鲜度加分（14 天内线性衰减，最高 +0.8），避免旧决定压过刚刚更新的新结论
    const updatedMs = Date.parse(entry.updatedAt);
    if (!Number.isNaN(updatedMs)) {
      const ageDays = Math.max(0, (nowMs - updatedMs) / (24 * 3600 * 1000));
      score += Math.max(0, 0.8 * (1 - ageDays / 14));
    }

    // 入围门槛：置顶记忆、至少命中 1 个检索词/实体、或空查询浏览模式
    if (entry.pinned || matchedTerms.length > 0 || !input.query.trim()) {
      scored.push({
        ...entry,
        score: Number(score.toFixed(2)),
        matchedTerms,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
  const picked = scored.slice(0, limit);

  // 可选：更新被召回记忆的活跃度统计（失败时静默降级，绝不让统计写盘故障影响主对话）
  if (input.touchHitCount && picked.length > 0) {
    const pickedIds = new Set(picked.map((item) => item.id));
    const nowIso = new Date().toISOString();
    const updatedAll = all.map((item) =>
      pickedIds.has(item.id)
        ? { ...item, hitCount: item.hitCount + 1, lastRecalledAt: nowIso }
        : item,
    );
    try {
      writeStore(home, updatedAll);
    } catch {
      // 忽略 hitCount 统计回写失败
    }
  }

  return { recalled: picked, totalStored: all.length };
}

/** 长期记忆分类的中文展示标签映射。 */
const KIND_LABELS: Record<LongTermMemoryKind, string> = {
  preference: "用户偏好",
  project_fact: "项目事实",
  decision: "历史决策",
  lesson: "踩坑经验",
};

/**
 * 将召回的长期记忆条目格式化为适合注入 System Prompt 的紧凑 Markdown 段落。
 *
 * @param entries - 本轮召回的长期记忆条目数组。
 * @returns 格式化后的 Markdown 文本；列表为空时返回空串。
 */
export function formatLongTermMemoryBlock(entries: LongTermMemoryEntry[]): string {
  if (!entries.length) return "";
  const lines = [
    "## 跨会话长期记忆（本机持久化，供持续对齐偏好与历史结论）",
    ...entries.map((item) => {
      const tagText = item.tags.length ? ` [${item.tags.join(", ")}]` : "";
      return `- (${KIND_LABELS[item.kind]}${item.pinned ? "·置顶" : ""}) **${item.title}**${tagText}：${item.content}`;
    }),
  ];
  return lines.join("\n");
}

/**
 * 从会话滚动压缩产物（`summaryMd`）中自动蒸馏持久性决策、用户偏好与踩坑教训，写入长期记忆库。
 *
 * 解析规则：
 * - 逐行扫描 Markdown 标题（`#` ~ `####`），根据标题关键词切换当前提取分类：
 *   - 含 `偏好|习惯|约定|规范` → `"preference"`；
 *   - 含 `决策|结论|方案` → `"decision"`（精准对应 `compaction.ts` 的 `### 已完成决策与操作` / `### 关键代码/审查结论`）；
 *   - 含 `踩坑|风险|教训|避坑` → `"lesson"`；
 *   - 其余标题（如 `核心实体与上下文`、`待跟进事项`）重置为 `null`，避免把临时待办或单次实体 ID 污染进跨会话长期记忆。
 * - 仅提取长度在 `8 ~ 240` 字符之间的无序列表项，跳过「无/暂无/待定/略」占位符，每次压缩最多沉淀 `4` 条，
 *   并统一打上 `["auto-compaction"]` 标签以区分人工主动保存的记忆。
 *
 * @param home - 客户端状态根目录。
 * @param summaryMd - `compactConversationHistory()` 生成的 Markdown 压缩摘要。
 * @param sessionId - 可选，触发本次压缩的会话 ID。
 * @returns 本次成功沉淀（含去重更新）的长期记忆条目列表。
 */
export function extractDurableMemoriesFromCompaction(
  home: string,
  summaryMd: string,
  sessionId?: string,
): LongTermMemoryEntry[] {
  if (!summaryMd.trim()) return [];
  const extracted: LongTermMemoryEntry[] = [];
  let currentKind: LongTermMemoryKind | null = null;

  for (const rawLine of summaryMd.split(/\r?\n/)) {
    const line = rawLine.trim();
    // 遇到新标题时重判是否属于可沉淀为长期记忆的小节
    if (/^#{1,4}\s/.test(line)) {
      if (/(偏好|习惯|约定|规范)/.test(line)) currentKind = "preference";
      else if (/(决策|结论|方案)/.test(line)) currentKind = "decision";
      else if (/(踩坑|风险|教训|避坑)/.test(line)) currentKind = "lesson";
      else currentKind = null;
      continue;
    }
    if (!currentKind) continue;
    // 仅采集信息密度适中（8~240 字）的列表要点，过滤过短噪声或整段长文
    const bulletMatch = line.match(/^[-*]\s+(.{8,240})$/);
    if (!bulletMatch) continue;
    const text = bulletMatch[1]!.replace(/\*\*/g, "").trim();
    if (!text || /^(暂无|无|待定|略)$/.test(text)) continue;
    // 若要点带「主题：内容」结构且冒号在合理标题长度内，截取冒号前半段作标题；否则取前 32 字符
    const colonIdx = text.search(/[:：]/);
    const title =
      colonIdx > 1 && colonIdx <= 36 ? text.slice(0, colonIdx).trim() : text.slice(0, 32).trim();
    try {
      const { entry } = saveLongTermMemory(home, {
        kind: currentKind,
        title,
        content: text,
        tags: ["auto-compaction"],
        ...(sessionId ? { sourceSessionId: sessionId } : {}),
      });
      extracted.push(entry);
      // 单次压缩最多自动提取 4 条，防止某次长会话一次性往长期记忆库灌入过多低权重条目
      if (extracted.length >= 4) break;
    } catch {
      // 跳过校验不通过的单条要点，继续处理其余条目
    }
  }
  return extracted;
}
