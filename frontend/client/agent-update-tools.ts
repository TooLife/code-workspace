import type { ChatActionProposal, ChatAgentTool } from "./runtime/index.ts";
import type { ClientState } from "./state.ts";
import {
  fetchAllApiPages,
  isTemporaryRequirementKey,
  normalizeSubpathInput,
  resolveReleaseStrict,
  resolveRepositoryStrict,
  resolveRequirementStrict,
  resolveWorkspaceStrict,
  summarizeDiffValue,
  validateRemoteUrl,
  type ActionDiffChange,
  type ReleaseDto,
  type RepositoryDto,
  type RequirementDto,
  type WorkspaceDto,
} from "./agent-tool-helpers.ts";

type WorkspaceRepoEntry = {
  repository_id: string;
  alias: string;
  branch: string;
  from_ref: string;
  mode: "worktree" | "checkout";
  subpath: string;
  branch_action: "existing" | "create";
};

function findRepoOrThrow(catalog: RepositoryDto[], aliasOrId: string): RepositoryDto {
  const needle = aliasOrId.trim().toLowerCase();
  const match = catalog.find(
    (repo) => repo.alias.toLowerCase() === needle || repo.id.toLowerCase() === needle,
  );
  if (!match) {
    throw new Error(
      `仓库「${aliasOrId}」尚未登记，可用仓库：${catalog.map((r) => r.alias).join("、") || "无"}`,
    );
  }
  return match;
}

function formatRepoMappingList(items: Array<{ alias: string; branch: string; mode?: string }>) {
  if (!items.length) return "无";
  return items.map((item) => `${item.alias}(${item.branch || "未定"})`).join("、");
}

function sameWorkspaceRepos(a: WorkspaceRepoEntry[], b: WorkspaceRepoEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (item, idx) =>
      item.repository_id === b[idx]?.repository_id &&
      item.branch === b[idx]?.branch &&
      item.from_ref === b[idx]?.from_ref &&
      item.mode === b[idx]?.mode &&
      item.subpath === b[idx]?.subpath &&
      item.branch_action === b[idx]?.branch_action,
  );
}

