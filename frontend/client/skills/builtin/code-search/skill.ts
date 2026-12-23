import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  completeChat,
  estimateTokens,
  EvidenceLedger,
  FileCheckpointer,
  GRAPH_END,
  GRAPH_START,
  locateSearchableRepos,
  MAX_DURATION_MS,
  openTrace,
  runAgentLoop,
  runGroundedReflection,
  StateGraph,
  validateGitRef,
  type ChatAgentStep,
  type EvidenceVerificationReport,
  type LoopBudget,
  type MissingRepo,
  type SearchableRepo,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createCoordinatorSearchTools } from "../../shared-tools/code-search-tools.ts";
import {
  composeSkillUserContent,
  createLoopStepForwarder,
} from "../../shared-tools/loop-helpers.ts";
import {
  resolveCodeSearchScope,
  type ResolvedCodeSearchScope,
} from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";
import { createAnalyzeReposBatchTool } from "./repo-worker.ts";

const DEFAULT_COORDINATOR_MAX_ROUNDS = 45;
const DEFAULT_COORDINATOR_MAX_TOKENS = 350_000;
const DEFAULT_COORDINATOR_TIMEOUT_MS = 300_000;
const COORDINATOR_RESERVE_MS = 75_000;
const FOLLOW_UP_ANCHOR_MAX_CHARS = 400;
const COMPACT_CATALOG_THRESHOLD = 8;

const FOLLOW_UP_DEICTIC_PATTERN =
  /(?:刚才|上面|上一步|上一轮|前面|刚才那个|第[一二三四五六七八九十\d]+步|那个接口|那个表|那个\s*mq|那个\s*topic|那个服务|它的|它是怎么|继续查|接着看)/i;

/**
 * Extracts a compact (<=400 chars) anchor from the previous `/code-search` report ONLY when
 * the current direct `/code-search` turn contains explicit deictic follow-up cues and does not
 * introduce new `@` entity mentions. Prevents cross-topic bleed in multi-turn sessions.
 */
