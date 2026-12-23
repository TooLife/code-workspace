import type {
  AgentContextMeta,
  AgentContextSkillMeta,
  AgentContextToolMeta,
  ChatAttachment,
  ChatMention,
  ChatMessage,
  ChatStep,
  ChatTurnUsage,
} from "../api/chat.ts";

export type ContextCategoryId =
  | "system"
  | "tools"
  | "rules"
  | "skills"
  | "compacted"
  | "mentions"
  | "images"
  | "mcp"
  | "traces"
  | "trimmed"
  | "conversation";

export type ContextCategoryEntry = {
  id: ContextCategoryId;
  label: string;
  description: string;
  tokens: number;
  itemCount: number;
  inWindow: boolean;
  percentOfLimit: number;
  percentOfUsed: number;
};

export type ContextMessageEntry = {
  id: string;
  seq: number;
  role: "user" | "assistant";
  inWindow: boolean;
  compacted?: boolean;
  contentTokens: number;
  traceTokens: number;
  mentionTokens: number;
  totalTokens: number;
  snippet: string;
  isLive?: boolean;
};

export type ContextUsageSnapshot = {
  model: string;
  contextLimit: number;
  contextLimitSource: "known_model" | "default";
  historyWindowMessages: number;
  usedTokens: number;
  trimmedTokens: number;
  draftTokens: number;
  totalMessages: number;
  inWindowMessages: number;
  trimmedMessages: number;
  compactedUptoSeq: number;
  compactionSummary: string;
  routedModels: Record<string, { profile_id: string; profile_name: string; model: string }>;
  percentFull: number;
  percentLabel: string;
  categories: ContextCategoryEntry[];
  messages: ContextMessageEntry[];
  systemPreview: string;
  rulesPreview: string;
  skills: AgentContextSkillMeta[];
  tools: AgentContextToolMeta[];
  mcpTools: AgentContextToolMeta[];
  lastTurnUsage: ChatTurnUsage | null;
};

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let whitespace = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else if (code === 32 || code === 10 || code === 13 || code === 9) {
      whitespace += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.85 + other / 3.7 + whitespace / 4.5));
}

export function estimateImageTokens(
  width?: number,
  height?: number,
  detail: "auto" | "low" | "high" = "auto",
): number {
  if (detail === "low") return 85;
  const w = typeof width === "number" && Number.isFinite(width) && width > 0 ? width : 0;
  const h = typeof height === "number" && Number.isFinite(height) && height > 0 ? height : 0;
  if (!w || !h) return 765;
  let scaledW = w;
  let scaledH = h;
  if (scaledW > 2048 || scaledH > 2048) {
    const ratio = 2048 / Math.max(scaledW, scaledH);
    scaledW *= ratio;
    scaledH *= ratio;
  }
  const shortSide = Math.min(scaledW, scaledH);
  if (shortSide > 768) {
    const ratio = 768 / shortSide;
    scaledW *= ratio;
    scaledH *= ratio;
  }
  const tiles = Math.max(1, Math.ceil(scaledW / 512) * Math.ceil(scaledH / 512));
  return tiles * 170 + 85;
}

function estimateAttachmentTokens(att: ChatAttachment, isHistory: boolean): number {
  const summary = (att.vision_summary || "").trim();
  if (summary) {
    return estimateTokens(`[图片：${att.filename}]\n${summary}`);
  }
  return estimateImageTokens(att.width, att.height, isHistory ? "low" : "auto");
}

export function formatTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1000) return String(safe);
  if (safe < 1_000_000) {
    const k = safe / 1000;
    const rounded = Math.round(k * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}K` : `${rounded.toFixed(1)}K`;
  }
  const m = safe / 1_000_000;
  const rounded = Math.round(m * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}M` : `${rounded.toFixed(1)}M`;
}

