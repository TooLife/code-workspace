import fs from "node:fs";
import path from "node:path";
import type { AgentSessionDigest } from "../agent-sessions/digest.ts";
import type { PredevAnalysisStructured, PredevCollisionWarning } from "./predev-analysis.ts";

export const HANDOFF_BRIEF_FILENAME = ".cwm-handoff.md";

export type HandoffRepoContext = {
  alias: string;
  branch: string;
  compareBranch?: string;
  mode?: string;
  subpath?: string;
  domain?: string;
  role?: string;
  summary?: string;
  techStack?: string[];
  strongHints?: string[];
};

export type HandoffRequirementContext = {
  key: string;
  title: string;
  contentMd?: string;
  acceptanceItems?: Array<{ content: string; checked?: boolean }>;
  releaseName?: string;
  releaseDate?: string | null;
  predevAnalysis?: PredevAnalysisStructured | null;
  predevAnalysisMd?: string;
  predevAnalysisUpdatedAt?: string | null;
  liveCollisions?: PredevCollisionWarning[];
};

export type UpstreamAgentHandoff = {
  id: string;
  title: string;
  fromMember: string;
  fromDisplayName: string;
  status: string;
  summaryMd: string;
  repositories?: Array<{
    alias: string;
    branch?: string;
    targetBranch?: string;
    commitSha?: string;
    changedFiles?: string[];
    apiContracts?: string[];
  }>;
  wikiLinks?: Array<{ title?: string; url: string }>;
  checklist?: Array<{ text: string; done?: boolean }>;
  downstreamPrompt?: string;
  deployStatusSummary?: string;
  createdAt?: string;
};

export type AdoptedPlanBrief = {
  title: string;
  relPath: string;
  excerpt?: string;
};

export type WorkspaceHandoffInput = {
  workspaceSlug: string;
  workspaceDescription?: string;
  workspaceDirectory: string;
  requirement?: HandoffRequirementContext | null;
  repositories: HandoffRepoContext[];
  sessionDigests?: AgentSessionDigest[];
  upstreamHandoffs?: UpstreamAgentHandoff[];
  adoptedPlan?: AdoptedPlanBrief | null;
  customNote?: string;
  generatedAt?: string;
};

export type WorkspaceHandoffResult = {
  path: string;
  filename: string;
  markdown: string;
  launchPrompt: string;
  updatedAt: string;
};

/**
 * Renders a structured, self-contained Markdown task handoff brief for external Coding Agents
 * (Cursor / Claude Code / Codex / OpenCode / Grok Build / Antigravity).
 */