export function extractFollowUpAnchor(
  question: string,
  mentionsCount: number,
  previousAssistantMessage?: string,
): string {
  if (!previousAssistantMessage || !previousAssistantMessage.trim()) return "";
  if (mentionsCount > 0) return "";
  if (!FOLLOW_UP_DEICTIC_PATTERN.test(question)) return "";

  const text = previousAssistantMessage.trim();
  const backticks: string[] = [];
  for (const match of text.matchAll(/`([^`\n]{2,120})`/g)) {
    const token = match[1]?.trim() || "";
    if (!token || backticks.includes(token)) continue;
    backticks.push(token);
    if (backticks.length >= 12) break;
  }

  const headings = text
    .split(/\r?\n/)
    .filter((line) => /^#{1,4}\s+/.test(line.trim()))
    .map((line) => line.replace(/^#+\s+/, "").trim())
    .slice(0, 4);

  const parts: string[] = [];
  if (headings.length) parts.push(`上轮主题节选：${headings.join(" / ")}`);
  if (backticks.length) parts.push(`上轮提及标识/坐标：${backticks.join("、")}`);
  const summary = parts.join("；") || text.replace(/\s+/g, " ").slice(0, 260);
  return summary.slice(0, FOLLOW_UP_ANCHOR_MAX_CHARS);
}

/**
 * Extracts an explicit Git ref from tool params or inline question text (e.g. "基于 origin/production").
 * Defaults to empty string (current local working tree) when not explicitly requested.
 */
export function extractInlineGitRef(question: string, explicitParam?: unknown): string {
  if (typeof explicitParam === "string" && explicitParam.trim()) {
    return validateGitRef(explicitParam.trim());
  }
  const match = question.match(
    /(?:基于|按|对比|查(?:看|找)?)\s*`?((?:origin|upstream)\/[A-Za-z0-9._/-]+)`?/,
  );
  if (match?.[1]) {
    try {
      return validateGitRef(match[1]);
    } catch {
      return "";
    }
  }
  return "";
}

function stripSlashPrefix(raw: string): string {
  return raw.replace(/^\/code-search(?:\s+|$)/i, "").trim();
}

function toolStepTitle(name: string, args: Record<string, unknown>): string {
  if (name === "list_repos") return "盘点本机仓库画像与范围";
  if (name === "search_code") {
    const q = typeof args.query === "string" ? args.query.slice(0, 40) : "";
    return q ? `跨仓搜索代码：${q}` : "跨仓搜索代码";
  }
  if (name === "find_contracts") {
    const q = typeof args.query === "string" ? args.query.slice(0, 40) : "";
    return q ? `检索跨模块契约：${q}` : "检索跨模块契约";
  }
  if (name === "read_code_slice") {
    const repo = typeof args.repo === "string" ? args.repo : "";
    const file = typeof args.path === "string" ? args.path.split("/").at(-1) || args.path : "";
    return repo && file ? `读取源码：${repo}/${file}` : "读取源码切片";
  }
  if (name === "find_files") return "定位仓库文件路径";
  if (name === "analyze_repos") {
    const tasks = Array.isArray(args.tasks) ? args.tasks : [];
    return `波次并发派发 ${tasks.length} 个仓级 Sub-Agent`;
  }
  return `调用工具：${name}`;
}

function buildCoordinatorUserPrompt(input: {
  question: string;
  scope: ResolvedCodeSearchScope;
  readyRepos: SearchableRepo[];
  missingRepos: MissingRepo[];
  ref: string;
  followUpAnchor: string;
}): string {
  const compact = input.readyRepos.length > COMPACT_CATALOG_THRESHOLD;
  return JSON.stringify(
    {
      question: input.question,
      scope: {
        mode: input.scope.scopeMode,
        ...(input.scope.workspaceNames.length ? { workspaces: input.scope.workspaceNames } : {}),
        ...(input.ref
          ? { gitRef: input.ref }
          : {
              gitRef: input.readyRepos.some((repo) => Boolean(repo.defaultRef))
                ? "源仓自动直读最新远端基线（origin/<compareBranch>），Workspace 仓读取本地分支工作树"
                : "当前工作树（HEAD + 本地文件）",
            }),
        readyCount: input.readyRepos.length,
        missingCount: input.missingRepos.length,
        ...(compact
          ? { hint: "仓库较多，已展示精简目录；如需单仓完整画像可调 list_repos(keyword)" }
          : {}),
      },
      readyRepos: input.readyRepos.map((repo) => ({
        alias: repo.alias,
        source: repo.source,
        branch: repo.branch || "",
        headSha: repo.headSha || "",
        ...(repo.subpath ? { subpath: repo.subpath } : {}),
        ...(repo.profile
          ? compact
            ? {
                domain: repo.profile.domain,
                role: repo.profile.role,
                summary: repo.profile.summary.slice(0, 80),
                strongHints: repo.profile.matchHints.strong.slice(0, 8),
              }
            : {
                domain: repo.profile.domain,
                role: repo.profile.role,
                summary: repo.profile.summary.slice(0, 220),
                techStack: repo.profile.techStack,
                strongHints: repo.profile.matchHints.strong,
                weakHints: repo.profile.matchHints.weak,
                matchTerms: repo.profile.matchTerms.slice(0, 18),
              }
          : { hasProfile: false }),
      })),
      ...(input.missingRepos.length
        ? {
            missingRepos: input.missingRepos.map((repo) => ({
              alias: repo.alias,
              reason: repo.reason,
              ...(repo.profile
                ? {
                    domain: repo.profile.domain,
                    strongHints: repo.profile.matchHints.strong,
                  }
                : {}),
            })),
          }
        : {}),
      ...(input.followUpAnchor
        ? {
            optionalPreviousTurnAnchor: {
              note: "仅当本轮问题明确在追问上一轮内容时参考；若已切换新话题请完全忽略。",
              anchor: input.followUpAnchor,
            },
          }
        : {}),
    },
    null,
    2,
  );
}

/**
 * Appends deterministic coverage and evidence-ledger verification sections so coverage transparency
 * and hallucination warnings never depend solely on model compliance.
 */
export function appendDeterministicFooter(
  markdown: string,
  input: {
    scope: ResolvedCodeSearchScope;
    readyRepos: SearchableRepo[];
    missingRepos: MissingRepo[];
    ref: string;
    verification: EvidenceVerificationReport;
    stopReason?: string;
    gracefulNote?: string;
  },
): string {
  const lines: string[] = [markdown.trim(), "", "---", "", "### 检索覆盖与证据校验"];

  const refLabel = input.ref ? `指定引用 \`${input.ref}\`` : "本机当前工作树";
  const scopeLabel =
    input.scope.scopeMode === "workspace"
      ? `工作台（${input.scope.workspaceNames.join("、")}）`
      : input.scope.scopeMode === "explicit"
        ? "显式指定仓库"
        : "本机全部已登记仓库（按本轮问题独立路由）";
  lines.push(`- **检索范围**：${scopeLabel} · **版本口径**：${refLabel}`);
  lines.push(
    `- **本机可检索仓库（${input.readyRepos.length} 个）**：${input.readyRepos
      .map((repo) => {
        const meta = [repo.branch || "", repo.headSha || ""].filter(Boolean).join("@");
        return meta ? `\`${repo.alias}\` (${meta})` : `\`${repo.alias}\``;
      })
      .join("、")}`,
  );

  if (input.missingRepos.length) {
    lines.push(
      `- **未克隆或不可读仓库（${input.missingRepos.length} 个，本次未覆盖）**：${input.missingRepos
        .map((repo) => {
          const domainTag = repo.profile?.domain ? `·${repo.profile.domain}` : "";
          return `[\`${repo.alias}\`](/repositories/${repo.id})（${repo.reason}${domainTag}）`;
        })
        .join("、")}`,
    );
  }

  if (input.scope.missingRequestedAliases.length) {
    lines.push(
      `- **未登记仓库别名**：${input.scope.missingRequestedAliases.map((a) => `\`${a}\``).join("、")}`,
    );
  }

  const { verification } = input;
  const abbrCount = verification.abbreviatedRefs?.length ?? 0;
  const abbrSegment = abbrCount ? `，另有 ${abbrCount} 处路径缩写已匹配到实读文件` : "";
  lines.push(
    `- **证据账本统计**：本次实读/命中 ${verification.touchedRepos.length} 个仓库、${verification.touchedFilesCount} 个源码文件；报告坐标核验通过 ${verification.verifiedCount}/${verification.totalRefsChecked} 处${abbrSegment}。`,
  );

  if (verification.unverifiedRefs.length) {
    lines.push(
      `- **未核实坐标提示（建议人工复核）**：${verification.unverifiedRefs
        .slice(0, 8)
        .map((item) => `${item.raw}（${item.reason}）`)
        .join("；")}`,
    );
  }

  if (input.stopReason) {
    lines.push(`- **预算提示**：本次分析触发限制（${input.stopReason}），以上为已核实部分结论。`);
  } else if (input.gracefulNote) {
    lines.push(`- **收口说明**：${input.gracefulNote}`);
  }

  return lines.join("\n");
}

export const codeSearchSkillHandler: RegisteredSkillHandler = {
  id: "code-search",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const rawParamQuery = typeof ctx.params?.query === "string" ? ctx.params.query.trim() : "";
    const question = rawParamQuery || stripSlashPrefix(ctx.userMessage);
    if (!question) {
      return {
        markdown:
          "请描述你想检索的业务流程或代码问题，例如：\n\n- `预包装商品在 ERP 系统中不同模块间全链路流程`\n- `/code-search @supply-goods-ms 预包装商品状态变更逻辑`",
        proposals: [],
      };
    }

    const ref = extractInlineGitRef(question, ctx.params?.ref);
    const scopeStep: ChatAgentStep = {
      id: "skill-code-search-scope",
      kind: "tool",
      title: "盘点本机可检索仓库范围",
      subtitle: "Skill · code-search",
      tool_name: "code-search",
      duration_ms: 0,
      status: "running",
      summary: "正在读取仓库画像与本机克隆路径…",
      detail: "",
    };
    const scopeStarted = Date.now();
    ctx.emitStep.start(scopeStep);

    const scope = await resolveCodeSearchScope(ctx);
    const state = ctx.loadState();
    const { readyRepos, missingRepos } = await locateSearchableRepos({
      repositories: scope.repositories,
      repositoryPaths: state.repositoryPaths || {},
      localRoot: state.root,
      workspaceMounts: scope.workspaceMounts,
      refreshOrigin: true,
    });

    ctx.emitStep.done({
      ...scopeStep,
      duration_ms: Math.max(1, Date.now() - scopeStarted),
      status: "completed",
      summary: `已定位 ${readyRepos.length}/${scope.repositories.length} 个本机可检索仓库${missingRepos.length ? `（另有 ${missingRepos.length} 个未克隆）` : ""}`,
      detail: JSON.stringify(
        {
          scopeMode: scope.scopeMode,
          ready: readyRepos.map((repo) => ({
            alias: repo.alias,
            branch: repo.branch,
            headSha: repo.headSha,
            hasProfile: Boolean(repo.profile),
          })),
          missing: missingRepos.map((repo) => ({ alias: repo.alias, reason: repo.reason })),
        },
        null,
        2,
      ).slice(0, 3000),
    });

    if (!readyRepos.length) {
      const missingList = missingRepos.length
        ? missingRepos
            .slice(0, 15)
            .map((repo) => `- [\`${repo.alias}\`](/repositories/${repo.id})（${repo.reason}）`)
            .join("\n")
        : "- 当前尚未登记任何仓库，请先前往 [仓库管理](/repositories) 登记并克隆仓库。";
      return {
        markdown: [
          "当前电脑上尚未发现可检索的已克隆仓库，无法读取源码与追踪调用链。",
          "",
          "请先将相关仓库克隆到当前电脑后再发起 `/code-search`：",
          "",
          missingList,
        ].join("\n"),
        proposals: [],
      };
    }

    const followUpAnchor = extractFollowUpAnchor(
      question,
      ctx.mentions.length,
      ctx.previousSkillReport,
    );
    const coordinatorAgentId = "coordinator";
    const compactCatalogTriggered = readyRepos.length > COMPACT_CATALOG_THRESHOLD;
    ctx.recorder?.emit({
      agentId: coordinatorAgentId,
      ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
      kind: "context_assembled",
      title: `code-search 范围与目录组装完成（${readyRepos.length} 仓可查 · ${missingRepos.length} 仓未克隆${compactCatalogTriggered ? " · 已触发精简目录" : ""}）`,
      source: {
        file: "frontend/client/skills/builtin/code-search/skill.ts",
        fn: "codeSearchSkillHandler.executeFromChat",
      },
      data: {
        question,
        scopeMode: scope.scopeMode,
        workspaceNames: scope.workspaceNames,
        ref: ref || "当前工作树（HEAD + 本地文件）",
        readyCount: readyRepos.length,
        missingCount: missingRepos.length,
        compactCatalogThreshold: COMPACT_CATALOG_THRESHOLD,
        compactCatalogTriggered,
        followUpAnchorMatched: Boolean(followUpAnchor),
        followUpAnchor,
        readyRepos: readyRepos.map((repo) => ({
          alias: repo.alias,
          rootPath: repo.rootPath,
          source: repo.source,
          branch: repo.branch,
          headSha: repo.headSha,
          hasProfile: Boolean(repo.profile),
        })),
        missingRepos,
      },
    });
    if (compactCatalogTriggered) {
      ctx.recorder?.emit({
        agentId: coordinatorAgentId,
        ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
        kind: "guardrail_event",
        title: `本机仓库数（${readyRepos.length}）超过 ${COMPACT_CATALOG_THRESHOLD}，初始目录自动精简防上下文膨胀`,
        source: {
          file: "frontend/client/skills/builtin/code-search/skill.ts",
          fn: "buildCoordinatorUserPrompt",
        },
        data: {
          rule: "P-15_compact_repo_catalog",
          readyCount: readyRepos.length,
          threshold: COMPACT_CATALOG_THRESHOLD,
          omittedFields: ["techStack", "weakHints", "matchTerms"],
        },
      });
    }

    const traceDir = path.join(ctx.home, "code-search", randomUUID());
    const trace = openTrace(path.join(traceDir, "trace.jsonl"), [
      ctx.home,
      state.root,
      ...readyRepos.map((repo) => repo.rootPath),
    ]);

    const globalLedger = new EvidenceLedger();
    let workerTokensUsed = 0;
    const budget: LoopBudget = {
      tokens: 0,
      deadline: Date.now() + (doc.manifest.budget.timeoutMs ?? DEFAULT_COORDINATOR_TIMEOUT_MS),
      reserveMs: COORDINATOR_RESERVE_MS,
      toolRounds: 0,
      maxTokens: doc.manifest.budget.maxTokens ?? DEFAULT_COORDINATOR_MAX_TOKENS,
      maxToolRounds: doc.manifest.budget.maxRounds ?? DEFAULT_COORDINATOR_MAX_ROUNDS,
    };

    const coordinatorRoute = ctx.resolveSettingsForRole?.("coordinator");
    const workerRoute = ctx.resolveSettingsForRole?.("worker");
    const coordinatorSettings = coordinatorRoute?.settings ?? ctx.settings;
    const workerSettings = workerRoute?.settings ?? ctx.settings;

    if (coordinatorRoute || workerRoute) {
      ctx.recorder?.emit({
        agentId: coordinatorAgentId,
        ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
        kind: "memory_event",
        title: `多模型分级路由：coordinator=${coordinatorSettings.model} / worker=${workerSettings.model}`,
        source: {
          file: "frontend/client/runtime/ai/model-router.ts",
          fn: "resolveAiSettingsForRole",
        },
        data: {
          phase: "model_routing",
          coordinator: {
            model: coordinatorSettings.model,
            profileName: coordinatorRoute?.profileName || "默认主模型",
            fallback: Boolean(coordinatorRoute?.isFallback),
          },
          worker: {
            model: workerSettings.model,
            profileName: workerRoute?.profileName || "默认主模型",
            fallback: Boolean(workerRoute?.isFallback),
          },
        },
      });
    }

    const coordinatorTools = [
      ...createCoordinatorSearchTools({
        readyRepos,
        missingRepos,
        ledger: globalLedger,
        defaultRef: ref || undefined,
      }),
      createAnalyzeReposBatchTool({
        settings: workerSettings,
        readyRepos,
        parentBudget: budget,
        globalLedger,
        defaultRef: ref || undefined,
        signal: ctx.signal,
        trace: trace.write,
        recorder: ctx.recorder,
        parentAgentId: coordinatorAgentId,
        emitStep: ctx.emitStep,
        onTokens: (tokens) => {
          workerTokensUsed += tokens;
        },
      }),
    ];

    const systemPrompt = doc.prompt || getBuiltinSkillDocument("code-search").prompt;
    const userPrompt = buildCoordinatorUserPrompt({
      question,
      scope,
      readyRepos,
      missingRepos,
      ref,
      followUpAnchor,
    });

    const onStep = createLoopStepForwarder(ctx.emitStep, {
      idPrefix: "skill-code-search-step",
      subtitle: "Skill · code-search",
      title: toolStepTitle,
      summary: (_name, args) => JSON.stringify(args).slice(0, 160),
    });

    type CodeSearchGraphState = {
      body: string;
      stopReason: string;
      gracefulNote: string;
      verification?: EvidenceVerificationReport;
      reflectionsRun: number;
      reflectionImproved: boolean;
      markdown: string;
    };

    const graph = new StateGraph<CodeSearchGraphState>("code-search-workflow", {
      source: {
        file: "frontend/client/skills/builtin/code-search/skill.ts",
        fn: "codeSearchSkillHandler.executeFromChat",
      },
    })
      .addNode(
        "supervisor_research",
        async () => {
          const outcome = await runAgentLoop({
            settings: coordinatorSettings,
            system: systemPrompt,
            user: composeSkillUserContent(userPrompt, ctx),
            tools: coordinatorTools,
            budget,
            trace: trace.write,
            recorder: ctx.recorder,
            agentMeta: {
              agentId: coordinatorAgentId,
              role: "supervisor",
              ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
            },
            onStep,
            onContentDelta: ctx.onTextDelta,
            streamResponses: true,
            doomLoopGuard: true,
            signal: ctx.signal,
          });

          let body = outcome.content.trim();
          const gracefulNote =
            outcome.stop === "timeout" && outcome.graceful && body
              ? "已按时间预留策略基于本轮已取证仓库主动完成综合收口。"
              : "";
          const stopReason = gracefulNote
            ? ""
            : outcome.stop === "rounds"
              ? `已达工具调用上限（${budget.toolRounds} 轮）`
              : outcome.stop === "tokens"
                ? "已达 Token 预算上限"
                : outcome.stop === "timeout"
                  ? "代码检索超时"
                  : "";

          // P-07 fallback: if reasoning model produced no final body text, run one tool-free synthesis call.
          if (!body) {
            const remainingMs = Math.max(15_000, Math.min(60_000, budget.deadline - Date.now()));
            const synthesisPrompt = `已核查 ${globalLedger.touchedRepos().join("、") || "相关仓库"}（共 ${globalLedger.touchedFilesCount()} 个文件）。请直接用简体中文输出最终结构化全链路报告，不要再调用工具。`;
            ctx.recorder?.emit({
              agentId: coordinatorAgentId,
              kind: "guardrail_event",
              title: "code-search 主循环正文为空，触发无工具兜底合成",
              source: {
                file: "frontend/client/skills/builtin/code-search/skill.ts",
                fn: "codeSearchSkillHandler.executeFromChat",
              },
              data: {
                rule: "P-07_code_search_empty_synthesis",
                injectedPrompt: synthesisPrompt,
              },
            });
            try {
              const synthesis = await completeChat(
                coordinatorSettings,
                [
                  { role: "system", content: systemPrompt },
                  { role: "user", content: userPrompt },
                  { role: "user", content: synthesisPrompt },
                ],
                remainingMs,
                {
                  temperature: 0,
                  signal: ctx.signal,
                  onWireRequest: (req) => {
                    ctx.recorder?.emit({
                      agentId: coordinatorAgentId,
                      kind: "llm_request",
                      title: "LLM 请求 · code-search 空正文兜底合成",
                      source: {
                        file: "frontend/client/runtime/ai/llm-client.ts",
                        fn: "completeChat",
                      },
                      data: {
                        url: req.url,
                        method: req.method,
                        headers: req.headers,
                        timeoutMs: req.timeoutMs,
                        synthesis: true,
                        estimatedPromptTokens: estimateTokens(JSON.stringify(req.body)),
                        body: req.body,
                      },
                    });
                  },
                  onWireResponse: (res) => {
                    ctx.recorder?.emit({
                      agentId: coordinatorAgentId,
                      durationMs: res.durationMs,
                      kind: "llm_response",
                      title: `LLM 响应 · code-search 空正文兜底合成（HTTP ${res.status}）`,
                      source: {
                        file: "frontend/client/runtime/ai/llm-client.ts",
                        fn: "completeChat",
                      },
                      data: {
                        ok: res.ok,
                        status: res.status,
                        thinking: res.completion?.thinking || "",
                        content: res.completion?.content || "",
                        usage: {
                          ...(res.completion?.tokensIn === undefined
                            ? {}
                            : { promptTokens: res.completion.tokensIn }),
                          ...(res.completion?.tokensOut === undefined
                            ? {}
                            : { completionTokens: res.completion.tokensOut }),
                        },
                      },
                    });
                  },
                },
              );
              budget.tokens += (synthesis.tokensIn ?? 0) + (synthesis.tokensOut ?? 0);
              body = synthesis.content.trim();
            } catch {
              // fallback below
            }
          }

          if (!body) {
            throw new Error(
              stopReason ? `代码检索未能生成完整报告（${stopReason}）` : "模型未返回代码检索结论",
            );
          }

          return { body, stopReason, gracefulNote };
        },
        {
          label: "Supervisor 规划与波次并发取证",
          role: "supervisor",
          source: {
            file: "frontend/client/skills/builtin/code-search/skill.ts",
            fn: "codeSearchSkillHandler.supervisor_research",
          },
        },
      )
      .addNode(
        "critic_reflect",
        async (state) => {
          const reflected = await runGroundedReflection({
            draftMarkdown: state.body,
            ledger: globalLedger,
            readyRepos,
            settings: coordinatorSettings,
            question,
            budget,
            maxReflections: 1,
            recorder: ctx.recorder,
            agentId: "critic:code-search",
            parentAgentId: coordinatorAgentId,
            signal: ctx.signal,
          });
          ctx.recorder?.emit({
            agentId: coordinatorAgentId,
            kind: "evidence_ledger",
            title: `证据账本核验完成（通过 ${reflected.verification.verifiedCount}/${reflected.verification.totalRefsChecked} · 实读 ${reflected.verification.touchedFilesCount} 个文件）`,
            source: {
              file: "frontend/client/runtime/code-search/evidence.ts",
              fn: "EvidenceLedger.verifyMarkdownCitations",
            },
            data: {
              verification: reflected.verification,
              observedEntries: globalLedger.entries(),
              reflectionsRun: reflected.reflectionsRun,
              reflectionImproved: reflected.improved,
              stopReason: state.stopReason,
              gracefulNote: state.gracefulNote,
            },
          });
          return {
            body: reflected.markdown,
            verification: reflected.verification,
            reflectionsRun: reflected.reflectionsRun,
            reflectionImproved: reflected.improved,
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
        "finalize_report",
        (state) => {
          const verification =
            state.verification ?? globalLedger.verifyMarkdownCitations(state.body, readyRepos);
          const markdown = appendDeterministicFooter(state.body, {
            scope,
            readyRepos,
            missingRepos,
            ref,
            verification,
            stopReason: state.stopReason,
            gracefulNote: state.gracefulNote,
          });
          return { markdown };
        },
        {
          label: "确定性覆盖率与核验页脚拼装",
          role: "workflow",
          source: {
            file: "frontend/client/skills/builtin/code-search/skill.ts",
            fn: "appendDeterministicFooter",
          },
        },
      )
      .addEdge(GRAPH_START, "supervisor_research")
      .addEdge("supervisor_research", "critic_reflect", "进入 Critic 证据核验")
      .addConditionalEdges(
        "critic_reflect",
        (state) => ({
          next: "finalize_report",
          label: state.reflectionImproved
            ? "反思修订已修正坐标 → 终稿"
            : state.reflectionsRun > 0
              ? "反思复核完成 → 终稿"
              : "首轮证据全部通过 → 终稿",
        }),
        { finalize_report: "finalize_report" },
      )
      .addEdge("finalize_report", GRAPH_END);

    const graphResult = await graph.invoke(
      {
        body: "",
        stopReason: "",
        gracefulNote: "",
        reflectionsRun: 0,
        reflectionImproved: false,
        markdown: "",
      },
      {
        threadId: `code-search-${randomUUID().slice(0, 8)}`,
        checkpointer: new FileCheckpointer<CodeSearchGraphState>(ctx.home),
        recorder: ctx.recorder,
        agentId: coordinatorAgentId,
        parentAgentId: ctx.parentAgentId,
        signal: ctx.signal,
      },
    );

    const verification =
      graphResult.state.verification ??
      globalLedger.verifyMarkdownCitations(graphResult.state.body, readyRepos);

    return {
      markdown: graphResult.state.markdown,
      proposals: [],
      usageTokens: budget.tokens + workerTokensUsed,
      data: {
        scopeMode: scope.scopeMode,
        readyRepos: readyRepos.map((repo) => repo.alias),
        missingRepos: missingRepos.map((repo) => repo.alias),
        verification,
        reflectionsRun: graphResult.state.reflectionsRun,
        reflectionImproved: graphResult.state.reflectionImproved,
        threadId: graphResult.threadId,
        rounds: budget.toolRounds,
        ...(graphResult.state.stopReason ? { stopReason: graphResult.state.stopReason } : {}),
        maxDurationMs: MAX_DURATION_MS,
      },
    };
  },
};