export function formatPercentFull(used: number, limit: number): string {
  if (used <= 0 || limit <= 0) return "0%";
  const pct = (used / limit) * 100;
  if (pct < 1) return "<1%";
  return `${Math.min(100, Math.round(pct))}%`;
}

function serializeMentions(mentions: ChatMention[]): string {
  if (!mentions.length) return "";
  return mentions.map((item) => `- [${item.type}] ${item.label} (id: ${item.id})`).join("\n");
}

function estimateStepsTokens(steps: ChatStep[]): {
  toolTraceTokens: number;
  mcpTraceTokens: number;
  toolStepCount: number;
  mcpStepCount: number;
} {
  let toolTraceTokens = 0;
  let mcpTraceTokens = 0;
  let toolStepCount = 0;
  let mcpStepCount = 0;
  for (const step of steps) {
    const text = [step.title, step.subtitle, step.summary, step.detail].filter(Boolean).join("\n");
    const tokens = estimateTokens(text);
    if (step.kind === "mcp") {
      mcpTraceTokens += tokens;
      mcpStepCount += 1;
    } else {
      toolTraceTokens += tokens;
      toolStepCount += 1;
    }
  }
  return { toolTraceTokens, mcpTraceTokens, toolStepCount, mcpStepCount };
}

function makeSnippet(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "（无正文）";
  return compact.length > 72 ? compact.slice(0, 72) + "…" : compact;
}

