/**
 * 会话标题语义摘要引擎（客户端运行时）。
 * - 首轮入场即刻根据文本、引用实体、Skill 与附件提炼简洁语义中文标题（如「2026-12-24版本排期」）；
 * - 若首轮产出结构化动作卡片（排期/归档/建需求/建工作台/多 Agent 编排），自动校准为更精准的业务标题。
 */
import type { ChatAttachmentMeta } from "./attachments.ts";
import type { ChatActionProposal } from "./chat-agent.ts";

export type SessionTitleMention = {
  type: string;
  id: string;
  label: string;
};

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

function stripMentionsFromText(text: string, mentions: SessionTitleMention[]): string {
  let out = text;
  const sorted = [...mentions].sort((a, b) => b.label.length - a.label.length);
  for (const m of sorted) {
    if (!m.label) continue;
    out = out.split(`@${m.label}`).join(" ");
  }
  return out.replace(/\s+/g, " ").trim();
}

function shortEntityLabel(mention: SessionTitleMention): string {
  if (mention.type === "requirement") {
    const m = /^([A-Z]+-\d+|#\d+)\s+(.+)$/i.exec(mention.label.trim());
    if (m) return m[2].trim().slice(0, 8);
  }
  return mention.label.trim().slice(0, 12);
}

export function summarizeSessionTitle(input: {
  content: string;
  mentions?: SessionTitleMention[];
  skillId?: string;
  attachments?: ChatAttachmentMeta[];
}): string {
  const mentions = input.mentions ?? [];
  const attachments = input.attachments ?? [];
  const raw = (input.content || "").replace(/\s+/g, " ").trim();
  if (!raw) {
    if (attachments.length > 0) {
      const firstName = (attachments[0]?.filename || "").replace(/\.[^.]+$/, "").trim();
      return clampTitle(firstName ? `图片对话 · ${firstName}` : "图片对话", 18);
    }
    if (mentions[0]) return clampTitle(shortEntityLabel(mentions[0]), 13);
    return "新对话";
  }

  const slashMatch = /^\/([a-z0-9-]+)(?:\s+(.*))?$/i.exec(raw);
  const skillId = (input.skillId || slashMatch?.[1] || "").trim().toLowerCase();
  const bodyAfterSlash = slashMatch ? (slashMatch[2] || "").trim() : raw;
  const withoutMentions = stripMentionsFromText(bodyAfterSlash, mentions);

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

  const reqDraftMatch = /(?:录入|新建|创建|起草)需求[：:\s]*(.+)/.exec(withoutMentions);
  if (reqDraftMatch?.[1]) {
    const core = reqDraftMatch[1].split(/[，。,.\n；;]/)[0].trim();
    if (core) return clampTitle(core, 12);
  }

  if (/(生成|创建|新建).{0,6}(本地|虚拟)?\s*(workspace|工作台)/i.test(withoutMentions)) {
    const target = mentions[0] ? shortEntityLabel(mentions[0]) : "";
    return target ? clampTitle(`建工作台·${target}`, 14) : "创建Workspace";
  }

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

/** 结合首轮产出的结构化动作提案，进一步精准化会话标题（如「下周五排期」→「2026-12-25版本排期」）。 */
export function refineSessionTitleFromProposals(
  proposals: ChatActionProposal[],
  currentTitle: string,
): string | null {
  if (!proposals.length) return null;
  const flatItems: Array<{ intent: string; payload: Record<string, unknown>; title: string }> = [];
  for (const p of proposals) {
    if (p.intent === "task_plan" && Array.isArray(p.payload?.tasks)) {
      for (const task of p.payload.tasks as Array<Record<string, unknown>>) {
        flatItems.push({
          intent: String(task.intent || ""),
          payload:
            task.payload && typeof task.payload === "object"
              ? (task.payload as Record<string, unknown>)
              : {},
          title: String(task.title || ""),
        });
      }
    } else {
      flatItems.push({ intent: p.intent, payload: p.payload || {}, title: p.title });
    }
  }

  const schedule = flatItems.find((i) => i.intent === "schedule_requirement");
  if (schedule) {
    const date = String(schedule.payload.release_date || "").trim();
    if (date) {
      const candidate = clampTitle(`${date}版本排期`, 16);
      return candidate !== currentTitle ? candidate : null;
    }
  }

  const archive = flatItems.find((i) => i.intent === "archive_release");
  if (archive) {
    const target = String(
      archive.payload.release_name || archive.payload.release_date || "",
    ).trim();
    if (target) {
      const candidate = clampTitle(`${target}版本归档`, 16);
      return candidate !== currentTitle ? candidate : null;
    }
  }

  const dispatch = flatItems.find((i) => i.intent === "dispatch_workers");
  if (dispatch) {
    const slug = String(dispatch.payload.workspace_slug || "").trim();
    const cleanedDispatchTitle = String(dispatch.title || "")
      .replace(
        /^(?:启动多子\s*Agent\s*编排|编排\s*\d+\s*个子\s*Agent(?:\s*协同推进)?)[：:\s]*/i,
        "",
      )
      .replace(/[（(][^）)]*[）)]\s*$/g, "")
      .trim();
    if (cleanedDispatchTitle.length >= 2 && cleanedDispatchTitle !== slug) {
      const candidate = clampTitle(cleanedDispatchTitle, 14);
      return candidate !== currentTitle ? candidate : null;
    }
    if (slug && (!currentTitle || currentTitle === "新对话")) {
      const candidate = clampTitle(`${slug}编排`, 14);
      return candidate !== currentTitle ? candidate : null;
    }
  }

  return null;
}
