import fs from "node:fs";
import path from "node:path";
import { clientBackendFetch } from "../../../api-client.ts";
import {
  fetchAllApiPages,
  fetchTeamMembers,
  resolveOwnerSlug,
  type RepositoryDto,
  type RequirementDto,
  type WorkspaceDto,
} from "../../../agent-tool-helpers.ts";
import {
  collectWorkspaceGitSummary,
  tryGit,
  type ChatActionProposal,
  type ChatAgentStep,
} from "../../../runtime/index.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

type ActiveWatchBrief = {
  id: string;
  repo_alias: string;
  environment: string;
  overall_status: string;
  ci_status: string;
  deploy_status: string;
  commit_sha: string;
};

type RepoDtoWithPipeline = RepositoryDto & {
  pipeline_config?: {
    ci_project_key?: string;
    argocd_app_test?: string;
    argocd_app_staging?: string;
    wiki_url?: string;
  };
};

async function collectMountedGitSnapshot(dir: string, alias: string, compareBranch?: string) {
  if (!dir || !fs.existsSync(dir)) {
    return { branch: "", sha: "", changedFiles: [] as string[], riskFiles: [] as string[] };
  }
  const [shaOut, summary] = await Promise.all([
    tryGit(dir, ["rev-parse", "--short=7", "HEAD"]).catch(() => undefined),
    collectWorkspaceGitSummary(
      [{ alias, folderPath: dir, compareBranch: compareBranch || "production" }],
      "vs_base",
    ).catch(() => null),
  ]);
  const repo = summary?.repos[0];
  if (repo?.available) {
    const changedFiles = repo.files.map((f) => f.path).slice(0, 25);
    const riskFiles = repo.files
      .filter((f) => f.riskTags.includes("ddl_or_script"))
      .map((f) => `${alias}:${f.path}`);
    return {
      branch: repo.branch,
      sha: (shaOut || "").trim(),
      changedFiles,
      riskFiles,
    };
  }
  const [branchOut, diffOut] = await Promise.all([
    tryGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => undefined),
    tryGit(dir, ["diff", "--name-only", "HEAD~3..HEAD"]).catch(() => undefined),
  ]);
  return {
    branch: (branchOut || "").trim(),
    sha: (shaOut || "").trim(),
    changedFiles: (diffOut || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 15),
    riskFiles: [] as string[],
  };
}