export function buildContextUsageSnapshot(options: {
  meta?: AgentContextMeta | null;
  fallbackModel?: string;
  messages: ChatMessage[];
  sessionSummaryMd?: string;
  sessionSummaryUptoSeq?: number;
  live?: {
    userContent: string;
    userMentions: ChatMention[];
    userAttachments?: ChatAttachment[];
    assistantContent: string;
    steps: ChatStep[];
  } | null;
  draftInput?: string;
  draftMentions?: ChatMention[];
  draftAttachments?: ChatAttachment[];
  liveUsage?: ChatTurnUsage | null;
}): ContextUsageSnapshot {
  const meta =
    options.meta &&
    typeof options.meta === "object" &&
    typeof options.meta.system_prompt === "object"
      ? options.meta
      : null;
  const model = meta?.model || options.fallbackModel || "未配置模型";
  const contextLimit = meta?.context_limit || 128_000;
  const contextLimitSource = meta?.context_limit_source || "default";
  const windowSize = meta?.history_window_messages || 16;

  const systemTokens = meta?.system_prompt?.tokens ?? 0;
  const rulesTokens = meta?.rules?.tokens ?? 0;
  const skillsTokens = meta?.skills?.tokens ?? 0;
  const toolDefTokens = meta?.tools?.tokens ?? 0;
  const mcpDefTokens = meta?.mcp_tools?.tokens ?? 0;

  const allEntries: Array<{
    id: string;
    seq: number;
    role: "user" | "assistant";
    content: string;
    mentions: ChatMention[];
    attachments: ChatAttachment[];
    steps: ChatStep[];
    cardChars: string;
    isLive?: boolean;
  }> = options.messages.map((msg) => ({
    id: msg.id,
    seq: msg.seq,
    role: msg.role,
    content: msg.content_md || "",
    mentions: msg.mentions || [],
    attachments: msg.attachments || [],
    steps: msg.steps || [],
    cardChars: (msg.action_cards || [])
      .map((card) =>
        JSON.stringify({ intent: card.intent, title: card.title, status: card.status }),
      )
      .join("\n"),
  }));

  if (options.live) {
    const baseSeq = allEntries.length;
    if (options.live.userContent.trim() || (options.live.userAttachments?.length ?? 0) > 0) {
      allEntries.push({
        id: "live-user",
        seq: baseSeq + 1,
        role: "user",
        content: options.live.userContent,
        mentions: options.live.userMentions || [],
        attachments: options.live.userAttachments || [],
        steps: [],
        cardChars: "",
        isLive: true,
      });
    }
    if (options.live.assistantContent.trim() || options.live.steps.length > 0) {
      allEntries.push({
        id: "live-assistant",
        seq: baseSeq + 2,
        role: "assistant",
        content: options.live.assistantContent,
        mentions: [],
        attachments: [],
        steps: options.live.steps || [],
        cardChars: "",
        isLive: true,
      });
    }
  }

  const compactionSummary = (options.sessionSummaryMd || meta?.compaction?.summary_md || "").trim();
  const compactedUptoSeq = Math.max(
    options.sessionSummaryUptoSeq || 0,
    meta?.compaction?.summary_upto_seq || 0,
  );
  const compactedTokens = compactionSummary
    ? meta?.compaction?.tokens || estimateTokens(compactionSummary)
    : 0;

  const uncompactedIndices = allEntries
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => entry.isLive || entry.seq > compactedUptoSeq);
  const activeSlice = new Set(
    uncompactedIndices.slice(Math.max(0, uncompactedIndices.length - windowSize)).map((x) => x.idx),
  );
  const messageRows: ContextMessageEntry[] = [];
  let conversationTokens = 0;
  let mentionTokens = 0;
  let mentionItemCount = 0;
  let imageTokens = 0;
  let imageItemCount = 0;
  let toolTraceTokens = 0;
  let toolTraceCount = 0;
  let mcpTraceTokens = 0;
  let mcpTraceCount = 0;
  let trimmedTokens = 0;
  let trimmedCount = 0;

  for (let i = 0; i < allEntries.length; i += 1) {
    const entry = allEntries[i];
    const isCompacted = !entry.isLive && compactedUptoSeq > 0 && entry.seq <= compactedUptoSeq;
    const inWindow = !isCompacted && activeSlice.has(i);
    const contentTokens = estimateTokens(entry.content);
    const entryMentionsTokens =
      estimateTokens(serializeMentions(entry.mentions)) + estimateTokens(entry.cardChars);
    const entryImagesTokens = entry.attachments.reduce(
      (sum, att) => sum + estimateAttachmentTokens(att, !entry.isLive),
      0,
    );
    const stepStats = estimateStepsTokens(entry.steps);
    const entryTraceTokens = stepStats.toolTraceTokens + stepStats.mcpTraceTokens;
    const totalTokens = contentTokens + entryMentionsTokens + entryImagesTokens + entryTraceTokens;

    messageRows.push({
      id: entry.id,
      seq: entry.seq,
      role: entry.role,
      inWindow,
      compacted: isCompacted,
      contentTokens: contentTokens + entryImagesTokens,
      traceTokens: entryTraceTokens,
      mentionTokens: entryMentionsTokens,
      totalTokens,
      snippet:
        entry.content.trim() || !entry.attachments.length
          ? makeSnippet(entry.content)
          : `[图片 ×${entry.attachments.length}] ${entry.attachments[0]?.filename || ""}`.trim(),
      isLive: entry.isLive,
    });

    if (inWindow) {
      conversationTokens += contentTokens;
      mentionTokens += entryMentionsTokens;
      mentionItemCount += entry.mentions.length + (entry.cardChars ? 1 : 0);
      imageTokens += entryImagesTokens;
      imageItemCount += entry.attachments.length;
      toolTraceTokens += stepStats.toolTraceTokens;
      toolTraceCount += stepStats.toolStepCount;
      mcpTraceTokens += stepStats.mcpTraceTokens;
      mcpTraceCount += stepStats.mcpStepCount;
    } else {
      trimmedTokens += totalTokens;
      trimmedCount += 1;
    }
  }

  const draftText = (options.draftInput || "").trim();
  const draftTextTokens = estimateTokens(draftText);
  const draftMentionList = options.draftMentions || [];
  const draftMentionsTokens = estimateTokens(serializeMentions(draftMentionList));
  const draftAttachmentList = options.draftAttachments || [];
  const draftImagesTokens = draftAttachmentList.reduce(
    (sum, att) => sum + estimateAttachmentTokens(att, false),
    0,
  );
  const draftTokens = draftTextTokens + draftMentionsTokens + draftImagesTokens;
  conversationTokens += draftTextTokens;
  mentionTokens += draftMentionsTokens;
  mentionItemCount += draftMentionList.length;
  imageTokens += draftImagesTokens;
  imageItemCount += draftAttachmentList.length;

  const mcpTotalTokens = mcpDefTokens + mcpTraceTokens;
  const mcpItemCount = (meta?.mcp_tools.count ?? 0) + mcpTraceCount;

  const rawCategories: Array<{
    id: ContextCategoryId;
    label: string;
    description: string;
    tokens: number;
    itemCount: number;
    inWindow: boolean;
  }> = [
    {
      id: "system",
      label: "System prompt",
      description: "Agent 角色设定、当前日期与本机工作目录上下文",
      tokens: systemTokens,
      itemCount: systemTokens > 0 ? 1 : 0,
      inWindow: true,
    },
    {
      id: "tools",
      label: "Tool definitions",
      description: "内置只读查询与写操作提案工具的 JSON Schema 定义",
      tokens: toolDefTokens,
      itemCount: meta?.tools.count ?? 0,
      inWindow: true,
    },
    {
      id: "rules",
      label: "Rules",
      description: "中文回复、条件下推查询与确认卡片安全护栏规则",
      tokens: rulesTokens,
      itemCount: meta?.rules?.count ?? 0,
      inWindow: true,
    },
    {
      id: "skills",
      label: "Skills",
      description: "应用内 Skills 渐进式目录索引及当前会话激活的内联 Skill 指导",
      tokens: skillsTokens,
      itemCount: meta?.skills?.count ?? 0,
      inWindow: true,
    },
    ...(compactedTokens > 0
      ? [
          {
            id: "compacted" as const,
            label: "Compacted memory",
            description: `已自动/手动压缩的早期对话记忆（覆盖前 ${compactedUptoSeq} 条消息）`,
            tokens: compactedTokens,
            itemCount: 1,
            inWindow: true,
          },
        ]
      : []),
    {
      id: "mentions",
      label: "Mentions & cards",
      description: "通过 @ 引用的需求/仓库/工作台/版本实体与动作卡片上下文",
      tokens: mentionTokens,
      itemCount: mentionItemCount,
      inWindow: true,
    },
    ...(imageTokens > 0 || imageItemCount > 0
      ? [
          {
            id: "images" as const,
            label: "Images & vision",
            description: "当前窗口内关联图片（含已落库视觉解析复用与待发草稿图片估算）",
            tokens: imageTokens,
            itemCount: imageItemCount,
            inWindow: true,
          },
        ]
      : []),
    {
      id: "mcp",
      label: "MCP & dynamic tools",
      description: "MCP 工具定义及会话中触发的 MCP 外部工具调用记录",
      tokens: mcpTotalTokens,
      itemCount: mcpItemCount,
      inWindow: true,
    },
    {
      id: "traces",
      label: "Tool results & traces",
      description: "当前窗口内思考过程与内置工具调用的输入/结果轨迹",
      tokens: toolTraceTokens,
      itemCount: toolTraceCount,
      inWindow: true,
    },
    ...(trimmedCount > 0
      ? [
          {
            id: "trimmed" as const,
            label: "Trimmed history",
            description: `超出最近 ${windowSize} 条上下文窗口、已自动滑出的更早消息`,
            tokens: trimmedTokens,
            itemCount: trimmedCount,
            inWindow: false,
          },
        ]
      : []),
    {
      id: "conversation",
      label: "Conversation",
      description: `最近 ${windowSize} 条窗口内用户与助手对话正文${draftTextTokens > 0 ? "（含当前输入草稿）" : ""}`,
      tokens: conversationTokens,
      itemCount: allEntries.length - trimmedCount + (draftTextTokens > 0 ? 1 : 0),
      inWindow: true,
    },
  ];

  const usedTokens = rawCategories
    .filter((item) => item.inWindow)
    .reduce((sum, item) => sum + item.tokens, 0);

  const categories: ContextCategoryEntry[] = rawCategories.map((item) => ({
    ...item,
    percentOfLimit: contextLimit > 0 ? (item.tokens / contextLimit) * 100 : 0,
    percentOfUsed: usedTokens > 0 && item.inWindow ? (item.tokens / usedTokens) * 100 : 0,
  }));

  const percentFull = contextLimit > 0 ? Math.min(100, (usedTokens / contextLimit) * 100) : 0;

  return {
    model,
    contextLimit,
    contextLimitSource,
    historyWindowMessages: windowSize,
    usedTokens,
    trimmedTokens,
    draftTokens,
    totalMessages: allEntries.length,
    inWindowMessages: allEntries.length - trimmedCount,
    trimmedMessages: trimmedCount,
    compactedUptoSeq,
    compactionSummary,
    routedModels: meta?.routed_models ?? {},
    percentFull,
    percentLabel: formatPercentFull(usedTokens, contextLimit),
    categories,
    messages: messageRows,
    systemPreview: meta?.system_prompt?.preview || "",
    rulesPreview: meta?.rules?.preview || "",
    skills: meta?.skills?.items || [],
    tools: meta?.tools?.items || [],
    mcpTools: meta?.mcp_tools?.items || [],
    lastTurnUsage: options.liveUsage ?? meta?.last_turn_usage ?? null,
  };
}

