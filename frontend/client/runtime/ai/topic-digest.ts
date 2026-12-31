/**
 * @module runtime/ai/topic-digest
 * @description 跨会话 L2 主题汇总引擎。
 *
 * 与 `compaction.ts`（单会话 L1 滚动摘要）构成两级记忆：
 * - L1：单条会话内的早期历史压缩为 `summary_md`；
 * - L2：围绕业务锚点（workspace / requirement / release / repository），聚合多条相关会话的
 *   标题、L1 摘要、生效动作卡片及最近关键消息，由 `compact` 档位模型增量收敛为可读全貌；
 * - 遵循 `[P-18]`：模型未配置、超时或返回空内容时，平滑降级为确定性结构摘录。
 */
import { completeChat, type AiSettings } from "./llm-client.ts";

export type TopicEntityType = "workspace" | "requirement" | "release" | "repository";

export type TopicSourceSession = {
  session_id: string;
  title: string;
  relation_kind: "mentioned" | "artifact" | "manual";
  last_message_at?: string | null;
  summary_md?: string;
  recent_messages?: string[];
  action_summaries?: string[];
  other_entities?: string[];
};

export type TopicDigestResult = {
  digestMd: string;
  usedFallback: boolean;
  sourceSessionCount: number;
};

const MAX_TOPIC_INPUT_CHARS = 32_000;
const MAX_DIGEST_CHARS = 6_000;

const ENTITY_TYPE_LABEL: Record<TopicEntityType, string> = {
  workspace: "工作台",
  requirement: "需求",
  release: "版本",
  repository: "仓库",
};

const RELATION_LABEL: Record<TopicSourceSession["relation_kind"], string> = {
  artifact: "产出/变更",
  manual: "手动关联",
  mentioned: "提及",
};

function clip(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars).trimEnd() + "…";
}

function buildSourceBlock(sessions: TopicSourceSession[]): string {
  const chunks: string[] = [];
  let used = 0;
  for (const s of sessions) {
    const parts: string[] = [
      `## 会话：${s.title}（${RELATION_LABEL[s.relation_kind] || s.relation_kind}）`,
    ];
    if (s.last_message_at) parts.push(`最近活跃：${s.last_message_at}`);
    if (s.other_entities?.length) {
      parts.push(`同时涉及：${s.other_entities.join("、")}`);
    }
    if (s.summary_md?.trim()) {
      parts.push(`会话摘要：\n${s.summary_md.trim()}`);
    } else if (s.recent_messages?.length) {
      parts.push(`关键对话摘录：\n${s.recent_messages.map((line) => `- ${line}`).join("\n")}`);
    }
    if (s.action_summaries?.length) {
      parts.push(`已完成动作：\n${s.action_summaries.map((line) => `- ${line}`).join("\n")}`);
    }
    const block = parts.join("\n");
    if (used + block.length > MAX_TOPIC_INPUT_CHARS) break;
    chunks.push(block);
    used += block.length + 2;
  }
  return chunks.join("\n\n");
}

/**
 * 确定性 L2 主题汇总降级实现：在无可用 LLM 或模型异常时，依然输出清晰可读的全貌结构。
 */
export function buildDeterministicTopicDigest(options: {
  entityType: TopicEntityType;
  entityLabel: string;
  sessions: TopicSourceSession[];
}): string {
  const { entityType, entityLabel, sessions } = options;
  const typeLabel = ENTITY_TYPE_LABEL[entityType] || entityType;
  const allActions: string[] = [];
  const relatedEntities = new Set<string>();

  for (const s of sessions) {
    for (const act of s.action_summaries ?? []) {
      if (act.trim()) allActions.push(`${act.trim()}（来自：${s.title}）`);
    }
    for (const other of s.other_entities ?? []) {
      if (other.trim()) relatedEntities.add(other.trim());
    }
  }

  const lines: string[] = [
    `### 当前结论与状态`,
    `围绕${typeLabel}「${entityLabel}」共聚合 **${sessions.length}** 条会话（以下为确定性结构摘录，未经过模型二次润色）。`,
    "",
    `### 已完成操作`,
  ];

  if (allActions.length > 0) {
    for (const item of allActions.slice(0, 12)) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push("- 暂未记录已生效的动作卡片。");
  }

  lines.push("", "### 关联会话脉络");
  for (const s of sessions.slice(0, 10)) {
    const snippet = s.summary_md?.trim()
      ? clip(s.summary_md.replace(/\s+/g, " "), 180)
      : s.recent_messages?.[0]
        ? clip(s.recent_messages[0].replace(/\s+/g, " "), 160)
        : "暂无摘要内容";
    lines.push(`- **${s.title}**（${RELATION_LABEL[s.relation_kind]}）：${snippet}`);
  }

  if (relatedEntities.size > 0) {
    lines.push("", "### 涉及的其他对象");
    lines.push(
      [...relatedEntities]
        .slice(0, 12)
        .map((item) => `- ${item}`)
        .join("\n"),
    );
  }

  return clip(lines.join("\n"), MAX_DIGEST_CHARS);
}

/**
 * 调用客户端 `compact` 档位模型将跨会话碎片信息收敛为结构化主题汇总。
 */
export async function generateTopicDigest(options: {
  settings?: AiSettings | null;
  entityType: TopicEntityType;
  entityLabel: string;
  sessions: TopicSourceSession[];
}): Promise<TopicDigestResult> {
  const { settings, entityType, entityLabel, sessions } = options;
  if (sessions.length === 0) {
    return {
      digestMd: "",
      usedFallback: true,
      sourceSessionCount: 0,
    };
  }
  const canCallLlm = Boolean(settings?.baseUrl && settings?.model && settings?.apiKey);
  if (!canCallLlm || !settings) {
    return {
      digestMd: buildDeterministicTopicDigest({ entityType, entityLabel, sessions }),
      usedFallback: true,
      sourceSessionCount: sessions.length,
    };
  }

  const typeLabel = ENTITY_TYPE_LABEL[entityType] || entityType;
  const sourceBlock = buildSourceBlock(sessions);
  const systemPrompt = [
    "你是工作台知识收敛助手。请将围绕同一业务对象的多条历史会话，汇总成一份简洁、准确、可直接阅读的中文 Markdown 全貌视图。",
    "严格使用以下结构输出（不要寒暄）：",
    "### 当前结论与状态",
    "### 关键决策",
    "### 已完成操作",
    "### 待办与风险",
    "### 涉及的其他对象",
    "要求：",
    "1. 只依据给定会话内容归纳，不要编造未出现的事实；",
    "2. 若存在跨会话状态变化，以最新会话的结论为准；",
    "3. 用要点列表表达，总长度控制在 1200 字以内。",
  ].join("\n");

  try {
    const response = await completeChat(
      settings,
      [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `目标${typeLabel}：${entityLabel}\n关联会话数：${sessions.length}\n\n${sourceBlock}`,
        },
      ],
      60_000,
      { temperature: 0.2, max_tokens: 1600 },
    );
    const text = (response.content || "").trim();
    if (!text) {
      return {
        digestMd: buildDeterministicTopicDigest({ entityType, entityLabel, sessions }),
        usedFallback: true,
        sourceSessionCount: sessions.length,
      };
    }
    return {
      digestMd: clip(text, MAX_DIGEST_CHARS),
      usedFallback: false,
      sourceSessionCount: sessions.length,
    };
  } catch {
    return {
      digestMd: buildDeterministicTopicDigest({ entityType, entityLabel, sessions }),
      usedFallback: true,
      sourceSessionCount: sessions.length,
    };
  }
}
