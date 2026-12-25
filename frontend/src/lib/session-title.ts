import type { ChatMention } from "../api/chat.ts";

const SKILL_TITLES: Record<string, string> = {
  "config-user": "团队身份配置",
  "team-sync": "团队态势汇总",
  "staging-review": "Staging审查",
  "repo-summary": "仓库画像",
  "code-search": "代码检索",
  "requirement-draft": "起草需求",
  "impact-analysis": "影响面分析",
  handoff: "跨人交付",
  "watch-deploy": "部署追踪",
  upgrade: "系统更新",
  think: "方案论证",
};

function visualLength(raw: string): number {
  let len = 0;
  for (const ch of raw) {
    len += ch.charCodeAt(0) <= 0x7f ? 0.58 : 1;
  }
  return len;
}

function clampTitle(raw: string, maxUnits = 13): string {
  const clean = raw
    .replace(/\s+/g, " ")
    .replace(/^[\s,，。.:：;；、\-—]+|[\s,，。.:：;；、\-—]+$/g, "")
    .trim();
  if (!clean) return "新对话";
  if (visualLength(clean) <= maxUnits) return clean;
  let out = "";
  let units = 0;
  const limit = maxUnits - 1;
  for (const ch of clean) {
    const w = ch.charCodeAt(0) <= 0x7f ? 0.58 : 1;
    if (units + w > limit) break;
    out += ch;
    units += w;
  }
  return `${out.trimEnd()}…`;
}

function stripMentionsFromText(text: string, mentions: ChatMention[]): string {
  let out = text;
  const sorted = [...mentions].sort((a, b) => b.label.length - a.label.length);
  for (const m of sorted) {
    if (!m.label) continue;
    out = out.split(`@${m.label}`).join(" ");
  }
  return out.replace(/\s+/g, " ").trim();
}

function shortEntityLabel(mention: ChatMention): string {
  if (mention.type === "requirement") {
    const m = /^([A-Z]+-\d+|#\d+)\s+(.+)$/i.exec(mention.label.trim());
    if (m) return m[2].trim().slice(0, 8);
  }
  return mention.label.trim().slice(0, 12);
}

/**
 * 将用户的原始消息、引用实体与 Skill 快速提炼为 4~14 字语义中文标题（零延迟）。
 * 例：「加到2026-12-24的版本中，之后再把2026-12-24归档」→「2026-12-24版本排期」。
 */
export function summarizeSessionTitle(input: {
  content: string;
  mentions?: ChatMention[];
  skillId?: string;
}): string {
  const mentions = input.mentions ?? [];
  const raw = (input.content || "").replace(/\s+/g, " ").trim();
  const slashMatch = /^\/([a-z0-9-]+)(?:\s+(.*))?$/i.exec(raw);
  const skillId = (input.skillId || slashMatch?.[1] || "").trim().toLowerCase();
  const bodyAfterSlash = slashMatch ? (slashMatch[2] || "").trim() : raw;
  const withoutMentions = stripMentionsFromText(bodyAfterSlash, mentions);

  // 1. 显式 Skill 语义摘要
  if (skillId && SKILL_TITLES[skillId]) {
    const base = SKILL_TITLES[skillId];
    const firstMention = mentions[0];
    if (skillId === "config-user" || skillId === "team-sync" || skillId === "upgrade") {
      return base;
    }
    if (firstMention) {
      const target = shortEntityLabel(firstMention);
      if (skillId === "staging-review") return clampTitle(`${target}审查`, 14);
      if (skillId === "repo-summary") return clampTitle(`${target}画像`, 14);
      if (skillId === "watch-deploy") return clampTitle(`${target}部署追踪`, 14);
      if (skillId === "handoff") return clampTitle(`交付·${target}`, 14);
      return clampTitle(`${base}·${target}`, 14);
    }
    if (withoutMentions) {
      return clampTitle(`${base}·${withoutMentions.split(/[，。,.\n！？?]/)[0]}`, 14);
    }
    return base;
  }

  // 2. 版本日期 / 版本号排期、归档、审查、发布意图
  const dateOrVer =
    /\b(20\d{2}-\d{1,2}-\d{1,2})\b/.exec(raw)?.[1] ||
    /\b(V\d+\.\d+\.\d+)\b/i.exec(raw)?.[1]?.toUpperCase() ||
    mentions.find((m) => m.type === "release")?.label ||
    "";
  if (dateOrVer) {
    if (/(排期|加到|加入|安排到|纳入|放到|移到|绑定).{0,8}(版本|发版|发布)?|版本中/.test(raw)) {
      return clampTitle(`${dateOrVer}版本排期`, 16);
    }
    if (/(归档|封版)/.test(raw)) {
      return clampTitle(`${dateOrVer}版本归档`, 16);
    }
    if (/(审查|review|staging)/i.test(raw)) {
      return clampTitle(`${dateOrVer}版本审查`, 16);
    }
    if (/(推送|发版|发布计划|通知)/.test(raw)) {
      return clampTitle(`${dateOrVer}发布计划`, 16);
    }
  }

  // 3. 录入/新建需求意图
  const reqDraftMatch = /(?:录入|新建|创建|起草)需求[：:\s]*(.+)/.exec(withoutMentions);
  if (reqDraftMatch?.[1]) {
    const core = reqDraftMatch[1].split(/[，。,.\n；;]/)[0].trim();
    if (core) return clampTitle(core, 12);
  }

  // 4. 工作台 / 编排常见动作
  if (/(生成|创建|新建).{0,6}(本地|虚拟)?\s*(workspace|工作台)/i.test(withoutMentions)) {
    const target = mentions[0] ? shortEntityLabel(mentions[0]) : "";
    return target ? clampTitle(`建工作台·${target}`, 14) : "创建Workspace";
  }

  // 5. 常规自然语言去噪提炼（去掉口语前缀、裸 @ 符号与后半句从句）
  const cleanedText = (withoutMentions || bodyAfterSlash)
    .replace(/@([^\s@]+)/g, "$1")
    .replace(
      /^(?:请帮我|麻烦帮我|帮我|请你|麻烦|我想|我要|能否|能不能|可以|把|将|对|针对|给)\s*/,
      "",
    )
    .replace(/(?:一下|看看|吧|呢|吗)+$/, "")
    .trim();

  if (cleanedText) {
    const firstClause = cleanedText.split(/[，。,.\n；;！？?]/)[0]?.trim() || cleanedText;
    if (firstClause.length >= 2) {
      return clampTitle(firstClause, 13);
    }
    return clampTitle(cleanedText, 13);
  }

  if (mentions[0]) {
    return clampTitle(shortEntityLabel(mentions[0]), 13);
  }
  return "新对话";
}
