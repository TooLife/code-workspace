import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  EvidenceLedger,
  extractPredevAnalysisFromMarkdown,
  FileCheckpointer,
  GRAPH_END,
  GRAPH_START,
  locateSearchableRepos,
  normalizeCollisionWarnings,
  openTrace,
  runAgentLoop,
  runGroundedReflection,
  StateGraph,
  type ChatActionProposal,
  type ChatAgentStep,
  type EvidenceVerificationReport,
  type LoopBudget,
  type PredevAnalysisStructured,
  type PredevCollisionWarning,
  type RepoCatalogEntry,
  type WorkspaceRepoMount,
} from "../../../runtime/index.ts";
import { clientBackendFetch } from "../../../api-client.ts";
import { deriveWorkspaceSlug, fetchRepositoryGroups } from "../../../agent-tool-helpers.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createCoordinatorSearchTools } from "../../shared-tools/code-search-tools.ts";
import {
  composeSkillUserContent,
  createLoopStepForwarder,
} from "../../shared-tools/loop-helpers.ts";
import {
  fetchAllSkillPages,
  type ReleaseSummaryDto,
  type RepositorySummaryDto,
} from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";
import { createAnalyzeReposBatchTool } from "../code-search/repo-worker.ts";

type RequirementDto = {
  id: string;
  key: string;
  title: string;
  content_md?: string;
  cancelled_at?: string | null;
  acceptance_items?: Array<{ id?: string; content: string; checked_at?: string | null }>;
};

type WorkspaceDto = {
  id: string;
  slug: string;
  requirement_id?: string | null;
  archived_at?: string | null;
  repositories?: Array<{ repository_id: string; branch?: string }>;
};

