import {
  fetchAllApiPages,
  fetchTeamMembers,
  type MemberDto,
  type ReleaseDto,
  type RepositoryDto,
  type RequirementDto,
  type WorkspaceDto,
} from "../../../agent-tool-helpers.ts";
import type { ChatAgentStep } from "../../../runtime/index.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

type RepoTouchEntry = {
  owner: string;
  workspaceSlug: string;
  reqKey: string;
  reqTitle: string;
  branch: string;
};

type RepoCollision = {
  repoAlias: string;
  owners: string[];
  entries: RepoTouchEntry[];
};

function formatOwnerLabel(
  slug: string,
  membersBySlug: Map<string, MemberDto>,
  currentMember: string,
) {
  if (!slug) return "未分配";
  const display = membersBySlug.get(slug)?.display_name || slug;
  const selfMark = currentMember && slug === currentMember ? "（我）" : "";
  return `${display}${selfMark}`;
}

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

export const teamSyncSkillHandler: RegisteredSkillHandler = {
  id: "team-sync",
  async executeFromChat(ctx: SkillChatInvocation, _doc: LoadedSkillDocument) {
    const state = ctx.loadState();
    const currentMember = (state.team?.member || "").trim().toLowerCase();

    const mentionedMembers = new Set(
      ctx.mentions
        .filter((item) => item.type === "member")
        .map((item) => item.id.trim().toLowerCase())
        .filter(Boolean),
    );
    const mentionedReleaseIds = new Set(
      ctx.mentions
        .filter((item) => item.type === "release")
        .map((item) => item.id.trim())
        .filter(Boolean),
    );

    const stepFetchStart = Date.now();
    const stepFetchBase: ChatAgentStep = {
      id: "step-team-sync-fetch",
      kind: "tool",
      title: "拉取团队成员、需求、版本与工作台快照",
      subtitle: "Team Sync",
      tool_name: "fetch_team_snapshot",
      duration_ms: 0,
      status: "running",
      summary: "正在并发查询共享服务端的团队实时状态…",
      detail: "",
    };
    ctx.emitStep.start(stepFetchBase);

    const [members, allRequirements, allReleases, allWorkspaces, allRepositories] =
      await Promise.all([
        fetchTeamMembers(ctx.apiOrigin),
        fetchAllApiPages<RequirementDto>(ctx.apiOrigin, "/api/requirements"),
        fetchAllApiPages<ReleaseDto>(ctx.apiOrigin, "/api/releases"),
        fetchAllApiPages<WorkspaceDto>(ctx.apiOrigin, "/api/workspaces"),
        fetchAllApiPages<RepositoryDto>(ctx.apiOrigin, "/api/repositories"),
      ]);

    ctx.emitStep.done({
      ...stepFetchBase,
      duration_ms: Math.max(1, Date.now() - stepFetchStart),
      status: "completed",
      summary: `已拉取 ${members.length} 位成员、${allRequirements.length} 条需求、${allReleases.length} 个版本、${allWorkspaces.length} 个 Workspace`,
      detail: JSON.stringify(
        {
          membersCount: members.length,
          requirementsCount: allRequirements.length,
          releasesCount: allReleases.length,
          workspacesCount: allWorkspaces.length,
          repositoriesCount: allRepositories.length,
          focusMembers: [...mentionedMembers],
          focusReleases: [...mentionedReleaseIds],
        },
        null,
        2,
      ),
    });

    const stepAnalyzeStart = Date.now();
    const stepAnalyzeBase: ChatAgentStep = {
      id: "step-team-sync-analyze",
      kind: "tool",
      title: "分析跨人同仓碰撞与版本分工",
      subtitle: "Collision Radar",
      tool_name: "analyze_repo_collisions",
      duration_ms: 0,
      status: "running",
      summary: "正在交叉比对活跃 Workspace 挂载的仓库与发布排期…",
      detail: "",
    };
    ctx.emitStep.start(stepAnalyzeBase);

    const archivedReleases = allReleases.filter((item) => Boolean(item.archived_at));
    const archivedReqIds = new Set(archivedReleases.flatMap((rel) => rel.requirement_ids ?? []));
    const activeReleases = allReleases
      .filter((item) => !item.archived_at)
      .sort((a, b) => {
        if (a.release_date && b.release_date) return a.release_date.localeCompare(b.release_date);
        if (a.release_date) return -1;
        if (b.release_date) return 1;
        return a.name.localeCompare(b.name);
      });
    const focusedReleases =
      mentionedReleaseIds.size > 0
        ? activeReleases.filter((rel) => mentionedReleaseIds.has(rel.id))
        : activeReleases;
    const focusedReleaseReqIds =
      mentionedReleaseIds.size > 0
        ? new Set(focusedReleases.flatMap((rel) => rel.requirement_ids ?? []))
        : null;

    const activeRequirements = allRequirements.filter(
      (req) => !req.cancelled_at && !archivedReqIds.has(req.id),
    );
    const reqById = new Map(activeRequirements.map((req) => [req.id, req]));
    const activeWorkspaces = allWorkspaces.filter(
      (ws) => !ws.archived_at && (!ws.requirement_id || reqById.has(ws.requirement_id)),
    );
    const repoById = new Map(allRepositories.map((repo) => [repo.id, repo]));
    const membersBySlug = new Map(members.map((member) => [member.slug, member]));

    const reqToRelease = new Map<string, ReleaseDto>();
    for (const rel of activeReleases) {
      for (const reqId of rel.requirement_ids ?? []) {
        if (!reqToRelease.has(reqId)) reqToRelease.set(reqId, rel);
      }
    }

    const repoTouches = new Map<string, RepoTouchEntry[]>();
    for (const ws of activeWorkspaces) {
      if (
        focusedReleaseReqIds &&
        (!ws.requirement_id || !focusedReleaseReqIds.has(ws.requirement_id))
      ) {
        continue;
      }
      const linkedReq = ws.requirement_id ? reqById.get(ws.requirement_id) : undefined;
      const owner = (ws.owner || linkedReq?.owner || "").trim().toLowerCase();
      if (!owner) continue;
      for (const mount of ws.repositories ?? []) {
        const repoAlias = repoById.get(mount.repository_id)?.alias || mount.repository_id;
        const list = repoTouches.get(repoAlias) ?? [];
        list.push({
          owner,
          workspaceSlug: ws.slug,
          reqKey: linkedReq?.key || "",
          reqTitle: linkedReq?.title || ws.description || "",
          branch: mount.branch || "",
        });
        repoTouches.set(repoAlias, list);
      }
    }

    const collisions: RepoCollision[] = [];
    for (const [repoAlias, entries] of repoTouches.entries()) {
      const owners = [...new Set(entries.map((item) => item.owner))].sort();
      if (owners.length < 2) continue;
      if (mentionedMembers.size > 0 && !owners.some((owner) => mentionedMembers.has(owner))) {
        continue;
      }
      collisions.push({ repoAlias, owners, entries });
    }
    collisions.sort(
      (a, b) => b.owners.length - a.owners.length || a.repoAlias.localeCompare(b.repoAlias),
    );

    const scopedRequirements = activeRequirements.filter((req) => {
      if (focusedReleaseReqIds && !focusedReleaseReqIds.has(req.id)) return false;
      if (mentionedMembers.size > 0) {
        const owner = (req.owner || "").trim().toLowerCase();
        return mentionedMembers.has(owner);
      }
      return true;
    });
    const scopedWorkspaces = activeWorkspaces.filter((ws) => {
      if (
        focusedReleaseReqIds &&
        (!ws.requirement_id || !focusedReleaseReqIds.has(ws.requirement_id))
      ) {
        return false;
      }
      if (mentionedMembers.size > 0) {
        const owner = (ws.owner || "").trim().toLowerCase();
        return mentionedMembers.has(owner);
      }
      return true;
    });

    const ownerOrder = new Set<string>();
    if (mentionedMembers.size > 0) {
      for (const slug of mentionedMembers) ownerOrder.add(slug);
    } else {
      if (currentMember) ownerOrder.add(currentMember);
      for (const member of members) ownerOrder.add(member.slug);
      for (const req of scopedRequirements) {
        const owner = (req.owner || "").trim().toLowerCase();
        if (owner) ownerOrder.add(owner);
      }
      for (const ws of scopedWorkspaces) {
        const owner = (ws.owner || "").trim().toLowerCase();
        if (owner) ownerOrder.add(owner);
      }
    }

    const unownedReqs = scopedRequirements.filter((req) => !(req.owner || "").trim());
    const unscheduledMyReqs = currentMember
      ? activeRequirements.filter(
          (req) =>
            (req.owner || "").trim().toLowerCase() === currentMember && !reqToRelease.has(req.id),
        )
      : [];

    ctx.emitStep.done({
      ...stepAnalyzeBase,
      duration_ms: Math.max(1, Date.now() - stepAnalyzeStart),
      status: "completed",
      summary:
        collisions.length > 0
          ? `检测到 ${collisions.length} 个跨成员并行仓库碰撞，活跃需求 ${scopedRequirements.length} 条`
          : `未发现跨成员同仓碰撞，活跃需求 ${scopedRequirements.length} 条`,
      detail: JSON.stringify(
        {
          activeRequirements: scopedRequirements.length,
          activeWorkspaces: scopedWorkspaces.length,
          activeReleases: focusedReleases.length,
          collisions: collisions.map((item) => ({
            repo: item.repoAlias,
            owners: item.owners,
          })),
        },
        null,
        2,
      ),
    });

    const focusTags: string[] = [];
    if (mentionedMembers.size > 0) {
      focusTags.push(
        `聚焦成员：${[...mentionedMembers]
          .map((slug) => formatOwnerLabel(slug, membersBySlug, currentMember))
          .join("、")}`,
      );
    }
    if (mentionedReleaseIds.size > 0) {
      focusTags.push(
        `聚焦版本：${focusedReleases.map((rel) => rel.name).join("、") || "指定版本"}`,
      );
    }

    const lines: string[] = [
      `### 团队态势与跨人碰撞简报${focusTags.length ? `（${focusTags.join(" · ")}）` : ""}`,
      "",
      `- **活跃总览**：${ownerOrder.size} 位成员 · **${scopedRequirements.length}** 条活跃需求 · **${scopedWorkspaces.length}** 个活跃工作台 · **${focusedReleases.length}** 个进行中版本${
        unownedReqs.length > 0 ? ` · ${unownedReqs.length} 条未分配需求` : ""
      }`,
      "",
      "#### 1. 成员活跃总表",
      "",
    ];

    if (ownerOrder.size === 0) {
      lines.push(
        "当前尚无已登记成员记录。可以输入 `/config-user` 配置当前电脑的成员身份，或让队友接入共享服务端。",
      );
    } else {
      lines.push("| 成员 | 活跃需求 | 活跃工作台 | 涉及版本 | 代表事项 |");
      lines.push("| --- | ---: | ---: | --- | --- |");
      for (const slug of ownerOrder) {
        const reqs = scopedRequirements.filter((item) => (item.owner || "").toLowerCase() === slug);
        const wss = scopedWorkspaces.filter((item) => (item.owner || "").toLowerCase() === slug);
        const relNames = [
          ...new Set(
            reqs
              .map((item) => reqToRelease.get(item.id)?.name)
              .filter((name): name is string => Boolean(name)),
          ),
        ];
        const sample =
          reqs
            .slice(0, 2)
            .map((item) => `\`${item.key}\` ${item.title}`)
            .join("；") ||
          wss
            .slice(0, 2)
            .map((item) => `\`${item.slug}\``)
            .join("；") ||
          "—";
        const more = reqs.length > 2 ? ` 等 ${reqs.length} 项` : "";
        lines.push(
          `| ${escapeTableCell(formatOwnerLabel(slug, membersBySlug, currentMember))} | ${reqs.length} | ${wss.length} | ${escapeTableCell(relNames.join("、") || "待排期")} | ${escapeTableCell(sample + more)} |`,
        );
      }
      if (unownedReqs.length > 0 && mentionedMembers.size === 0) {
        const sample = unownedReqs
          .slice(0, 2)
          .map((item) => `\`${item.key}\` ${item.title}`)
          .join("；");
        lines.push(
          `| 未分配（无主） | ${unownedReqs.length} | ${scopedWorkspaces.filter((w) => !(w.owner || "").trim()).length} | — | ${escapeTableCell(sample)} |`,
        );
      }
    }

    lines.push("", "#### 2. 跨人同仓碰撞雷达", "");
    if (collisions.length === 0) {
      lines.push("当前未发现两位及以上成员同时修改同一仓库的碰撞风险。");
    } else {
      for (const item of collisions) {
        const ownerLabels = item.owners
          .map((slug) => formatOwnerLabel(slug, membersBySlug, currentMember))
          .join(" × ");
        lines.push(`- **\`${item.repoAlias}\`**（${ownerLabels}）`);
        for (const entry of item.entries) {
          const reqPart = entry.reqKey ? `\`${entry.reqKey}\` ${entry.reqTitle}` : entry.reqTitle;
          const branchPart = entry.branch ? ` · 分支 \`${entry.branch}\`` : "";
          lines.push(
            `  - ${formatOwnerLabel(entry.owner, membersBySlug, currentMember)}：${reqPart || entry.workspaceSlug}（工作台 \`${entry.workspaceSlug}\`${branchPart}）`,
          );
        }
      }
    }

    lines.push("", "#### 3. 近期发布版本分工", "");
    const shownReleases = focusedReleases.slice(0, 4);
    if (shownReleases.length === 0) {
      lines.push("当前暂无进行中的发布版本。");
    } else {
      for (const rel of shownReleases) {
        const relReqs = (rel.requirement_ids ?? [])
          .map((id) => reqById.get(id))
          .filter((req): req is RequirementDto => Boolean(req));
        const byOwner = new Map<string, RequirementDto[]>();
        for (const req of relReqs) {
          const owner = (req.owner || "").trim().toLowerCase();
          const list = byOwner.get(owner) ?? [];
          list.push(req);
          byOwner.set(owner, list);
        }
        const dateLabel = rel.release_date ? `（${rel.release_date}）` : "（待定日期）";
        const breakdown = [...byOwner.entries()]
          .map(
            ([owner, list]) =>
              `${formatOwnerLabel(owner, membersBySlug, currentMember)} ${list.length} 项（${list
                .slice(0, 3)
                .map((r) => `\`${r.key}\``)
                .join("、")}${list.length > 3 ? "…" : ""}）`,
          )
          .join(" · ");
        lines.push(
          `- **${rel.name}** ${dateLabel} · 共 ${relReqs.length} 条需求${breakdown ? `：${breakdown}` : ""}`,
        );
      }
    }

    const hints: string[] = [];
    if (!currentMember) {
      hints.push(
        "当前电脑尚未设置成员标识，建议输入 `/config-user` 完成绑定以便自动关联「我的」视角。",
      );
    } else {
      const myCollisions = collisions.filter((item) => item.owners.includes(currentMember));
      if (myCollisions.length > 0) {
        hints.push(
          `你参与的仓库 ${myCollisions.map((item) => `\`${item.repoAlias}\``).join("、")} 存在多人并行改动，建议发版或合码前先与对应成员同步接口与分支变更。`,
        );
      }
      if (unscheduledMyReqs.length > 0) {
        hints.push(
          `你有 **${unscheduledMyReqs.length}** 条待排期需求（${unscheduledMyReqs
            .slice(0, 3)
            .map((item) => `\`${item.key}\``)
            .join(
              "、",
            )}${unscheduledMyReqs.length > 3 ? " 等" : ""}），可直接让我帮你预览并安排发布日期。`,
        );
      }
    }
    if (hints.length > 0) {
      lines.push("", "#### 4. 行动提示", "");
      for (const hint of hints) lines.push(`- ${hint}`);
    }

    const markdown = lines.join("\n");
    ctx.onTextDelta?.(markdown);
    return {
      markdown,
      proposals: [],
      usageTokens: 0,
      data: {
        memberCount: ownerOrder.size,
        activeRequirementCount: scopedRequirements.length,
        collisionCount: collisions.length,
      },
    };
  },
};
