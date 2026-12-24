import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  deriveFallbackDraftTitle,
  EvidenceLedger,
  extractRequirementDraftFromMarkdown,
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
  type PredevCollisionWarning,
  type RepoCatalogEntry,
  type RequirementDraftExtracted,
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
  type RepositorySummaryDto,
} from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";
import { createAnalyzeReposBatchTool } from "../code-search/repo-worker.ts";

type WorkspaceSummaryDto = {
  id: string;
  slug: string;
  archived_at?: string | null;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveDraftRepositories(
  allRepositories: RepositorySummaryDto[],
  ctx: SkillChatInvocation,
): RepositorySummaryDto[] {
  const byId = new Map(allRepositories.map((r) => [r.id.toLowerCase(), r]));
  const byAlias = new Map(allRepositories.map((r) => [r.alias.toLowerCase(), r]));
  const picked: RepositorySummaryDto[] = [];
  const seen = new Set<string>();

  const add = (token: string | undefined) => {
    const clean = String(token || "")
      .trim()
      .replace(/^@/, "")
      .toLowerCase();
    if (!clean) return;
    const matched = byId.get(clean) || byAlias.get(clean);
    if (matched && !seen.has(matched.id)) {
      seen.add(matched.id);
      picked.push(matched);
    }
  };

  for (const mention of ctx.mentions) {
    if (mention.type === "repository") {
      add(mention.id);
      add(mention.label);
    }
  }

  const paramRepos = ctx.params?.repositories;
  if (Array.isArray(paramRepos)) {
    for (const item of paramRepos) add(String(item || ""));
  } else if (typeof paramRepos === "string" && paramRepos.trim()) {
    for (const part of paramRepos.split(/[,，、\s]+/)) add(part);
  }
  if (typeof ctx.params?.repository === "string") {
    add(ctx.params.repository);
  }

  // Fallback: match registered repository aliases explicitly written in userMessage
  const rawMessage = ctx.userMessage || "";
  if (rawMessage) {
    for (const repo of allRepositories) {
      if (seen.has(repo.id) || repo.alias.length < 3) continue;
      const pattern = new RegExp(
        `(?:^|[^A-Za-z0-9._-])@?${escapeRegExp(repo.alias)}(?=$|[^A-Za-z0-9._-])`,
        "i",
      );
      if (pattern.test(rawMessage)) {
        seen.add(repo.id);
        picked.push(repo);
      }
    }
  }

  return picked;
}

function extractExplicitRequirementKey(ctx: SkillChatInvocation): string {
  const fromParam =
    typeof ctx.params?.requirement_key === "string"
      ? ctx.params.requirement_key.trim()
      : typeof ctx.params?.key === "string"
        ? ctx.params.key.trim()
        : "";
  if (fromParam) return fromParam;
  const match = ctx.userMessage.match(/(?:^|\s)(#\d{3,10})(?=$|\s|[，。,；;])/);
  return match?.[1] || "";
}

async function fetchNextDraftKey(apiOrigin: string): Promise<string> {
  const res = await clientBackendFetch(apiOrigin, "/api/requirements/next-draft-key").catch(
    () => null,
  );
  if (!res?.ok) return "D-001";
  const body = (await res.json().catch(() => null)) as { key?: string } | null;
  return body?.key?.trim() || "D-001";
}

async function fetchCollisionsByRepoIds(
  apiOrigin: string,
  repoIds: string[],
): Promise<PredevCollisionWarning[]> {
  if (!repoIds.length) return [];
  const query = new URLSearchParams({ repository_ids: repoIds.join(",") });
  const res = await clientBackendFetch(
    apiOrigin,
    `/api/requirements/collisions?${query.toString()}`,
  ).catch(() => null);
  if (!res?.ok) return [];
  const body = (await res.json().catch(() => null)) as { items?: unknown } | null;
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

function isTemporaryKey(key: string): boolean {
  return /^(?:D-\d+|DRAFT-)/i.test(key.trim());
}

export const requirementDraftSkillHandler: RegisteredSkillHandler = {
  id: "requirement-draft",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const rawUserInput = ctx.userMessage.replace(/^\/requirement-draft(?:\s+|$)/i, "").trim();
    const paramTitle = typeof ctx.params?.title === "string" ? ctx.params.title.trim() : "";
    const paramContent =
      typeof ctx.params?.requirement_content === "string"
        ? ctx.params.requirement_content.trim()
        : typeof ctx.params?.content_md === "string"
          ? ctx.params.content_md.trim()
          : typeof ctx.params?.query === "string"
            ? ctx.params.query.trim()
            : "";

    const fallbackTitle = paramTitle || deriveFallbackDraftTitle(rawUserInput || paramContent);
    const rawContentForPrompt = paramContent || rawUserInput;

    if (!rawContentForPrompt) {
      return {
        markdown:
          "请提供要录入的需求想法或原始内容（可附带 `@仓库` 指定代码仓），例如：\n\n`录入需求：新品准入的审核流程接入企微应用消息，关联仓库：@supply-goods-ms`",
        proposals: [],
      };
    }

    const prepStep: ChatAgentStep = {
      id: "skill-req-draft-prep",
      kind: "tool",
      title: `盘点目标仓库与同仓碰撞（${fallbackTitle.slice(0, 32)}）`,
      subtitle: "Skill · requirement-draft",
      tool_name: "requirement-draft",
      duration_ms: 0,
      status: "running",
      summary: "正在定位本机可检索仓库、仓库画像与同仓活跃需求碰撞…",
      detail: "",
    };
    const prepStarted = Date.now();
    ctx.emitStep.start(prepStep);

    const [allRepositories, allWorkspaces, groups, nextDraftKey] = await Promise.all([
      fetchAllSkillPages<RepositorySummaryDto>(ctx.apiOrigin, "/api/repositories"),
      fetchAllSkillPages<WorkspaceSummaryDto>(
        ctx.apiOrigin,
        "/api/workspaces?include_archived=true",
      ),
      fetchRepositoryGroups(ctx.apiOrigin).catch(() => []),
      fetchNextDraftKey(ctx.apiOrigin),
    ]);

    const explicitKey = extractExplicitRequirementKey(ctx);
    const specifiedRepos = resolveDraftRepositories(allRepositories, ctx);
    const specifiedIdSet = new Set(specifiedRepos.map((repo) => repo.id));
    const analysisMode: "anchored" | "discovery" =
      specifiedRepos.length > 0 ? "anchored" : "discovery";

    const state = ctx.loadState();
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
        workspaceMounts: [],
        ...(specifiedRepos.length > 0
          ? { refreshRepoIds: specifiedRepos.map((repo) => repo.id) }
          : { refreshOrigin: true }),
      }),
      fetchCollisionsByRepoIds(
        ctx.apiOrigin,
        specifiedRepos.map((r) => r.id),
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
          ? `已锚定 ${specifiedRepos.length} 个仓库（本机可检索 ${readySpecified.length}/${specifiedRepos.length}，同仓活跃碰撞 ${collisionWarnings.length} 条）`
          : `未显式指定仓库，进入发现模式（本机可检索 ${readyRepos.length}/${allRepositories.length} 仓）`,
      detail: JSON.stringify(
        {
          analysisMode,
          fallbackTitle,
          explicitKey: explicitKey || nextDraftKey,
          specifiedRepos: specifiedRepos.map((r) => r.alias),
          readyRepos: readyRepos.map((r) => r.alias),
          missingRepos: missingRepos.map((r) => r.alias),
          collisionCount: collisionWarnings.length,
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
      path.join(ctx.home, "reviews", "requirement-draft", `${randomUUID().slice(0, 10)}`),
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
            parentAgentId: "skill:requirement-draft",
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
        draftInput: {
          suggestedTitle: fallbackTitle,
          explicitKey: explicitKey || "",
          nextDraftKey,
          rawUserContent: rawContentForPrompt.slice(0, 6000),
        },
        specifiedRepos: specifiedRepos.map((repo) => {
          const ready = readySpecified.find((r) => r.id === repo.id);
          const missing = missingSpecified.find((r) => r.id === repo.id);
          const profile = ready?.profile ?? missing?.profile ?? null;
          return {
            alias: repo.alias,
            localStatus: ready ? "ready" : "missing",
            ...(ready ? { branch: ready.branch } : {}),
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
        collisionWarnings: collisionWarnings.slice(0, 8).map((item) => ({
          requirement_key: item.requirement_key,
          requirement_title: item.requirement_title,
          shared_repositories: item.shared_repository_aliases,
          release_name: item.release_name ?? null,
        })),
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
      idPrefix: "skill-req-draft-step",
      subtitle: "Skill · requirement-draft",
      title: (name) => (name === "analyze_repos" ? "并发深挖目标仓库源码" : `调用工具：${name}`),
      summary: (_name, args) => JSON.stringify(args).slice(0, 140),
      detailMaxChars: 2500,
      includeArgsInDetail: false,
    });

    type DraftGraphState = {
      rawBody: string;
      extracted?: RequirementDraftExtracted;
      verification?: EvidenceVerificationReport;
      reflectionsRun: number;
      markdown: string;
    };

    const proposals: ChatActionProposal[] = [];

    const graph = new StateGraph<DraftGraphState>("requirement-draft-workflow", {
      source: {
        file: "frontend/client/skills/builtin/requirement-draft/skill.ts",
        fn: "requirementDraftSkillHandler.executeFromChat",
      },
    })
      .addNode(
        "supervisor_draft",
        async () => {
          const outcome = await runAgentLoop({
            settings: coordinatorSettings,
            system: doc.prompt || getBuiltinSkillDocument("requirement-draft").prompt,
            user: composeSkillUserContent(userPrompt, ctx),
            tools,
            budget,
            trace: trace.write,
            recorder: ctx.recorder,
            agentMeta: {
              agentId: "skill:requirement-draft",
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
            rawBody: outcome.content.trim() || `## 背景\n${rawContentForPrompt}`,
          };
        },
        {
          label: "Supervisor 源码调研与需求起草",
          role: "supervisor",
          source: {
            file: "frontend/client/skills/builtin/requirement-draft/skill.ts",
            fn: "requirementDraftSkillHandler.supervisor_draft",
          },
        },
      )
      .addNode(
        "critic_reflect",
        async (graphState) => {
          const metaMatch = graphState.rawBody.match(
            /<!--\s*requirement-draft:\s*\{[\s\S]*?\}\s*-->/i,
          );
          const reflected = await runGroundedReflection({
            draftMarkdown: graphState.rawBody,
            ledger,
            readyRepos,
            settings: coordinatorSettings,
            question: `基于真实源码起草需求「${fallbackTitle}」的背景、目标、内容、实现方案与验收标准`,
            budget,
            maxReflections: 1,
            recorder: ctx.recorder,
            agentId: "critic:requirement-draft",
            parentAgentId: "skill:requirement-draft",
            signal: ctx.signal,
          });
          let bodyWithMeta = reflected.markdown;
          if (metaMatch && !/<!--\s*requirement-draft:/i.test(bodyWithMeta)) {
            bodyWithMeta = `${bodyWithMeta}\n${metaMatch[0]}`;
          }
          const extracted = extractRequirementDraftFromMarkdown({
            markdown: bodyWithMeta,
            fallbackTitle,
            fallbackKey: explicitKey || nextDraftKey,
            mode: analysisMode,
            specifiedRepos: specifiedRepos.map((r) => r.alias),
            knownRepoAliases: allRepositories.map((r) => r.alias),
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
            agentId: "skill:requirement-draft",
            kind: "evidence_ledger",
            title: `需求起草代码坐标核验（通过 ${reflected.verification.verifiedCount}/${reflected.verification.totalRefsChecked}）`,
            source: {
              file: "frontend/client/skills/builtin/requirement-draft/skill.ts",
              fn: "requirementDraftSkillHandler.critic_reflect",
            },
            data: {
              title: extracted.title,
              analysisMode,
              verification: reflected.verification,
              observedEntries: ledger.entries(),
              reflectionsRun: reflected.reflectionsRun,
            },
          });
          return {
            rawBody: bodyWithMeta,
            extracted,
            verification: reflected.verification,
            reflectionsRun: reflected.reflectionsRun,
          };
        },
        {
          label: "Critic 证据核验与需求结构解析",
          role: "critic",
          source: {
            file: "frontend/client/runtime/ai/reflection.ts",
            fn: "runGroundedReflection",
          },
        },
      )
      .addNode(
        "propose_creation_card",
        (graphState) => {
          const extracted = graphState.extracted;
          if (!extracted) return;

          const reqKey = extracted.key || explicitKey || nextDraftKey;
          const byAliasLower = new Map(
            allRepositories.map((repo) => [repo.alias.toLowerCase(), repo]),
          );
          const targetRepos: RepositorySummaryDto[] = [];
          const seenRepoIds = new Set<string>();
          const addRepo = (repo: RepositorySummaryDto | undefined) => {
            if (!repo || seenRepoIds.has(repo.id)) return;
            seenRepoIds.add(repo.id);
            targetRepos.push(repo);
          };
          for (const repo of specifiedRepos) addRepo(repo);
          for (const alias of extracted.impactedRepos)
            addRepo(byAliasLower.get(alias.toLowerCase()));

          const reqPayload: Record<string, unknown> = {
            key: reqKey,
            title: extracted.title,
            content_md: extracted.requirementContentMd,
            acceptance_items: extracted.acceptanceItems,
            predev_analysis_md: extracted.cleanedMarkdown,
            predev_analysis_json: JSON.stringify(extracted.structured),
          };

          if (targetRepos.length > 0) {
            const usedSlugs = allWorkspaces.map((ws) => ws.slug);
            const slug = deriveWorkspaceSlug(reqKey, usedSlugs);
            const wsKind: "local" | "virtual" =
              state.root && !isTemporaryKey(reqKey) ? "local" : "virtual";
            const defaultBranch = `feat/${reqKey.replace(/^#/, "").toLowerCase()}`;
            const targetPath =
              wsKind === "local" && state.root ? path.join(state.root, `cw-${slug}`) : "";

            const proposal: ChatActionProposal = {
              intent: "task_plan",
              title: `创建需求 ${reqKey} 并生成${wsKind === "local" ? "本地" : "虚拟"} Workspace`,
              payload: {
                summary: `基于源码调研结果创建需求「${extracted.title}」（含背景/目标/内容/现状与预计方案/改动文件/验收标准及前置分析锚点），并同步关联 ${targetRepos.map((r) => r.alias).join("、")}。`,
                tasks: [
                  {
                    id: "t1",
                    intent: "create_requirement",
                    title: `创建需求 ${reqKey}：${extracted.title}`,
                    depends_on: [],
                    enabled: true,
                    requires_confirm: false,
                    payload: reqPayload,
                    preview: {
                      acceptance_count: extracted.acceptanceItems.length,
                    },
                    status: "pending",
                    result: {},
                    error_message: "",
                  },
                  {
                    id: "t2",
                    intent: "create_workspace",
                    title: `${wsKind === "local" ? "生成本地 Workspace 并挂载" : "创建虚拟 Workspace"}：${slug}`,
                    depends_on: ["t1"],
                    enabled: true,
                    requires_confirm: false,
                    payload: {
                      slug,
                      description: extracted.title,
                      kind: wsKind,
                      requirement_id: null,
                      requirement_ref: "$task:t1",
                      repositories: targetRepos.map((repo) => ({
                        repository_id: repo.id,
                        alias: repo.alias,
                        branch: defaultBranch,
                        from_ref: repo.commit_compare_branch || "production",
                        mode: "worktree" as const,
                        subpath: repo.subpath || "",
                      })),
                    },
                    preview: {
                      requirement_key: reqKey,
                      requirement_title: extracted.title,
                      requirement_ref: "$task:t1",
                      local_root: state.root,
                      target_path: targetPath,
                      missing_root: wsKind === "local" && !state.root,
                    },
                    status: "pending",
                    result: {},
                    error_message: "",
                  },
                ],
              },
              preview: {
                total_tasks: 2,
                has_confirm_gates: false,
                steps: [
                  { id: "t1", intent: "create_requirement", title: `创建需求 ${reqKey}` },
                  { id: "t2", intent: "create_workspace", title: `关联 Workspace：${slug}` },
                ],
              },
            };
            proposals.push(proposal);
            ctx.emitProposal(proposal);
            return;
          }

          const singleProposal: ChatActionProposal = {
            intent: "create_requirement",
            title: `创建需求 ${reqKey}：${extracted.title}`,
            payload: reqPayload,
            preview: {
              acceptance_count: extracted.acceptanceItems.length,
            },
          };
          proposals.push(singleProposal);
          ctx.emitProposal(singleProposal);
        },
        {
          label: "生成预填完整的需求与 Workspace 确认卡片",
          role: "planner",
          source: {
            file: "frontend/client/skills/builtin/requirement-draft/skill.ts",
            fn: "requirementDraftSkillHandler.propose_creation_card",
          },
        },
      )
      .addNode(
        "finalize_draft",
        (graphState) => {
          const verification =
            graphState.verification ??
            ledger.verifyMarkdownCitations(graphState.rawBody, readyRepos);
          const extracted = graphState.extracted;
          const footerLines = [
            "---",
            "",
            "### 源码调研与卡片预填摘要",
            `- **提炼标题**：${extracted?.title || fallbackTitle}`,
            `- **调研范围**：${
              analysisMode === "anchored"
                ? `锚定指定仓库 ${specifiedRepos
                    .map((r) => {
                      const ready = readySpecified.find((item) => item.id === r.id);
                      const refLabel = ready?.branch
                        ? `@${ready.branch}${ready.headSha ? ` (${ready.headSha})` : ""}`
                        : "";
                      return `\`${r.alias}${refLabel}\``;
                    })
                    .join("、")}（本机可检索 ${readySpecified.length}/${specifiedRepos.length}）`
                : `发现模式（本机可检索 ${readyRepos.length}/${allRepositories.length} 仓）`
            }`,
            `- **代码证据核验**：实读 ${verification.touchedRepos.length} 仓 / ${verification.touchedFilesCount} 文件，坐标核验通过 ${verification.verifiedCount}/${verification.totalRefsChecked} 处。`,
            `- **已预填验收标准**：${extracted?.acceptanceItems.length ?? 0} 条（可在下方卡片内展开微调后一键落库，前置分析锚点将随需求同步沉淀）。`,
          ];
          if (missingSpecified.length > 0) {
            footerLines.push(
              `- **未克隆提示**：指定仓库 ${missingSpecified.map((r) => `\`${r.alias}\``).join("、")} 尚未在当前电脑克隆，对应代码逻辑未能实读，建议克隆后再核验。`,
            );
          }
          if (extracted?.structured.suggested_extra_repos.length) {
            footerLines.push(
              `- **反向检漏提醒**：疑似涉及上下游仓库 ${extracted.structured.suggested_extra_repos
                .map((r) => `\`${r.alias}\`（${r.reason}）`)
                .join("；")}`,
            );
          }
          if (collisionWarnings.length > 0) {
            footerLines.push(
              `- **同仓活跃需求碰撞**：发现 ${collisionWarnings.length} 条并行活跃需求共用仓库（${collisionWarnings
                .slice(0, 4)
                .map((c) => `\`${c.requirement_key}\` ${c.requirement_title}`)
                .join("、")}）`,
            );
          }
          if (verification.unverifiedRefs.length) {
            footerLines.push(
              `- **未核实坐标提示**：${verification.unverifiedRefs
                .slice(0, 6)
                .map((item) => `${item.raw}（${item.reason}）`)
                .join("；")}`,
            );
          }
          return {
            markdown: [extracted?.cleanedMarkdown || graphState.rawBody, "", ...footerLines].join(
              "\n",
            ),
          };
        },
        {
          label: "输出代码校验版需求终稿与摘要",
          role: "workflow",
          source: {
            file: "frontend/client/skills/builtin/requirement-draft/skill.ts",
            fn: "requirementDraftSkillHandler.finalize_draft",
          },
        },
      )
      .addEdge(GRAPH_START, "supervisor_draft")
      .addEdge("supervisor_draft", "critic_reflect", "进入 Critic 代码坐标核验")
      .addEdge("critic_reflect", "propose_creation_card", "生成预填确认卡片")
      .addEdge("propose_creation_card", "finalize_draft")
      .addEdge("finalize_draft", GRAPH_END);

    const graphResult = await graph.invoke(
      {
        rawBody: "",
        reflectionsRun: 0,
        markdown: "",
      },
      {
        threadId: `requirement-draft-${randomUUID().slice(0, 8)}`,
        checkpointer: new FileCheckpointer<DraftGraphState>(ctx.home),
        recorder: ctx.recorder,
        agentId: "skill:requirement-draft",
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
        analysisMode,
        title: graphResult.state.extracted?.title || fallbackTitle,
        specifiedRepositories: specifiedRepos.map((r) => r.alias),
        impactedRepositories: graphResult.state.extracted?.impactedRepos ?? [],
        acceptanceCount: graphResult.state.extracted?.acceptanceItems.length ?? 0,
        verification,
        reflectionsRun: graphResult.state.reflectionsRun,
        threadId: graphResult.threadId,
      },
    };
  },
};