export const handoffSkillHandler: RegisteredSkillHandler = {
  id: "handoff",
  async executeFromChat(ctx: SkillChatInvocation, _doc: LoadedSkillDocument) {
    const state = ctx.loadState();
    const currentMember = (state.team?.member || "").trim().toLowerCase();

    const stepStart = Date.now();
    const stepBase: ChatAgentStep = {
      id: "step-handoff-collect",
      kind: "tool",
      title: "采集交付上下文（成员、需求、本机 Git 与部署状态）",
      subtitle: "Agent Handoff",
      tool_name: "collect_handoff_context",
      duration_ms: 0,
      status: "running",
      summary: "正在汇总上游需求、Workspace 改动与活跃 test 部署追踪…",
      detail: "",
    };
    ctx.emitStep.start(stepBase);

    const [members, requirements, workspaces, repositories, watchesRes] = await Promise.all([
      fetchTeamMembers(ctx.apiOrigin),
      fetchAllApiPages<RequirementDto>(ctx.apiOrigin, "/api/requirements"),
      fetchAllApiPages<WorkspaceDto>(ctx.apiOrigin, "/api/workspaces"),
      fetchAllApiPages<RepoDtoWithPipeline>(ctx.apiOrigin, "/api/repositories"),
      clientBackendFetch(ctx.apiOrigin, "/api/pipelines/watches?page=1&page_size=20")
        .then((res) => (res.ok ? res.json() : { items: [] }))
        .catch(() => ({ items: [] })),
    ]);

    const watches = Array.isArray((watchesRes as { items?: unknown[] }).items)
      ? ((watchesRes as { items: ActiveWatchBrief[] }).items ?? [])
      : [];

    const memberMention = ctx.mentions.find((m) => m.type === "member");
    const reqMention = ctx.mentions.find((m) => m.type === "requirement");
    const wsMention = ctx.mentions.find((m) => m.type === "workspace");

    let toSlug = memberMention?.id?.trim().toLowerCase() || "";
    if (!toSlug) {
      const cleanedMsg = ctx.userMessage.replace(/^\/handoff\b\s*/i, "").trim();
      for (const m of members) {
        if (m.slug === currentMember) continue;
        const terms = [m.slug, m.display_name, ...(m.aliases ?? [])].filter(Boolean);
        if (terms.some((t) => cleanedMsg.toLowerCase().includes(t.toLowerCase()))) {
          toSlug = m.slug;
          break;
        }
      }
      if (!toSlug) {
        const firstTeammate = members.find((m) => m.slug !== currentMember);
        toSlug = firstTeammate?.slug || "";
      }
    } else {
      toSlug = resolveOwnerSlug(members, toSlug);
    }

    const reqById = new Map(requirements.map((r) => [r.id, r]));
    const repoById = new Map(repositories.map((r) => [r.id, r]));
    let selectedWs = wsMention ? workspaces.find((w) => w.id === wsMention.id) : undefined;
    let selectedReq = reqMention ? reqById.get(reqMention.id) : undefined;
    if (!selectedWs && selectedReq) {
      selectedWs = workspaces.find((w) => !w.archived_at && w.requirement_id === selectedReq!.id);
    }
    if (!selectedReq && selectedWs?.requirement_id) {
      selectedReq = reqById.get(selectedWs.requirement_id);
    }
    if (!selectedWs && currentMember) {
      selectedWs = workspaces.find(
        (w) => !w.archived_at && (w.owner || "").toLowerCase() === currentMember,
      );
      if (selectedWs?.requirement_id && !selectedReq) {
        selectedReq = reqById.get(selectedWs.requirement_id);
      }
    }

    const mountedInfo = selectedWs ? state.mounts[selectedWs.id] : undefined;
    const repoRefs: Array<{
      alias: string;
      branch: string;
      target_branch: string;
      commit_sha: string;
      changed_files: string[];
      api_contracts: string[];
    }> = [];
    const wikiLinks: Array<{ title: string; url: string }> = [];

    const riskHighlights: string[] = [];
    for (const mount of selectedWs?.repositories ?? []) {
      const repo = repoById.get(mount.repository_id);
      const alias = repo?.alias || mount.repository_id;
      const folder =
        mountedInfo?.repositoryFolders?.[mount.repository_id] ||
        (mountedInfo?.directory ? path.join(mountedInfo.directory, alias) : "");
      const gitSnap = await collectMountedGitSnapshot(folder, alias, repo?.commit_compare_branch);
      riskHighlights.push(...gitSnap.riskFiles);
      repoRefs.push({
        alias,
        branch: gitSnap.branch || mount.branch || "",
        target_branch: "test",
        commit_sha: gitSnap.sha,
        changed_files: gitSnap.changedFiles,
        api_contracts: [],
      });
      if (repo?.pipeline_config?.wiki_url) {
        wikiLinks.push({
          title: `${alias} 文档 / Wiki`,
          url: repo.pipeline_config.wiki_url,
        });
      }
    }

    const repoAliasSet = new Set(repoRefs.map((r) => r.alias.toLowerCase()));
    const matchedWatch =
      watches.find(
        (w) =>
          (selectedWs &&
            w.overall_status === "watching" &&
            repoAliasSet.has(w.repo_alias.toLowerCase())) ||
          repoAliasSet.has(w.repo_alias.toLowerCase()),
      ) ?? watches.find((w) => w.overall_status === "watching");

    const toDisplay =
      members.find((m) => m.slug === toSlug)?.display_name || toSlug || "待选择队友";
    const defaultTitle = selectedReq
      ? `${selectedReq.key} ${selectedReq.title} · 上游完成交付`
      : selectedWs
        ? `${selectedWs.description || selectedWs.slug} · 上游完成交付`
        : "跨成员协作交付单";
    const userNote = ctx.userMessage
      .replace(/^\/handoff\b\s*/i, "")
      .replace(/@[^\s]+/g, "")
      .trim();
    const summaryParts: string[] = [];
    if (userNote) summaryParts.push(userNote);
    if (selectedReq) {
      summaryParts.push(`关联需求：\`${selectedReq.key}\` ${selectedReq.title}`);
    }
    if (repoRefs.length > 0) {
      summaryParts.push(
        `涉及仓库：${repoRefs
          .map(
            (r) =>
              `\`${r.alias}\`（分支 \`${r.branch || "-"}\`${r.commit_sha ? ` · ${r.commit_sha}` : ""}）`,
          )
          .join("、")}`,
      );
    }
    if (riskHighlights.length > 0) {
      summaryParts.push(
        `DDL/脚本变更提醒：${riskHighlights
          .slice(0, 8)
          .map((item) => `\`${item}\``)
          .join("、")}`,
      );
    }
    const checklist = (selectedReq?.acceptance_items ?? [])
      .slice(0, 6)
      .map((item) => ({ text: item.content, done: Boolean(item.checked_at) }));

    ctx.emitStep.done({
      ...stepBase,
      duration_ms: Math.max(1, Date.now() - stepStart),
      status: "completed",
      summary: `已整理向 ${toDisplay} 的交付草稿（${repoRefs.length} 个仓库${matchedWatch ? ` · 关联部署追踪 ${matchedWatch.repo_alias}` : ""}）`,
      detail: JSON.stringify(
        {
          toMember: toSlug,
          requirement: selectedReq?.key || null,
          workspace: selectedWs?.slug || null,
          repositories: repoRefs.map((r) => r.alias),
          matchedWatch: matchedWatch?.id || null,
        },
        null,
        2,
      ),
    });

    const md = [
      `已自动采集本机改动与关联上下文，准备向 **${toDisplay}** 发送结构化 Agent 交付单。请在下方卡片核对交付说明、接口契约与通知方式后确认发送：`,
      ...(matchedWatch && matchedWatch.overall_status === "watching"
        ? [
            "",
            `> 检测到 \`${matchedWatch.repo_alias}\` (${matchedWatch.environment}) 正在构建部署中，可勾选「等待部署成功后自动解锁交付」，待 \`test\` 就绪后自动通知对方签收。`,
          ]
        : []),
    ].join("\n");

    const proposal: ChatActionProposal = {
      intent: "create_handoff",
      title: `向 ${toDisplay} 交付：${defaultTitle}`,
      payload: {
        to_member: toSlug,
        title: defaultTitle,
        summary_md: summaryParts.join("\n"),
        requirement_id: selectedReq?.id ?? null,
        source_workspace_id: selectedWs?.id ?? null,
        deploy_watch_id: matchedWatch?.id ?? null,
        wait_for_deploy: Boolean(matchedWatch && matchedWatch.overall_status === "watching"),
        notify_group: true,
        payload: {
          repositories: repoRefs,
          wiki_links: wikiLinks,
          checklist,
          downstream_prompt: `请基于上游交付的 ${repoRefs.map((r) => r.alias).join(" / ") || "改动"} 契约与说明推进联调与下游开发。`,
        },
      },
      preview: {
        from_member: currentMember,
        to_member: toSlug,
        to_display_name: toDisplay,
        requirement_key: selectedReq?.key || "",
        workspace_slug: selectedWs?.slug || "",
        matched_watch: matchedWatch ?? null,
        members: members.map((m) => ({
          slug: m.slug,
          display_name: m.display_name,
        })),
      },
    };

    ctx.onTextDelta?.(md);
    ctx.emitProposal(proposal);
    return { markdown: md, proposals: [proposal], usageTokens: 0 };
  },
};