export function createChatUpdateTools(
  apiOrigin: string,
  loadState: () => ClientState,
): ChatAgentTool[] {
  return [
    {
      name: "propose_update_requirement",
      label: "整理更新需求提案",
      category: "Intent · Requirement",
      actionMeta: {
        intent: "update_requirement",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "key", "title"],
      },
      description:
        "生成「更新需求」确认卡片（不会立即写入，等待用户确认）。支持修改标题、正文、补录正式数字编号（仅临时号 D-xxx/DRAFT-xxx 允许）以及追加验收项；代码仓库挂载请使用 propose_update_workspace。",
      parameters: {
        type: "object",
        properties: {
          requirement_key_or_id: {
            type: "string",
            description: "必填，目标需求编号、精确标题或 ID，如 #35001、D-001",
          },
          key: {
            type: "string",
            description: "可选，仅临时编号（D-xxx / DRAFT-xxx）允许补录正式数字编号，如 #35008",
          },
          title: { type: "string", description: "可选，新的需求标题（1~200 字）" },
          owner: { type: "string", description: "可选，转派新的负责人标识（如 jason）" },
          content_md: { type: "string", description: "可选，新的需求 Markdown 正文" },
          add_acceptance_items: {
            type: "array",
            items: { type: "string" },
            description: "可选，追加的新验收项文本列表（不会删除已有验收项）",
          },
        },
        required: ["requirement_key_or_id"],
      },
      execute: async (args) => {
        const reqQuery = String(args.requirement_key_or_id || "").trim();
        const [requirements, releases] = await Promise.all([
          fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements?include_archived=true"),
          fetchAllApiPages<ReleaseDto>(apiOrigin, "/api/releases?include_archived=true"),
        ]);
        const target = resolveRequirementStrict(requirements, reqQuery, "更新");
        if (target.cancelled_at) {
          throw new Error(`需求 ${target.key} 已取消，不能修改，请先在归档中心恢复`);
        }
        const archivedRel = releases.find(
          (rel) => Boolean(rel.archived_at) && (rel.requirement_ids ?? []).includes(target.id),
        );
        if (archivedRel) {
          throw new Error(
            `需求 ${target.key} 属于已归档版本 ${archivedRel.name}，请先在归档中心恢复该版本`,
          );
        }

        const keyEditable = isTemporaryRequirementKey(target.key);
        let nextKey = target.key;
        if (args.key !== undefined && String(args.key).trim() !== "") {
          const rawKey = String(args.key).trim();
          if (rawKey !== target.key) {
            if (!keyEditable) {
              throw new Error(`只有临时编号可以补录，需求 ${target.key} 已是正式编号`);
            }
            const digits = rawKey.replace(/^#/, "");
            if (!/^\d+$/.test(digits)) {
              throw new Error("正式编号应为数字，例如 #35001");
            }
            nextKey = `#${digits}`;
            if (requirements.some((item) => item.id !== target.id && item.key === nextKey)) {
              throw new Error(`需求标识「${nextKey}」已存在`);
            }
          }
        }

        let nextTitle = target.title;
        if (args.title !== undefined) {
          const candidate = String(args.title).trim();
          if (!candidate) throw new Error("需求标题不能为空");
          if (candidate.length > 200) throw new Error("需求标题不能超过 200 字");
          nextTitle = candidate;
        }

        const currentOwner = target.owner || "";
        const nextOwner =
          args.owner !== undefined ? String(args.owner).trim().toLowerCase() : currentOwner;
        const currentContent = target.content_md || "";
        const nextContent =
          args.content_md !== undefined ? String(args.content_md) : currentContent;

        const addAcceptanceItems = Array.isArray(args.add_acceptance_items)
          ? args.add_acceptance_items.map((item) => String(item).trim()).filter(Boolean)
          : [];
        for (const item of addAcceptanceItems) {
          if (item.length > 500) throw new Error("单条验收项不能超过 500 字");
        }

        const changes: ActionDiffChange[] = [];
        if (nextKey !== target.key) {
          changes.push({ field: "key", label: "正式编号", before: target.key, after: nextKey });
        }
        if (nextTitle !== target.title) {
          changes.push({
            field: "title",
            label: "需求标题",
            before: target.title,
            after: nextTitle,
          });
        }
        if (nextOwner !== currentOwner) {
          changes.push({
            field: "owner",
            label: "负责人",
            before: currentOwner || "未指派",
            after: nextOwner || "未指派",
          });
        }
        if (nextContent !== currentContent) {
          changes.push({
            field: "content_md",
            label: "需求正文",
            before: summarizeDiffValue(currentContent),
            after: summarizeDiffValue(nextContent),
          });
        }
        if (addAcceptanceItems.length > 0) {
          changes.push({
            field: "add_acceptance_items",
            label: "追加验收项",
            before: `已有 ${(target.acceptance_items ?? []).length} 项`,
            after: `+${addAcceptanceItems.length} 项（${summarizeDiffValue(addAcceptanceItems.join("；"))}）`,
          });
        }
        if (changes.length === 0) {
          throw new Error(`需求 ${target.key} 未检测到任何变更，无需生成更新确认卡片`);
        }

        const currentMember = loadState().team?.member || "";
        const crossOwnerNotice =
          currentOwner && currentMember && currentOwner !== currentMember
            ? `（当前负责人：${currentOwner}）`
            : "";
        const proposal: ChatActionProposal = {
          intent: "update_requirement",
          title: `更新需求 ${target.key}${crossOwnerNotice}`,
          payload: {
            requirement_id: target.id,
            original_key: target.key,
            key: nextKey,
            title: nextTitle,
            ...(args.owner !== undefined ? { owner: nextOwner } : {}),
            content_md: nextContent,
            add_acceptance_items: addAcceptanceItems,
          },
          preview: {
            requirement_key: target.key,
            ...(currentOwner ? { owner: currentOwner } : {}),
            key_editable: keyEditable,
            existing_acceptance_count: (target.acceptance_items ?? []).length,
            changes,
          },
        };
        return {
          summary: `已生成更新需求 ${target.key} 确认卡片（${changes.length} 项变更）`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_update_workspace",
      label: "整理更新 Workspace 提案",
      category: "Intent · Workspace",
      actionMeta: {
        intent: "update_workspace",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "slug", "path"],
      },
      description:
        "生成「更新 Workspace」确认卡片（不会立即写入或操作本机目录）。支持修改名称、说明、绑定/改绑需求，以及增量或全量调整挂载仓库与分支；当前电脑已挂载时默认同步应用到本机副本。",
      parameters: {
        type: "object",
        properties: {
          workspace_slug_or_id: {
            type: "string",
            description: "必填，目标 Workspace 名称（slug）或 ID",
          },
          slug: { type: "string", description: "可选，新的 Workspace 名称" },
          owner: { type: "string", description: "可选，转派新的负责人标识（如 jason）" },
          description: { type: "string", description: "可选，新的 Workspace 说明" },
          requirement_key_or_id: {
            type: "string",
            description: "可选，绑定或改绑到的未归档需求编号或 ID",
          },
          repositories: {
            type: "array",
            description:
              "可选，全量替换挂载仓库列表；局部调整优先用 add/update/remove_repositories",
            items: {
              type: "object",
              properties: {
                alias: { type: "string", description: "已登记仓库别名" },
                branch: { type: "string", description: "目标分支" },
                from_ref: { type: "string", description: "可选，创建新分支时的来源基线分支" },
                mode: { type: "string", enum: ["worktree", "checkout"] },
                subpath: { type: "string", description: "可选，子目录" },
                branch_action: { type: "string", enum: ["existing", "create"] },
              },
              required: ["alias", "branch"],
            },
          },
          add_repositories: {
            type: "array",
            description: "可选，增量新增挂载仓库",
            items: {
              type: "object",
              properties: {
                alias: { type: "string" },
                branch: { type: "string" },
                from_ref: { type: "string" },
                mode: { type: "string", enum: ["worktree", "checkout"] },
                subpath: { type: "string" },
                branch_action: { type: "string", enum: ["existing", "create"] },
              },
              required: ["alias", "branch"],
            },
          },
          update_repositories: {
            type: "array",
            description: "可选，按别名增量修改已有挂载仓库的分支/模式/子目录",
            items: {
              type: "object",
              properties: {
                alias: { type: "string" },
                branch: { type: "string" },
                from_ref: { type: "string" },
                mode: { type: "string", enum: ["worktree", "checkout"] },
                subpath: { type: "string" },
                branch_action: { type: "string", enum: ["existing", "create"] },
              },
              required: ["alias"],
            },
          },
          remove_repositories: {
            type: "array",
            items: { type: "string" },
            description: "可选，增量移除的仓库别名或 ID 列表（仅移除挂载配置，保留本机目录）",
          },
          sync_local: {
            type: "boolean",
            description: "可选，当前电脑已挂载时保存后是否同步应用到本机副本，默认 true",
          },
        },
        required: ["workspace_slug_or_id"],
      },
      execute: async (args) => {
        const wsQuery = String(args.workspace_slug_or_id || "").trim();
        const state = loadState();
        const [workspaces, requirements, releases, catalog] = await Promise.all([
          fetchAllApiPages<WorkspaceDto>(apiOrigin, "/api/workspaces?include_archived=true"),
          fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements?include_archived=true"),
          fetchAllApiPages<ReleaseDto>(apiOrigin, "/api/releases?include_archived=true"),
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
        ]);
        const target = resolveWorkspaceStrict(workspaces, wsQuery, "更新");
        if (!target.requirement_id && target.archived_at) {
          throw new Error(`Workspace「${target.slug}」已归档，请先在归档中心恢复`);
        }
        const currentReq = target.requirement_id
          ? requirements.find((item) => item.id === target.requirement_id)
          : undefined;
        if (currentReq) {
          const archivedRel = releases.find(
            (rel) =>
              Boolean(rel.archived_at) && (rel.requirement_ids ?? []).includes(currentReq.id),
          );
          if (archivedRel) {
            throw new Error(
              `Workspace「${target.slug}」关联的需求 ${currentReq.key} 属于已归档版本 ${archivedRel.name}，请先在归档中心恢复`,
            );
          }
        }

        let nextSlug = target.slug;
        if (args.slug !== undefined) {
          const candidate = String(args.slug).trim();
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(candidate)) {
            throw new Error("Workspace 名称仅支持字母、数字、点、下划线和短横线（1~120 字）");
          }
          nextSlug = candidate;
        }

        const nextDescription =
          args.description !== undefined ? String(args.description) : target.description || "";
        if (nextDescription.length > 4000) {
          throw new Error("Workspace 说明不能超过 4000 字");
        }

        let nextReq = currentReq;
        if (args.requirement_key_or_id !== undefined) {
          if (
            args.requirement_key_or_id === null ||
            String(args.requirement_key_or_id).trim() === ""
          ) {
            if (target.requirement_id) {
              throw new Error(
                "当前暂不支持将 Workspace 直接解绑为无需求，仅支持绑定或改绑其他需求",
              );
            }
          } else {
            const candidateReq = resolveRequirementStrict(
              requirements,
              String(args.requirement_key_or_id),
              "绑定",
            );
            if (candidateReq.cancelled_at) {
              throw new Error(`需求 ${candidateReq.key} 已取消，不能绑定`);
            }
            const candidateArch = releases.find(
              (rel) =>
                Boolean(rel.archived_at) && (rel.requirement_ids ?? []).includes(candidateReq.id),
            );
            if (candidateArch) {
              throw new Error(
                `需求 ${candidateReq.key} 属于已归档版本 ${candidateArch.name}，不能绑定`,
              );
            }
            nextReq = candidateReq;
          }
        }

        const repoMap = new Map(catalog.map((repo) => [repo.id, repo]));
        const currentRepos: WorkspaceRepoEntry[] = (target.repositories ?? []).map((entry) => {
          const info = repoMap.get(entry.repository_id);
          return {
            repository_id: entry.repository_id,
            alias: info?.alias || entry.repository_id,
            branch: entry.branch || "",
            from_ref: entry.from_ref || info?.commit_compare_branch || "",
            mode: entry.mode === "checkout" ? "checkout" : "worktree",
            subpath: entry.subpath || info?.subpath || "",
            branch_action: "existing",
          };
        });

        const buildEntry = (
          raw: {
            alias?: string;
            branch?: string;
            from_ref?: string;
            mode?: string;
            subpath?: string;
            branch_action?: string;
          },
          base?: WorkspaceRepoEntry,
        ): WorkspaceRepoEntry => {
          const repo = base
            ? repoMap.get(base.repository_id) || findRepoOrThrow(catalog, String(raw.alias || ""))
            : findRepoOrThrow(catalog, String(raw.alias || ""));
          const branch = raw.branch !== undefined ? String(raw.branch).trim() : base?.branch || "";
          if (!branch) throw new Error(`仓库「${repo.alias}」必须指定目标分支`);
          const branchAction: "existing" | "create" =
            raw.branch_action === "create"
              ? "create"
              : raw.branch_action === "existing"
                ? "existing"
                : base?.branch_action || "existing";
          const fromRef =
            raw.from_ref !== undefined
              ? String(raw.from_ref).trim()
              : base?.from_ref || repo.commit_compare_branch || "";
          if (branchAction === "create" && !fromRef) {
            throw new Error(`仓库「${repo.alias}」选择新建分支时必须指定来源基线分支（from_ref）`);
          }
          const mode: "worktree" | "checkout" =
            raw.mode === "checkout"
              ? "checkout"
              : raw.mode === "worktree"
                ? "worktree"
                : base?.mode || "worktree";
          const subpath =
            raw.subpath !== undefined
              ? normalizeSubpathInput(String(raw.subpath), "子目录无效")
              : base?.subpath || repo.subpath || "";
          return {
            repository_id: repo.id,
            alias: repo.alias,
            branch,
            from_ref: fromRef,
            mode,
            subpath,
            branch_action: branchAction,
          };
        };

        let nextRepos: WorkspaceRepoEntry[] = currentRepos.map((item) => ({ ...item }));
        if (Array.isArray(args.repositories)) {
          const seen = new Set<string>();
          nextRepos = [];
          for (const raw of args.repositories as Array<Record<string, unknown>>) {
            const entry = buildEntry(raw);
            if (seen.has(entry.repository_id)) {
              throw new Error(`同一仓库「${entry.alias}」不能重复挂载`);
            }
            seen.add(entry.repository_id);
            nextRepos.push(entry);
          }
        } else {
          if (Array.isArray(args.remove_repositories)) {
            const removeSet = new Set(
              args.remove_repositories
                .map((item) => String(item).trim().toLowerCase())
                .filter(Boolean),
            );
            nextRepos = nextRepos.filter(
              (item) =>
                !removeSet.has(item.alias.toLowerCase()) &&
                !removeSet.has(item.repository_id.toLowerCase()),
            );
          }
          if (Array.isArray(args.update_repositories)) {
            for (const raw of args.update_repositories as Array<{ alias?: string }>) {
              const needle = String(raw.alias || "")
                .trim()
                .toLowerCase();
              const idx = nextRepos.findIndex(
                (item) =>
                  item.alias.toLowerCase() === needle ||
                  item.repository_id.toLowerCase() === needle,
              );
              if (idx < 0) {
                throw new Error(`Workspace「${target.slug}」未挂载仓库「${raw.alias || ""}」`);
              }
              nextRepos[idx] = buildEntry(raw, nextRepos[idx]);
            }
          }
          if (Array.isArray(args.add_repositories)) {
            for (const raw of args.add_repositories as Array<{ alias?: string }>) {
              const repo = findRepoOrThrow(catalog, String(raw.alias || ""));
              const existingIdx = nextRepos.findIndex((item) => item.repository_id === repo.id);
              if (existingIdx >= 0) {
                nextRepos[existingIdx] = buildEntry(raw, nextRepos[existingIdx]);
              } else {
                nextRepos.push(buildEntry(raw));
              }
            }
          }
        }

        const mount = state.mounts[target.id];
        const mountedHere = Boolean(mount);
        const syncLocal = mountedHere ? args.sync_local !== false : false;

        const changes: ActionDiffChange[] = [];
        if (nextSlug !== target.slug) {
          changes.push({ field: "slug", label: "名称", before: target.slug, after: nextSlug });
        }
        if (nextDescription !== (target.description || "")) {
          changes.push({
            field: "description",
            label: "说明",
            before: summarizeDiffValue(target.description || ""),
            after: summarizeDiffValue(nextDescription),
          });
        }
        if ((nextReq?.id || null) !== (target.requirement_id || null)) {
          changes.push({
            field: "requirement_id",
            label: "关联需求",
            before: currentReq ? `${currentReq.key} ${currentReq.title}` : "未绑定",
            after: nextReq ? `${nextReq.key} ${nextReq.title}` : "未绑定",
          });
        }
        if (!sameWorkspaceRepos(currentRepos, nextRepos)) {
          changes.push({
            field: "repositories",
            label: "挂载仓库",
            before: formatRepoMappingList(currentRepos),
            after: formatRepoMappingList(nextRepos),
          });
        }
        const currentWsOwner = target.owner || "";
        const nextWsOwner =
          args.owner !== undefined ? String(args.owner).trim().toLowerCase() : currentWsOwner;
        if (nextWsOwner !== currentWsOwner) {
          changes.push({
            field: "owner",
            label: "负责人",
            before: currentWsOwner || "未指派",
            after: nextWsOwner || "未指派",
          });
        }
        if (changes.length === 0) {
          throw new Error(`Workspace「${target.slug}」未检测到任何变更，无需生成更新确认卡片`);
        }

        const nextRepoIds = new Set(nextRepos.map((item) => item.repository_id));
        const removedRepoAliases = currentRepos
          .filter((item) => !nextRepoIds.has(item.repository_id))
          .map((item) => item.alias);
        const currentMember = state.team?.member || "";
        const crossOwnerNotice =
          currentWsOwner && currentMember && currentWsOwner !== currentMember
            ? `（当前负责人：${currentWsOwner}）`
            : "";

        const proposal: ChatActionProposal = {
          intent: "update_workspace",
          title: `更新 Workspace：${target.slug}${crossOwnerNotice}`,
          payload: {
            workspace_id: target.id,
            original_slug: target.slug,
            slug: nextSlug,
            ...(args.owner !== undefined ? { owner: nextWsOwner } : {}),
            description: nextDescription,
            requirement_id: nextReq?.id || null,
            repositories: nextRepos,
            sync_local: syncLocal,
          },
          preview: {
            slug: target.slug,
            ...(currentWsOwner ? { owner: currentWsOwner } : {}),
            mounted_here: mountedHere,
            local_path: mount?.directory || "",
            requirement_key: nextReq?.key || "",
            requirement_title: nextReq?.title || "",
            slug_changed_while_mounted: mountedHere && nextSlug !== target.slug,
            removed_repo_aliases: removedRepoAliases,
            changes,
          },
        };
        return {
          summary: `已生成更新 Workspace ${target.slug} 确认卡片（${changes.length} 项变更${syncLocal ? "，确认后同步本机" : ""}）`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_update_release",
      label: "整理更新版本提案",
      category: "Intent · Release",
      actionMeta: {
        intent: "update_release",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "name", "release_date", "merged"],
      },
      description:
        "先调用后端 plan-preview 预览版本号重算与批次合并影响，再生成「更新版本」确认卡片。支持修改计划发布日期（版本号自动重算不可手填）、版本说明与关联需求列表。",
      parameters: {
        type: "object",
        properties: {
          release_name_or_date_or_id: {
            type: "string",
            description: "必填，目标版本号（如 V1.9.25）、发布日期（如 2026-12-17）或 ID",
          },
          release_date: {
            type: "string",
            description: "可选，新的计划发布日期（YYYY-MM-DD），传空字符串表示改回待定批次",
          },
          notes_md: { type: "string", description: "可选，新的版本说明（Markdown）" },
          requirements: {
            type: "array",
            items: { type: "string" },
            description: "可选，全量替换版本内关联需求（编号或 ID 列表）",
          },
          add_requirements: {
            type: "array",
            items: { type: "string" },
            description: "可选，增量加入该版本的需求编号或 ID 列表",
          },
          remove_requirements: {
            type: "array",
            items: { type: "string" },
            description: "可选，增量移出该版本的需求编号或 ID 列表",
          },
        },
        required: ["release_name_or_date_or_id"],
      },
      execute: async (args) => {
        const relQuery = String(args.release_name_or_date_or_id || "").trim();
        const [releases, requirements] = await Promise.all([
          fetchAllApiPages<ReleaseDto>(apiOrigin, "/api/releases?include_archived=true"),
          fetchAllApiPages<RequirementDto>(apiOrigin, "/api/requirements?include_archived=true"),
        ]);
        const target = resolveReleaseStrict(releases, relQuery, "更新");
        if (target.archived_at) {
          throw new Error(`版本 ${target.name} 已归档，请先在归档中心恢复该版本`);
        }
        const isPublished = Boolean(target.published_at);

        let nextDate: string | null = target.release_date;
        if ("release_date" in args && args.release_date !== undefined) {
          if (args.release_date === null || String(args.release_date).trim() === "") {
            nextDate = null;
          } else {
            const candidate = String(args.release_date).trim();
            if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate)) {
              throw new Error("发布日期格式必须为 YYYY-MM-DD，或留空表示待定批次");
            }
            nextDate = candidate;
          }
        }

        const currentNotes = target.notes_md || "";
        const nextNotes = args.notes_md !== undefined ? String(args.notes_md) : currentNotes;

        const reqById = new Map(requirements.map((item) => [item.id, item]));
        const ownerByReqId = new Map<string, ReleaseDto>();
        for (const rel of releases) {
          for (const rid of rel.requirement_ids ?? []) {
            ownerByReqId.set(rid, rel);
          }
        }

        const currentReqIds = (target.requirement_ids ?? []).filter(
          (id) => !reqById.get(id)?.cancelled_at,
        );
        let nextReqIds = [...currentReqIds];
        if (Array.isArray(args.requirements)) {
          nextReqIds = [];
          for (const raw of args.requirements) {
            const req = resolveRequirementStrict(requirements, String(raw || ""), "关联");
            if (!nextReqIds.includes(req.id)) nextReqIds.push(req.id);
          }
        } else {
          if (Array.isArray(args.remove_requirements)) {
            const toRemove = new Set<string>();
            for (const raw of args.remove_requirements) {
              const req = resolveRequirementStrict(requirements, String(raw || ""), "移出");
              toRemove.add(req.id);
            }
            nextReqIds = nextReqIds.filter((id) => !toRemove.has(id));
          }
          if (Array.isArray(args.add_requirements)) {
            for (const raw of args.add_requirements) {
              const req = resolveRequirementStrict(requirements, String(raw || ""), "加入");
              if (!nextReqIds.includes(req.id)) nextReqIds.push(req.id);
            }
          }
        }

        const currentReqIdSet = new Set(currentReqIds);
        for (const rid of nextReqIds) {
          const req = reqById.get(rid);
          if (!req) continue;
          if (req.cancelled_at && !currentReqIdSet.has(rid)) {
            throw new Error(`需求 ${req.key} 已取消，不能排入版本`);
          }
          const owner = ownerByReqId.get(rid);
          if (owner && owner.id !== target.id) {
            throw new Error(
              `需求 ${req.key} 已关联版本 ${owner.name}，一个需求只能属于一个版本，请先解除原关联或使用需求排期`,
            );
          }
        }

        const reqIdsChanged =
          currentReqIds.length !== nextReqIds.length ||
          currentReqIds.some((id, idx) => id !== nextReqIds[idx]);
        const dateChanged = nextDate !== target.release_date;
        const notesChanged = nextNotes !== currentNotes;

        if (isPublished && (dateChanged || notesChanged)) {
          throw new Error(
            `已发布版本 ${target.name} 仅允许调整关联需求，不支持修改发布日期或版本说明`,
          );
        }

        const formatReqList = (ids: string[]) =>
          ids.length ? ids.map((id) => reqById.get(id)?.key || id).join("、") : "无";

        const changes: ActionDiffChange[] = [];
        if (dateChanged) {
          changes.push({
            field: "release_date",
            label: "计划发布日期",
            before: target.release_date || "待定",
            after: nextDate || "待定",
          });
        }
        if (notesChanged) {
          changes.push({
            field: "notes_md",
            label: "版本说明",
            before: summarizeDiffValue(currentNotes),
            after: summarizeDiffValue(nextNotes),
          });
        }
        if (reqIdsChanged) {
          changes.push({
            field: "requirement_ids",
            label: "关联需求",
            before: formatReqList(currentReqIds),
            after: formatReqList(nextReqIds),
          });
        }
        if (changes.length === 0) {
          throw new Error(`版本 ${target.name} 未检测到任何变更，无需生成更新确认卡片`);
        }

        let previewBody: {
          summary?: string;
          token?: string;
          merged?: boolean;
          name?: string;
          changes?: Array<{
            id?: string;
            release_date?: string | null;
            from_name?: string | null;
            to_name?: string | null;
          }>;
          message?: string;
        };
        if (isPublished) {
          previewBody = {
            summary: `已发布版本 ${target.name} 版本号保持冻结，仅调整关联需求`,
            token: "",
            merged: false,
            name: target.name,
            changes: [],
          };
        } else {
          const previewUrl =
            `${apiOrigin}/api/releases/${encodeURIComponent(target.id)}/plan-preview?operation=edit` +
            (nextDate ? `&release_date=${encodeURIComponent(nextDate)}` : "");
          const previewRes = await fetch(previewUrl);
          previewBody = (await previewRes.json()) as typeof previewBody;
          if (!previewRes.ok) {
            throw new Error(previewBody.message || `版本计划预览失败（HTTP ${previewRes.status}）`);
          }
        }

        const requirementItems = nextReqIds.map((id) => {
          const req = reqById.get(id);
          return { id, key: req?.key || id, title: req?.title || "" };
        });

        const merged = Boolean(previewBody.merged);
        const proposal: ChatActionProposal = {
          intent: "update_release",
          title: merged
            ? `合并版本 ${target.name} → ${previewBody.name || nextDate || ""}`.trim()
            : `更新版本 ${target.name}`,
          payload: {
            release_id: target.id,
            release_name: target.name,
            original_release_date: target.release_date || "",
            release_date: nextDate || "",
            notes_md: nextNotes,
            token: previewBody.token || "",
            requirement_ids: nextReqIds,
            requirements_changed: reqIdsChanged,
            ...(isPublished ? { published_requirements_only: true } : {}),
          },
          preview: {
            release_name: target.name,
            summary: previewBody.summary || "",
            merged,
            target_name: previewBody.name || "",
            rename_changes: previewBody.changes || [],
            requirement_items: requirementItems,
            ...(isPublished ? { published_requirements_only: true } : {}),
            changes,
          },
        };
        return {
          summary: previewBody.summary || `已生成更新版本 ${target.name} 确认卡片`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_update_repository",
      label: "整理更新仓库提案",
      category: "Intent · Repository",
      actionMeta: {
        intent: "update_repository",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "alias"],
      },
      description:
        "校验别名、远程地址与子目录并生成「更新仓库」确认卡片（不会立即写入）。支持修改仓库别名（不影响已有 Workspace 的本机挂载目录）、远程地址、基线分支、默认子目录、版本审查开关与自动 AI 摘要开关。",
      parameters: {
        type: "object",
        properties: {
          repository_alias_or_id: {
            type: "string",
            description: "必填，目标仓库别名或 ID",
          },
          alias: {
            type: "string",
            description:
              "可选，新的仓库别名（仅支持字母、数字、点、下划线和短横线；不影响已有挂载）",
          },
          remote_url: {
            type: "string",
            description: "可选，新的远程仓库地址（HTTPS/SSH，禁含密码/令牌；传空字符串表示清空）",
          },
          commit_compare_branch: {
            type: "string",
            description: "可选，新的基线分支，如 production、main",
          },
          subpath: {
            type: "string",
            description: "可选，新的默认子目录（仓库内相对路径，可传空字符串清空）",
          },
          review_enabled: { type: "boolean", description: "可选，是否参与版本审查" },
          ai_summary_enabled: { type: "boolean", description: "可选，是否开启自动 AI 摘要" },
        },
        required: ["repository_alias_or_id"],
      },
      execute: async (args) => {
        const repoQuery = String(args.repository_alias_or_id || "").trim();
        const state = loadState();
        const catalog = await fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories");
        const target = resolveRepositoryStrict(catalog, repoQuery, "更新");

        let nextAlias = target.alias;
        if (args.alias !== undefined && String(args.alias).trim() !== "") {
          const candidate = String(args.alias).trim();
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(candidate)) {
            throw new Error("仓库别名仅支持字母、数字、点、下划线和短横线（1~120 字）");
          }
          if (
            candidate !== target.alias &&
            catalog.some((item) => item.id !== target.id && item.alias === candidate)
          ) {
            throw new Error(`仓库别名「${candidate}」已存在`);
          }
          nextAlias = candidate;
        }

        const currentRemote = target.remote_url || "";
        let nextRemote = currentRemote;
        if ("remote_url" in args && args.remote_url !== undefined) {
          const trimmed = String(args.remote_url || "").trim();
          nextRemote = trimmed ? validateRemoteUrl(trimmed) : "";
        }

        const currentCompare = target.commit_compare_branch || "production";
        let nextCompare = currentCompare;
        if (args.commit_compare_branch !== undefined) {
          const trimmed = String(args.commit_compare_branch).trim();
          if (!trimmed) throw new Error("基线分支不能为空");
          nextCompare = trimmed;
        }

        const currentSubpath = target.subpath || "";
        const nextSubpath =
          args.subpath !== undefined ? normalizeSubpathInput(String(args.subpath)) : currentSubpath;

        const currentReview = target.review_enabled !== false;
        const nextReview =
          args.review_enabled !== undefined ? Boolean(args.review_enabled) : currentReview;

        const currentAiSummary = Boolean(target.ai_summary_enabled);
        const nextAiSummary =
          args.ai_summary_enabled !== undefined
            ? Boolean(args.ai_summary_enabled)
            : currentAiSummary;

        const changes: ActionDiffChange[] = [];
        if (nextAlias !== target.alias) {
          changes.push({
            field: "alias",
            label: "仓库别名",
            before: target.alias,
            after: nextAlias,
          });
        }
        if (nextRemote !== currentRemote) {
          changes.push({
            field: "remote_url",
            label: "远程仓库地址",
            before: summarizeDiffValue(currentRemote),
            after: summarizeDiffValue(nextRemote),
          });
        }
        if (nextCompare !== currentCompare) {
          changes.push({
            field: "commit_compare_branch",
            label: "基线分支",
            before: currentCompare,
            after: nextCompare,
          });
        }
        if (nextSubpath !== currentSubpath) {
          changes.push({
            field: "subpath",
            label: "默认子目录",
            before: summarizeDiffValue(currentSubpath),
            after: summarizeDiffValue(nextSubpath),
          });
        }
        if (nextReview !== currentReview) {
          changes.push({
            field: "review_enabled",
            label: "参与版本审查",
            before: currentReview ? "开启" : "关闭",
            after: nextReview ? "开启" : "关闭",
          });
        }
        if (nextAiSummary !== currentAiSummary) {
          changes.push({
            field: "ai_summary_enabled",
            label: "自动 AI 摘要",
            before: currentAiSummary ? "开启" : "关闭",
            after: nextAiSummary ? "开启" : "关闭",
          });
        }
        if (changes.length === 0) {
          throw new Error(`仓库「${target.alias}」未检测到任何变更，无需生成更新确认卡片`);
        }

        const proposal: ChatActionProposal = {
          intent: "update_repository",
          title: `更新仓库：${target.alias}`,
          payload: {
            repository_id: target.id,
            original_alias: target.alias,
            alias: nextAlias,
            remote_url: nextRemote,
            commit_compare_branch: nextCompare,
            subpath: nextSubpath,
            review_enabled: nextReview,
            ai_summary_enabled: nextAiSummary,
          },
          preview: {
            alias: target.alias,
            local_cloned: Boolean(state.repositoryPaths[target.id]),
            remote_url_changed: nextRemote !== currentRemote,
            alias_changed: nextAlias !== target.alias,
            changes,
          },
        };
        return {
          summary: `已生成更新仓库 ${target.alias} 确认卡片（${changes.length} 项变更）`,
          data: { status: "proposal_ready", proposal },
          proposal,
        };
      },
    },
  ];
}