export function buildWorkspaceHandoffBrief(input: WorkspaceHandoffInput): {
  markdown: string;
  launchPrompt: string;
  updatedAt: string;
} {
  const updatedAt = input.generatedAt || new Date().toISOString();
  const title = input.requirement
    ? `${input.requirement.key} ${input.requirement.title}`
    : input.workspaceDescription || input.workspaceSlug;

  const lines: string[] = [
    `# 研发上下文交接简报：${title}`,
    "",
    `> 由 Code Workspace Manager 自动生成于 \`${updatedAt}\`，供本机 Coding Agent 直接读取开局上下文。`,
    "",
    "## Workspace 基本信息",
    "",
    `- **Workspace**: \`${input.workspaceSlug}\`${input.workspaceDescription ? `（${input.workspaceDescription}）` : ""}`,
    `- **本机目录**: \`${input.workspaceDirectory}\``,
  ];

  if (input.requirement?.releaseName || input.requirement?.releaseDate) {
    lines.push(
      `- **排期版本**: ${[input.requirement.releaseName, input.requirement.releaseDate].filter(Boolean).join(" · ")}`,
    );
  }

  if (input.repositories.length > 0) {
    lines.push("", "## 挂载仓库与业务画像", "");
    for (const repo of input.repositories) {
      const branchLabel = repo.branch || "(未指定分支)";
      const baseLabel = repo.compareBranch ? ` · 基线 \`${repo.compareBranch}\`` : "";
      const subpathLabel = repo.subpath ? ` · 子目录 \`${repo.subpath}\`` : "";
      const domainLabel = [repo.domain, repo.role].filter(Boolean).join(" / ");
      lines.push(`### \`${repo.alias}\`（分支 \`${branchLabel}\`${baseLabel}${subpathLabel}）`);
      if (domainLabel) lines.push(`- **定位**: ${domainLabel}`);
      if (repo.techStack?.length) lines.push(`- **技术栈**: ${repo.techStack.join("、")}`);
      if (repo.summary) lines.push(`- **仓库画像**: ${repo.summary}`);
      if (repo.strongHints?.length) {
        lines.push(`- **关键业务词**: ${repo.strongHints.slice(0, 10).join("、")}`);
      }
      lines.push("");
    }
  }

  if (input.requirement) {
    lines.push("## 需求目标与正文", "");
    lines.push(`- **需求编号**: \`${input.requirement.key}\``);
    lines.push(`- **需求标题**: ${input.requirement.title}`);
    if (input.requirement.contentMd?.trim()) {
      lines.push("", input.requirement.contentMd.trim().slice(0, 4000));
    }
    const items = input.requirement.acceptanceItems ?? [];
    if (items.length > 0) {
      const done = items.filter((item) => item.checked).length;
      lines.push("", `## 验收项清单（已完成 ${done}/${items.length}）`, "");
      for (const item of items) {
        lines.push(`- [${item.checked ? "x" : " "}] ${item.content}`);
      }
    }
    lines.push("");
  }

  const predev = input.requirement?.predevAnalysis ?? null;
  const predevMd = (input.requirement?.predevAnalysisMd || "").trim();
  const mergedCollisions: PredevCollisionWarning[] = [];
  const seenCollisionIds = new Set<string>();
  for (const item of [
    ...(input.requirement?.liveCollisions ?? []),
    ...(predev?.collision_warnings ?? []),
  ]) {
    const key = item.requirement_id || item.requirement_key;
    if (!key || seenCollisionIds.has(key)) continue;
    seenCollisionIds.add(key);
    mergedCollisions.push(item);
  }

  const hasPredevBlock = Boolean(predev || predevMd || mergedCollisions.length > 0);
  if (hasPredevBlock) {
    lines.push("## 前置研发分析与碰撞锚点", "");
    if (input.requirement?.predevAnalysisUpdatedAt) {
      lines.push(`- **最近预研更新**: \`${input.requirement.predevAnalysisUpdatedAt}\``);
    }
    if (predev) {
      const modeText = predev.mode === "anchored" ? "锚定指定多仓深挖" : "全库画像发现";
      lines.push(`- **分析模式**: ${modeText}`);
      if (predev.impacted_repos.length > 0) {
        lines.push(
          `- **确认受影响仓库**: ${predev.impacted_repos.map((r) => `\`${r}\``).join("、")}`,
        );
      }
      if (predev.suggested_extra_repos.length > 0) {
        lines.push(
          `- **疑似漏选上下游仓（注意核查）**: ${predev.suggested_extra_repos
            .slice(0, 6)
            .map((r) => `\`${r.alias}\`（${r.reason}）`)
            .join("；")}`,
        );
      }
      if (predev.code_anchors.length > 0) {
        lines.push("", "### 核心代码入口坐标（实读核验，建议直接优先读取）", "");
        for (const anchor of predev.code_anchors.slice(0, 16)) {
          lines.push(`- \`${anchor}\``);
        }
      }
      if (predev.contracts_and_order.length > 0) {
        lines.push("", "### 跨仓契约与建议开发顺序", "");
        for (const item of predev.contracts_and_order.slice(0, 8)) {
          lines.push(`- ${item}`);
        }
      }
      if (predev.clarification_questions.length > 0) {
        lines.push("", "### 需求歧义与待确认边界", "");
        for (const q of predev.clarification_questions.slice(0, 8)) {
          lines.push(`- ${q}`);
        }
      }
      if (predev.risk_alerts.length > 0) {
        lines.push("", "### 数据模型与高风险变更提醒", "");
        for (const risk of predev.risk_alerts.slice(0, 8)) {
          lines.push(`- ${risk}`);
        }
      }
    } else if (predevMd) {
      lines.push("", predevMd.slice(0, 1800));
    }

    if (mergedCollisions.length > 0) {
      lines.push("", "### 同仓并行活跃需求碰撞预警", "");
      for (const col of mergedCollisions.slice(0, 6)) {
        const relTag = col.release_name ? ` · 排期 ${col.release_name}` : " · 待排期";
        const overlapTag =
          col.overlapping_code_anchors && col.overlapping_code_anchors.length > 0
            ? ` · 预测重叠文件：${col.overlapping_code_anchors
                .slice(0, 4)
                .map((a) => `\`${a}\``)
                .join("、")}`
            : "";
        lines.push(
          `- **${col.requirement_key} ${col.requirement_title}**（共享仓库：${col.shared_repository_aliases
            .map((r) => `\`${r}\``)
            .join("、")}${relTag}${overlapTag}）`,
        );
      }
    }
    lines.push("");
  }

  if (input.adoptedPlan?.title) {
    lines.push("## 已采纳实施计划", "");
    lines.push(`- **方案标题**：${input.adoptedPlan.title}`);
    if (input.adoptedPlan.relPath) {
      lines.push(`- **方案文件**：\`${input.adoptedPlan.relPath}\`（优先先读此方案再动手）`);
    }
    if (input.adoptedPlan.excerpt?.trim()) {
      lines.push("", input.adoptedPlan.excerpt.trim().slice(0, 1800));
    }
    lines.push("");
  }

  if (input.customNote?.trim()) {
    lines.push(
      "## 本次交接补充说明 / 链路分析锚点",
      "",
      input.customNote.trim().slice(0, 3000),
      "",
    );
  }

  const activeDigests = (input.sessionDigests ?? []).filter(
    (d) => d.latestAssistantSummary || d.touchedFiles.length || d.pendingOrBlocked,
  );
  if (activeDigests.length > 0) {
    lines.push("## 已有 Coding Agent 会话进度参考", "");
    for (const digest of activeDigests.slice(0, 5)) {
      lines.push(
        `- **${digest.tool}** · ${digest.title || digest.id}（状态：${digest.status} · 更新：${digest.updatedAt}）`,
      );
      if (digest.latestAssistantSummary) {
        lines.push(`  - 最新进展：${digest.latestAssistantSummary.slice(0, 260)}`);
      }
      if (digest.touchedFiles.length > 0) {
        lines.push(
          `  - 涉及文件：${digest.touchedFiles
            .slice(0, 8)
            .map((f) => `\`${f}\``)
            .join("、")}`,
        );
      }
      if (digest.pendingOrBlocked) {
        lines.push(`  - 阻塞/提示：${digest.pendingOrBlocked}`);
      }
    }
    lines.push("");
  }

  const upstreamList = input.upstreamHandoffs ?? [];
  if (upstreamList.length > 0) {
    lines.push("## 上游队友 Agent 交付上下文", "");
    for (const item of upstreamList.slice(0, 5)) {
      const sender = item.fromDisplayName
        ? `${item.fromDisplayName} (${item.fromMember})`
        : item.fromMember || "上游成员";
      lines.push(`### ${item.title}（来自 ${sender} · 状态：${item.status}）`, "");
      if (item.deployStatusSummary) {
        lines.push(`- **环境部署状态**：${item.deployStatusSummary}`);
      }
      if (item.summaryMd.trim()) {
        lines.push("", item.summaryMd.trim().slice(0, 3000), "");
      }
      if (item.repositories?.length) {
        lines.push("- **上游涉及仓库与改动**：");
        for (const repo of item.repositories) {
          const branchInfo = [
            repo.branch ? `分支 \`${repo.branch}\`` : "",
            repo.targetBranch ? `已合入 \`${repo.targetBranch}\`` : "",
            repo.commitSha ? `提交 \`${repo.commitSha.slice(0, 7)}\`` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          lines.push(`  - \`${repo.alias}\`${branchInfo ? `（${branchInfo}）` : ""}`);
          if (repo.apiContracts?.length) {
            lines.push(`    - 接口契约：${repo.apiContracts.map((c) => `\`${c}\``).join("、")}`);
          }
          if (repo.changedFiles?.length) {
            lines.push(
              `    - 改动文件：${repo.changedFiles
                .slice(0, 10)
                .map((f) => `\`${f}\``)
                .join("、")}`,
            );
          }
        }
      }
      if (item.wikiLinks?.length) {
        lines.push("- **关联 Wiki / 文档**：");
        for (const link of item.wikiLinks) {
          lines.push(`  - [${link.title || link.url}](${link.url})`);
        }
      }
      if (item.checklist?.length) {
        lines.push("- **上游交接核对清单**：");
        for (const chk of item.checklist) {
          lines.push(`  - [${chk.done ? "x" : " "}] ${chk.text}`);
        }
      }
      if (item.downstreamPrompt?.trim()) {
        lines.push("", `> **给下游 Agent 的接力指引**：${item.downstreamPrompt.trim()}`, "");
      }
      lines.push("");
    }
  }

  lines.push(
    "## 协作约定",
    "",
    "1. 请先阅读本文件与各仓库现有代码，确认修改范围与验收项逐条覆盖。",
    "2. 不要直接修改本文件所在容器目录下的其他无关仓库。",
    "3. 完成改动并自测后，可在 Code Workspace Manager 对话页核查本机 Git 改动与验收项进度，或对所属版本运行 `/staging-review`。",
    "",
  );

  const markdown = lines.join("\n").trim() + "\n";
  const hasUpstream = upstreamList.length > 0;
  const launchPrompt = hasUpstream
    ? `请先阅读当前工作目录根下的 ${HANDOFF_BRIEF_FILENAME}，优先核对「上游队友 Agent 交付上下文」中的接口契约、分支改动、Wiki 与 test 环境状态，再结合需求正文与验收项推进「${title}」。`
    : hasPredevBlock
      ? `请先阅读当前工作目录根下的 ${HANDOFF_BRIEF_FILENAME}，优先按其中的前置代码入口坐标、跨仓契约与碰撞提醒，结合需求正文与验收项推进「${title}」。`
      : `请先阅读当前工作目录根下的 ${HANDOFF_BRIEF_FILENAME}，结合其中的需求正文、验收项与仓库画像继续推进「${title}」。`;
  return { markdown, launchPrompt, updatedAt };
}

/**
 * Writes `.cwm-handoff.md` inside the local Workspace container directory (outside individual
 * Git worktrees so repository `git status` stays clean).
 */
export function writeWorkspaceHandoffBrief(
  workspaceDirectory: string,
  input: Omit<WorkspaceHandoffInput, "workspaceDirectory">,
): WorkspaceHandoffResult {
  if (
    !workspaceDirectory ||
    !path.isAbsolute(workspaceDirectory) ||
    !fs.existsSync(workspaceDirectory)
  ) {
    throw new Error("Workspace 本机目录不存在，请先挂载到本机后再生成交接简报");
  }
  const built = buildWorkspaceHandoffBrief({
    ...input,
    workspaceDirectory,
  });
  const targetFile = path.join(workspaceDirectory, HANDOFF_BRIEF_FILENAME);
  fs.writeFileSync(targetFile, built.markdown, "utf8");
  return {
    path: targetFile,
    filename: HANDOFF_BRIEF_FILENAME,
    markdown: built.markdown,
    launchPrompt: built.launchPrompt,
    updatedAt: built.updatedAt,
  };
}