export function renderContextUsageMarkdown(snapshot: ContextUsageSnapshot): string {
  const lines: string[] = [
    "# Context Usage Report",
    "",
    `- **Model**: \`${snapshot.model}\``,
    `- **Estimated Context**: ~${formatTokenCount(snapshot.usedTokens)} / ${formatTokenCount(snapshot.contextLimit)} Tokens (${snapshot.percentLabel} Full)`,
    `- **Active Window**: ${snapshot.inWindowMessages} / ${snapshot.historyWindowMessages} messages${snapshot.trimmedMessages > 0 ? ` (${snapshot.trimmedMessages} trimmed)` : ""}`,
  ];
  if (snapshot.lastTurnUsage?.last_prompt_tokens) {
    lines.push(
      `- **Last Turn API Prompt Tokens**: ${formatTokenCount(snapshot.lastTurnUsage.last_prompt_tokens)} (Completion: ${formatTokenCount(snapshot.lastTurnUsage.total_completion_tokens || 0)}, Rounds: ${snapshot.lastTurnUsage.rounds})`,
    );
  }
  lines.push(
    "",
    "## Category Breakdown",
    "",
    "| Category | Tokens | Share of Window | Items |",
    "| :--- | ---: | ---: | ---: |",
  );
  for (const cat of snapshot.categories) {
    lines.push(
      `| ${cat.label} | ${formatTokenCount(cat.tokens)} | ${cat.percentOfLimit.toFixed(1)}% | ${cat.itemCount} |`,
    );
  }
  if (snapshot.messages.length > 0) {
    lines.push(
      "",
      "## Messages Breakdown",
      "",
      "| # | Role | Window | Total | Content | Traces | Preview |",
      "| ---: | :--- | :--- | ---: | ---: | ---: | :--- |",
    );
    for (const msg of snapshot.messages) {
      lines.push(
        `| ${msg.seq} | ${msg.role} | ${msg.inWindow ? "In Window" : "Trimmed"} | ${formatTokenCount(msg.totalTokens)} | ${formatTokenCount(msg.contentTokens)} | ${formatTokenCount(msg.traceTokens)} | ${msg.snippet.replaceAll("|", "\\|")} |`,
      );
    }
  }
  return lines.join("\n");
}