function resolveTargetRequirement(
  requirements: RequirementDto[],
  ctx: SkillChatInvocation,
): RequirementDto | null {
  const active = requirements.filter((item) => !item.cancelled_at);
  const paramVal =
    typeof ctx.params?.requirement === "string"
      ? ctx.params.requirement.trim()
      : typeof ctx.params?.requirement_id === "string"
        ? ctx.params.requirement_id.trim()
        : "";
  const reqMention = ctx.mentions.find((item) => item.type === "requirement");

  const needles = [reqMention?.id, reqMention?.label, paramVal].filter(Boolean) as string[];
  for (const needle of needles) {
    const low = needle.toLowerCase();
    const norm = low.replace(/^#/, "");
    const matched = active.find(
      (item) =>
        item.id.toLowerCase() === low ||
        item.key.toLowerCase() === low ||
        item.key.replace(/^#/, "").toLowerCase() === norm ||
        item.title.toLowerCase() === low,
    );
    if (matched) return matched;
  }

  const msg = ctx.userMessage;
  const keyMatch = msg.match(/(?:#\d+|D-\d+|DRAFT-\d+)/i);
  if (keyMatch) {
    const k = keyMatch[0].toLowerCase();
    const matched = active.find(
      (item) =>
        item.key.toLowerCase() === k ||
        item.key.replace(/^#/, "").toLowerCase() === k.replace(/^#/, ""),
    );
    if (matched) return matched;
  }

  return null;
}

function resolveSpecifiedRepositories(options: {
  allRepositories: RepositorySummaryDto[];
  linkedWorkspaces: WorkspaceDto[];
  ctx: SkillChatInvocation;
}): RepositorySummaryDto[] {
  const byId = new Map(options.allRepositories.map((r) => [r.id.toLowerCase(), r]));
  const byAlias = new Map(options.allRepositories.map((r) => [r.alias.toLowerCase(), r]));
  const picked: RepositorySummaryDto[] = [];
  const seen = new Set<string>();
  const add = (token: string | undefined) => {
    const clean = String(token || "")
      .trim()
      .toLowerCase();
    if (!clean) return;
    const matched = byId.get(clean) || byAlias.get(clean);
    if (matched && !seen.has(matched.id)) {
      seen.add(matched.id);
      picked.push(matched);
    }
  };

  for (const ws of options.linkedWorkspaces) {
    for (const entry of ws.repositories ?? []) {
      add(entry.repository_id);
    }
  }
  for (const mention of options.ctx.mentions) {
    if (mention.type === "repository") {
      add(mention.id);
      add(mention.label);
    }
  }
  const paramRepos = options.ctx.params?.repositories;
  if (Array.isArray(paramRepos)) {
    for (const item of paramRepos) add(String(item || ""));
  } else if (typeof paramRepos === "string" && paramRepos.trim()) {
    for (const part of paramRepos.split(/[,，、\s]+/)) add(part);
  }
  if (typeof options.ctx.params?.repository === "string") {
    add(options.ctx.params.repository);
  }
  return picked;
}

function buildWorkspaceMountsForRepos(
  linkedWorkspaces: WorkspaceDto[],
  allRepositories: RepositorySummaryDto[],
  mountsMap: Record<string, { directory?: string } | undefined>,
): WorkspaceRepoMount[] {
  const repoById = new Map(allRepositories.map((repo) => [repo.id, repo]));
  const result: WorkspaceRepoMount[] = [];
  const seen = new Set<string>();
  for (const ws of linkedWorkspaces) {
    const localMount = mountsMap[ws.id];
    if (!localMount?.directory || !fs.existsSync(localMount.directory)) continue;
    for (const entry of ws.repositories ?? []) {
      if (seen.has(entry.repository_id)) continue;
      const repo = repoById.get(entry.repository_id);
      if (!repo) continue;
      const aliasDir = path.join(localMount.directory, repo.alias);
      const idDir = path.join(localMount.directory, repo.id);
      const directory = fs.existsSync(aliasDir) ? aliasDir : fs.existsSync(idDir) ? idDir : "";
      if (!directory) continue;
      seen.add(entry.repository_id);
      result.push({
        repositoryId: repo.id,
        alias: repo.alias,
        directory,
        ...(entry.branch ? { branch: entry.branch } : {}),
      });
    }
  }
  return result;
}

async function fetchRequirementCollisions(
  apiOrigin: string,
  requirementId: string,
  extraRepoIds: string[],
): Promise<PredevCollisionWarning[]> {
  const query = new URLSearchParams({ requirement_id: requirementId });
  if (extraRepoIds.length > 0) {
    query.set("repository_ids", extraRepoIds.join(","));
  }
  const res = await clientBackendFetch(
    apiOrigin,
    `/api/requirements/collisions?${query.toString()}`,
  ).catch(() => null);
  if (!res?.ok) return [];
  const body = (await res.json().catch(() => null)) as {
    items?: unknown;
  } | null;
  return normalizeCollisionWarnings(body?.items);
}

function collectVerifiedCodeAnchors(ledger: EvidenceLedger, limit = 30): string[] {
  const entries = ledger.entries();
  const prioritized = [
    ...entries.filter((e) => e.source === "slice" || e.source === "contract"),
    ...entries.filter((e) => e.source === "search"),
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of prioritized) {
    const range =
      item.lineStart && item.lineEnd && item.lineEnd >= item.lineStart
        ? `:L${item.lineStart}-L${item.lineEnd}`
        : item.lineStart
          ? `:L${item.lineStart}`
          : "";
    const anchor = `${item.repo}:${item.path}${range}`;
    const key = `${item.repo.toLowerCase()}:${item.path.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(anchor);
    if (out.length >= limit) break;
  }
  return out;
}

function extractImpactedRepoAliases(
  markdown: string,
  catalog: RepositorySummaryDto[],
  touchedAliases: string[],
  specifiedRepos: RepositorySummaryDto[],
): RepositorySummaryDto[] {
  const byLower = new Map(catalog.map((repo) => [repo.alias.toLowerCase(), repo]));
  const picked: RepositorySummaryDto[] = [];
  const seen = new Set<string>();

  const add = (alias: string) => {
    const repo = byLower.get(alias.trim().toLowerCase());
    if (repo && !seen.has(repo.id)) {
      seen.add(repo.id);
      picked.push(repo);
    }
  };

  const marker = markdown.match(/<!--\s*impacted-repos:\s*([^>]+?)\s*-->/i);
  if (marker?.[1]) {
    for (const part of marker[1].split(/[,，、\s]+/)) {
      if (part.trim()) add(part);
    }
  }
  if (picked.length === 0) {
    for (const repo of specifiedRepos) add(repo.alias);
    for (const alias of touchedAliases) add(alias);
  }
  return picked.slice(0, 8);
}

export const impactAnalysisSkillHandler: RegisteredSkillHandler = {
  id: "impact-analysis",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const [allRequirements, allWorkspaces, allReleases, allRepositories, groups] =
      await Promise.all([
        fetchAllSkillPages<RequirementDto>(
          ctx.apiOrigin,
          "/api/requirements?include_archived=true",
        ),
        fetchAllSkillPages<WorkspaceDto>(ctx.apiOrigin, "/api/workspaces?include_archived=true"),
        fetchAllSkillPages<ReleaseSummaryDto>(ctx.apiOrigin, "/api/releases"),
        fetchAllSkillPages<RepositorySummaryDto>(ctx.apiOrigin, "/api/repositories"),
        fetchRepositoryGroups(ctx.apiOrigin).catch(() => []),
      ]);

    const requirement = resolveTargetRequirement(allRequirements, ctx);
    if (!requirement) {
      const candidates = allRequirements
        .filter((item) => !item.cancelled_at)
        .slice(0, 10)
        .map((item) => `- \`${item.key}\` ${item.title}`)
        .join("\n");
      return {
        markdown: [
          "请指定要执行影响面分析的需求（可通过 `@` 引用需求，或直接写需求编号如 `#35001`）：",
          "",
          candidates || "- 当前暂无活跃需求。",
        ].join("\n"),
        proposals: [],
      };
    }

    const prepStep: ChatAgentStep = {
      id: "skill-impact-prep",
      kind: "tool",
      title: `盘点需求 ${requirement.key} 影响范围与本机仓库`,
      subtitle: "Skill · impact-analysis",
      tool_name: "impact-analysis",
      duration_ms: 0,
      status: "running",
      summary: "正在加载需求正文、同版本需求、业务分组与本机克隆仓库…",
      detail: "",
    };
    const prepStarted = Date.now();
    ctx.emitStep.start(prepStep);

    const linkedWorkspaces = allWorkspaces.filter(
      (ws) => !ws.archived_at && ws.requirement_id === requirement.id,
    );
    const specifiedRepos = resolveSpecifiedRepositories({
      allRepositories,
      linkedWorkspaces,
      ctx,
    });
    const specifiedIdSet = new Set(specifiedRepos.map((repo) => repo.id));
    const analysisMode: "anchored" | "discovery" =
      specifiedRepos.length > 0 ? "anchored" : "discovery";

    const linkedRelease = allReleases.find(
      (rel) => !rel.archived_at && (rel.requirement_ids ?? []).includes(requirement.id),
    );
    const siblingRequirements = linkedRelease
      ? allRequirements
          .filter(
            (req) =>
              req.id !== requirement.id &&
              !req.cancelled_at &&
              (linkedRelease.requirement_ids ?? []).includes(req.id),
          )
          .slice(0, 12)
      : [];

    const state = ctx.loadState();
    const workspaceMounts = buildWorkspaceMountsForRepos(
      linkedWorkspaces,
      allRepositories,
      state.mounts || {},
    );
    const catalogEntries: RepoCatalogEntry[] = allRepositories.map((repo) => ({
      id: repo.id,
      alias: repo.alias,
      remoteUrl: repo.remote_url,
      subpath: repo.subpath || "",
      commitCompareBranch: repo.commit_compare_branch || "production",
      aiSummaryJson: repo.ai_summary_json || "",
    }));
    const [{ readyRepos, missingRepos }, collisionWarnings] = await Promise.all([
      locateSearchableRepos({
        repositories: catalogEntries,
        repositoryPaths: state.repositoryPaths || {},
        localRoot: state.root,
        workspaceMounts,
        ...(specifiedRepos.length > 0
          ? { refreshRepoIds: specifiedRepos.map((repo) => repo.id) }
          : { refreshOrigin: true }),
      }),
      fetchRequirementCollisions(
        ctx.apiOrigin,
        requirement.id,
        specifiedRepos.map((repo) => repo.id),
      ),
    ]);

    const readySpecified = readyRepos.filter((repo) => specifiedIdSet.has(repo.id));
    const missingSpecified = missingRepos.filter((repo) => specifiedIdSet.has(repo.id));
    const readyOther = readyRepos.filter((repo) => !specifiedIdSet.has(repo.id));

    ctx.emitStep.done({
      ...prepStep,
      duration_ms: Math.max(1, Date.now() - prepStarted),
      status: "completed",
      summary:
        analysisMode === "anchored"
          ? `已锚定 ${specifiedRepos.length} 个指定仓（本机可检索 ${readySpecified.length}/${specifiedRepos.length}，同仓活跃碰撞 ${collisionWarnings.length} 条）`
          : `已载入 ${requirement.key}（发现模式 · 本机可检索 ${readyRepos.length}/${allRepositories.length} 仓，同版本需求 ${siblingRequirements.length} 条）`,
      detail: JSON.stringify(
        {
          requirement: { key: requirement.key, title: requirement.title },
          analysisMode,
          specifiedRepos: specifiedRepos.map((r) => r.alias),
          release: linkedRelease?.name || null,
          collisionCount: collisionWarnings.length,
          readyRepos: readyRepos.map((r) => r.alias),
          missingRepos: missingRepos.map((r) => r.alias),
        },
        null,
        2,
      ),
    });

    const coordinatorSettings =
      ctx.resolveSettingsForRole?.("coordinator").settings ?? ctx.settings;
    const workerSettings = ctx.resolveSettingsForRole?.("worker").settings ?? ctx.settings;

    const ledger = new EvidenceLedger();
    const trace = openTrace(
      path.join(
        ctx.home,
        "reviews",
        "impact-analysis",
        `${requirement.id}-${randomUUID().slice(0, 8)}`,
      ),
      [ctx.home, state.root].filter(Boolean),
    );
    let workerTokensUsed = 0;
    const budget: LoopBudget = {
      tokens: 0,
      deadline: Date.now() + (doc.manifest.budget.timeoutMs ?? 240_000),
      reserveMs: 45_000,
      toolRounds: 0,
      maxTokens: doc.manifest.budget.maxTokens ?? 280_000,
      maxToolRounds: doc.manifest.budget.maxRounds ?? 35,
    };

    const tools = readyRepos.length
      ? [
          ...createCoordinatorSearchTools({
            readyRepos,
            missingRepos,
            ledger,
          }),
          createAnalyzeReposBatchTool({
            settings: workerSettings,
            readyRepos,
            parentBudget: budget,
            globalLedger: ledger,
            signal: ctx.signal,
            trace: trace.write,
            recorder: ctx.recorder,
            parentAgentId: "skill:impact-analysis",
            emitStep: ctx.emitStep,
            onTokens: (tokens) => {
              workerTokensUsed += tokens;
            },
          }),
        ]
      : [];

    const userPrompt = JSON.stringify(
      {
        analysisMode,
        requirement: {
          id: requirement.id,
          key: requirement.key,
          title: requirement.title,
          content_md: (requirement.content_md || "").slice(0, 5000),
          acceptance_items: (requirement.acceptance_items ?? []).map((item) => ({
            content: item.content,
            checked: Boolean(item.checked_at),
          })),
        },
        userExtraQuestion: ctx.userMessage.replace(/^\/impact-analysis(?:\s+|$)/i, "").trim(),
        existingWorkspaces: linkedWorkspaces.map((ws) => ws.slug),
        specifiedRepos: specifiedRepos.map((repo) => {
          const ready = readySpecified.find((r) => r.id === repo.id);
          const missing = missingSpecified.find((r) => r.id === repo.id);
          const profile = ready?.profile ?? missing?.profile ?? null;
          return {
            alias: repo.alias,
            localStatus: ready ? "ready" : "missing",
            ...(ready ? { branch: ready.branch, source: ready.source } : {}),
            ...(missing ? { reason: missing.reason } : {}),
            ...(profile
              ? {
                  domain: profile.domain,
                  role: profile.role,
                  summary: profile.summary.slice(0, 220),
                  strongHints: profile.matchHints.strong.slice(0, 10),
                }
              : { hasProfile: false }),
          };
        }),
        collisionWarnings: collisionWarnings.slice(0, 10).map((item) => ({
          requirement_key: item.requirement_key,
          requirement_title: item.requirement_title,
          shared_repositories: item.shared_repository_aliases,
          release_name: item.release_name ?? null,
          overlapping_code_anchors: item.overlapping_code_anchors ?? [],
        })),
        schedule: linkedRelease
          ? {
              release_name: linkedRelease.name,
              release_date: linkedRelease.release_date,
              sibling_requirements: siblingRequirements.map((r) => ({
                key: r.key,
                title: r.title,
              })),
            }
          : null,
        repositoryGroups: groups.map((g) => ({
          name: g.name,
          description: g.description,
          primary: g.members.filter((m) => m.is_primary).map((m) => m.alias),
          secondary: g.members.filter((m) => !m.is_primary).map((m) => m.alias),
        })),
        ...(analysisMode === "anchored"
          ? {
              otherCatalogRepos: [
                ...readyOther.map((repo) => ({
                  alias: repo.alias,
                  localStatus: "ready",
                  ...(repo.profile
                    ? {
                        domain: repo.profile.domain,
                        role: repo.profile.role,
                        summary: repo.profile.summary.slice(0, 140),
                      }
                    : {}),
                })),
                ...missingRepos
                  .filter((repo) => !specifiedIdSet.has(repo.id))
                  .map((repo) => ({
                    alias: repo.alias,
                    localStatus: "missing",
                    ...(repo.profile
                      ? { domain: repo.profile.domain, summary: repo.profile.summary.slice(0, 120) }
                      : {}),
                  })),
              ],
            }
          : {
              readyRepos: readyRepos.map((repo) => ({
                alias: repo.alias,
                branch: repo.branch,
                ...(repo.profile
                  ? {
                      domain: repo.profile.domain,
                      role: repo.profile.role,
                      summary: repo.profile.summary.slice(0, 200),
                      strongHints: repo.profile.matchHints.strong.slice(0, 10),
                    }
                  : { hasProfile: false }),
              })),
              missingRepos: missingRepos.map((repo) => ({
                alias: repo.alias,
                reason: repo.reason,
                ...(repo.profile
                  ? { domain: repo.profile.domain, summary: repo.profile.summary.slice(0, 140) }
                  : {}),
              })),
            }),
      },
      null,
      2,
    );

    const onStep = createLoopStepForwarder(ctx.emitStep, {
      idPrefix: "skill-impact-step",
      subtitle: "Skill · impact-analysis",
      title: (name) => (name === "analyze_repos" ? "并发深挖候选仓库源码" : `调用工具：${name}`),
      summary: (_name, args) => JSON.stringify(args).slice(0, 140),
      detailMaxChars: 2500,
      includeArgsInDetail: false,
    });

    type ImpactGraphState = {
      rawBody: string;
      cleanedBody: string;
      verification?: EvidenceVerificationReport;
      reflectionsRun: number;
      impactedRepoAliases: string[];
      structured?: PredevAnalysisStructured;
      persisted: boolean;
      persistError: string;
      markdown: string;
    };

    const proposals: ChatActionProposal[] = [];
    let impactedRepos: RepositorySummaryDto[] = [];

    const graph = new StateGraph<ImpactGraphState>("impact-analysis-workflow", {
      source: {
        file: "frontend/client/skills/builtin/impact-analysis/skill.ts",
        fn: "impactAnalysisSkillHandler.executeFromChat",
      },
    })
      .addNode(
        "supervisor_analyze",
        async () => {
          const outcome = await runAgentLoop({
            settings: coordinatorSettings,
            system: doc.prompt || getBuiltinSkillDocument("impact-analysis").prompt,
            user: composeSkillUserContent(userPrompt, ctx),
            tools,
            budget,
            trace: trace.write,
            recorder: ctx.recorder,
            agentMeta: {
              agentId: "skill:impact-analysis",
              role: "supervisor",
              ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
            },
            onStep,
            onContentDelta: ctx.onTextDelta,
            streamResponses: true,
            doomLoopGuard: true,
            signal: ctx.signal,
          });
          return {
            rawBody: outcome.content.trim() || `已完成需求 **${requirement.key}** 的影响面分析。`,
          };
        },
        {
          label: "Supervisor 影响面取证与分析",
          role: "supervisor",
          source: {
            file: "frontend/client/skills/builtin/impact-analysis/skill.ts",
            fn: "impactAnalysisSkillHandler.supervisor_analyze",
          },
        },
      )
      .addNode(
        "critic_reflect",
        async (graphState) => {
          const markerMatch = graphState.rawBody.match(/<!--\s*impacted-repos:[^>]*-->/i);
          const predevMetaMatch = graphState.rawBody.match(
            /<!--\s*predev-meta:\s*\{[\s\S]*?\}\s*-->/i,
          );
          const reflected = await runGroundedReflection({
            draftMarkdown: graphState.rawBody,
            ledger,
            readyRepos,
            settings: coordinatorSettings,
            question: `分析需求 ${requirement.key} ${requirement.title} 的代码影响面`,
            budget,
            maxReflections: 1,
            recorder: ctx.recorder,
            agentId: "critic:impact-analysis",
            parentAgentId: "skill:impact-analysis",
            signal: ctx.signal,
          });
          let bodyWithMarkers = reflected.markdown;
          if (markerMatch && !/<!--\s*impacted-repos:/i.test(bodyWithMarkers)) {
            bodyWithMarkers = `${bodyWithMarkers}\n${markerMatch[0]}`;
          }
          if (predevMetaMatch && !/<!--\s*predev-meta:/i.test(bodyWithMarkers)) {
            bodyWithMarkers = `${bodyWithMarkers}\n${predevMetaMatch[0]}`;
          }
          impactedRepos = extractImpactedRepoAliases(
            bodyWithMarkers,
            allRepositories,
            reflected.verification.touchedRepos,
            specifiedRepos,
          );
          const extracted = extractPredevAnalysisFromMarkdown({
            markdown: bodyWithMarkers,
            mode: analysisMode,
            specifiedRepos: specifiedRepos.map((repo) => repo.alias),
            impactedRepos: impactedRepos.map((repo) => repo.alias),
            knownRepoAliases: allRepositories.map((repo) => repo.alias),
            verifiedCodeAnchors: collectVerifiedCodeAnchors(ledger),
            collisions: collisionWarnings,
            verification: {
              touched_repos: reflected.verification.touchedRepos.length,
              touched_files: reflected.verification.touchedFilesCount,
              verified_refs: reflected.verification.verifiedCount,
              total_refs: reflected.verification.totalRefsChecked,
            },
          });
          ctx.recorder?.emit({
            agentId: "skill:impact-analysis",
            kind: "evidence_ledger",
            title: `影响面分析证据核验（通过 ${reflected.verification.verifiedCount}/${reflected.verification.totalRefsChecked}）`,
            source: {
              file: "frontend/client/skills/builtin/impact-analysis/skill.ts",
              fn: "impactAnalysisSkillHandler.critic_reflect",
            },
            data: {
              requirementKey: requirement.key,
              analysisMode,
              verification: reflected.verification,
              observedEntries: ledger.entries(),
              reflectionsRun: reflected.reflectionsRun,
            },
          });
          return {
            rawBody: bodyWithMarkers,
            cleanedBody: extracted.cleanedMarkdown,
            verification: reflected.verification,
            reflectionsRun: reflected.reflectionsRun,
            impactedRepoAliases: impactedRepos.map((r) => r.alias),
            structured: extracted.structured,
          };
        },
        {
          label: "Critic 证据核验与反思修订",
          role: "critic",
          source: {
            file: "frontend/client/runtime/ai/reflection.ts",
            fn: "runGroundedReflection",
          },
        },
      )
      .addNode(
        "propose_workspace",
        () => {
          const usedSlugs = allWorkspaces.map((ws) => ws.slug);
          const slug = deriveWorkspaceSlug(requirement.key, usedSlugs);
          const kind: "local" | "virtual" = state.root ? "local" : "virtual";
          const defaultBranch = `feat/${requirement.key.replace(/^#/, "").toLowerCase()}`;
          const proposal: ChatActionProposal = {
            intent: "create_workspace",
            title: `${kind === "local" ? "按影响面生成本地 Workspace" : "按影响面创建虚拟 Workspace"}：${slug}`,
            payload: {
              slug,
              description: requirement.title,
              kind,
              requirement_id: requirement.id,
              repositories: impactedRepos.map((repo) => ({
                repository_id: repo.id,
                alias: repo.alias,
                branch: defaultBranch,
                from_ref: repo.commit_compare_branch || "production",
                mode: "worktree" as const,
                subpath: repo.subpath || "",
              })),
            },
            preview: {
              requirement_key: requirement.key,
              requirement_title: requirement.title,
              local_root: state.root,
              target_path:
                kind === "local" && state.root ? path.join(state.root, `cw-${slug}`) : "",
              missing_root: kind === "local" && !state.root,
            },
          };
          proposals.push(proposal);
          ctx.emitProposal(proposal);
        },
        {
          label: "生成 Workspace 建仓确认卡片",
          role: "planner",
          source: {
            file: "frontend/client/skills/builtin/impact-analysis/skill.ts",
            fn: "impactAnalysisSkillHandler.propose_workspace",
          },
        },
      )
      .addNode(
        "finalize_report",
        async (graphState) => {
          const verification =
            graphState.verification ??
            ledger.verifyMarkdownCitations(graphState.rawBody, readyRepos);
          const structured = graphState.structured;
          const footerLines = [
            "---",
            "",
            "### 影响面覆盖与证据校验",
            `- **目标需求**：\`${requirement.key}\` ${requirement.title}${linkedRelease ? `（排期：${linkedRelease.name}）` : "（待排期）"}`,
            `- **分析模式**：${
              analysisMode === "anchored"
                ? `锚定指定多仓（${specifiedRepos.map((r) => `\`${r.alias}\``).join("、")}）`
                : "全库仓库画像发现模式"
            }`,
            `- **本机可检索仓库**：${readyRepos.length}/${allRepositories.length} 个${
              missingRepos.length
                ? `（未克隆：${missingRepos
                    .slice(0, 6)
                    .map((r) => `[\`${r.alias}\`](/repositories/${r.id})`)
                    .join("、")}）`
                : ""
            }`,
            `- **建议受影响仓库**：${impactedRepos.length ? impactedRepos.map((r) => `\`${r.alias}\``).join("、") : "需结合业务确认"}`,
          ];
          if (structured?.suggested_extra_repos.length) {
            footerLines.push(
              `- **反向检漏提醒**：疑似漏选上下游仓 ${structured.suggested_extra_repos
                .map((r) => `\`${r.alias}\`（${r.reason}）`)
                .join("；")}`,
            );
          }
          if (collisionWarnings.length > 0) {
            footerLines.push(
              `- **同仓活跃需求碰撞**：发现 ${collisionWarnings.length} 条并行活跃需求（${collisionWarnings
                .slice(0, 4)
                .map((item) => `\`${item.requirement_key}\` ${item.requirement_title}`)
                .join("、")}）`,
            );
          }
          footerLines.push(
            `- **证据账本**：实读 ${verification.touchedRepos.length} 仓 / ${verification.touchedFilesCount} 文件，坐标核验通过 ${verification.verifiedCount}/${verification.totalRefsChecked} 处。`,
          );
          if (verification.unverifiedRefs.length) {
            footerLines.push(
              `- **未核实坐标提示**：${verification.unverifiedRefs
                .slice(0, 6)
                .map((item) => `${item.raw}（${item.reason}）`)
                .join("；")}`,
            );
          }

          let persisted = false;
          let persistError = "";
          const baseMarkdown = [graphState.cleanedBody, "", ...footerLines].join("\n");
          try {
            const saveRes = await clientBackendFetch(
              ctx.apiOrigin,
              `/api/requirements/${encodeURIComponent(requirement.id)}/predev-analysis`,
              {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  markdown: baseMarkdown,
                  analysis_json: structured ? JSON.stringify(structured) : "",
                }),
              },
            );
            if (saveRes.ok) {
              persisted = true;
            } else {
              persistError = `HTTP ${saveRes.status}`;
            }
          } catch (failure) {
            persistError = failure instanceof Error ? failure.message : "网络异常";
          }

          const finalFooter = persisted
            ? "- **沉淀状态**：已自动保存至需求详情页，并将在生成 `.cwm-handoff.md` 时自动注入 Coding Agent 上下文。"
            : `- **沉淀状态**：未能自动写回需求详情（${persistError || "未知原因"}），当前报告仍保留在本会话中。`;

          return {
            persisted,
            persistError,
            markdown: `${baseMarkdown}\n${finalFooter}`,
          };
        },
        {
          label: "输出影响面终稿并沉淀至需求实体",
          role: "workflow",
          source: {
            file: "frontend/client/skills/builtin/impact-analysis/skill.ts",
            fn: "impactAnalysisSkillHandler.finalize_report",
          },
        },
      )
      .addEdge(GRAPH_START, "supervisor_analyze")
      .addEdge("supervisor_analyze", "critic_reflect", "进入 Critic 证据核验")
      .addConditionalEdges(
        "critic_reflect",
        () =>
          linkedWorkspaces.length === 0 && impactedRepos.length > 0
            ? { next: "propose_workspace", label: "未建 Workspace → 生成创建卡片" }
            : { next: "finalize_report", label: "已有 Workspace 或无候选仓 → 直接收口" },
        {
          propose_workspace: "propose_workspace",
          finalize_report: "finalize_report",
        },
      )
      .addEdge("propose_workspace", "finalize_report")
      .addEdge("finalize_report", GRAPH_END);

    const graphResult = await graph.invoke(
      {
        rawBody: "",
        cleanedBody: "",
        reflectionsRun: 0,
        impactedRepoAliases: [],
        persisted: false,
        persistError: "",
        markdown: "",
      },
      {
        threadId: `impact-analysis-${requirement.id}-${randomUUID().slice(0, 6)}`,
        checkpointer: new FileCheckpointer<ImpactGraphState>(ctx.home),
        recorder: ctx.recorder,
        agentId: "skill:impact-analysis",
        parentAgentId: ctx.parentAgentId,
        signal: ctx.signal,
      },
    );

    const verification =
      graphResult.state.verification ??
      ledger.verifyMarkdownCitations(graphResult.state.rawBody, readyRepos);

    return {
      markdown: graphResult.state.markdown,
      proposals,
      usageTokens: budget.tokens + workerTokensUsed,
      data: {
        requirementId: requirement.id,
        analysisMode,
        specifiedRepositories: specifiedRepos.map((r) => r.alias),
        impactedRepositories: impactedRepos.map((r) => r.alias),
        structured: graphResult.state.structured ?? null,
        persisted: graphResult.state.persisted,
        verification,
        reflectionsRun: graphResult.state.reflectionsRun,
        threadId: graphResult.threadId,
      },
    };
  },
};
