import {
  CHAT_HISTORY_WINDOW,
  createFlightRecorder,
  estimateTokens,
  resolveModelContextLimit,
  runChatAgentTurn,
  type ChatActionProposal,
  type ChatAgentStep,
  type ChatAgentTool,
  type ChatAgentTurnUsage,
  type ChatStreamEvent,
  type FlightRecorder,
} from "./runtime/index.ts";
import type { FastifyInstance } from "fastify";
import {
  buildChatAgentSystemPrompt,
  buildChatAgentSystemPromptParts,
  createChatAgentTools,
} from "./agent-tools.ts";
import {
  apiJson,
  executeSingleAction,
  executeTaskPlan,
  formatActionCardsForHistory,
  isSingleActionIntent,
  type ActionCardDto,
  type ActionExecuteRequestBody,
} from "./agent-action-executor.ts";
import { buildSkillIndexPrompt } from "./skills/registry.ts";
import {
  getSkillDocument,
  getSkillHandler,
  listActiveSkillSummaries,
  listRunnableIsolatedSkillIds,
  startSkillChatJob,
} from "./skills/runner.ts";
import { readState, stateDirectory } from "./state.ts";

type MentionInput = {
  type: "requirement" | "repository" | "workspace" | "release";
  id: string;
  label: string;
};

type ChatMessageDto = {
  id: string;
  role: "user" | "assistant";
  content_md: string;
  action_cards?: ActionCardDto[];
};

type ChatSessionDto = {
  id: string;
  title: string;
  messages: ChatMessageDto[];
};

function todayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function deriveSessionTitle(content: string): string {
  const clean = content.replace(/\s+/g, " ").trim();
  if (!clean) return "新对话";
  return clean.length > 26 ? clean.slice(0, 26) + "…" : clean;
}

function formatMentionsContext(mentions: MentionInput[]): string {
  if (!mentions.length) return "";
  return mentions.map((item) => `- [${item.type}] ${item.label} (id: ${item.id})`).join("\n");
}

function sendSse(raw: NodeJS.WritableStream, event: string, data: unknown) {
  raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

type RecordedTurnUsage = ChatAgentTurnUsage & {
  recorded_at: string;
};

const MAX_USAGE_CACHE = 200;

export function registerAgentRoutes(
  app: FastifyInstance,
  home = stateDirectory(),
  apiOrigin = process.env.CWM_API_ORIGIN || "http://127.0.0.1:8000",
) {
  const load = () => readState(home);
  const sessionUsage = new Map<string, RecordedTurnUsage>();
  const sessionActiveSkills = new Map<string, Set<string>>();

  const rememberUsage = (sessionId: string, usage: ChatAgentTurnUsage) => {
    if (sessionUsage.size >= MAX_USAGE_CACHE && !sessionUsage.has(sessionId)) {
      const oldest = sessionUsage.keys().next().value;
      if (oldest) sessionUsage.delete(oldest);
    }
    sessionUsage.set(sessionId, {
      ...usage,
      recorded_at: new Date().toISOString(),
    });
  };

  const rememberSkill = (sessionId: string, skillId: string) => {
    if (sessionActiveSkills.size >= MAX_USAGE_CACHE && !sessionActiveSkills.has(sessionId)) {
      const oldest = sessionActiveSkills.keys().next().value;
      if (oldest) sessionActiveSkills.delete(oldest);
    }
    const set = sessionActiveSkills.get(sessionId) ?? new Set<string>();
    set.add(skillId);
    sessionActiveSkills.set(sessionId, set);
  };

  const ensureReleaseAudit = async (releaseId: string) => {
    const latestRes = await app.inject({
      method: "GET",
      url: `/local/releases/${encodeURIComponent(releaseId)}/audit`,
    });
    if (latestRes.statusCode < 400) {
      try {
        const latest = JSON.parse(latestRes.body) as {
          runId?: string;
          stale?: boolean;
          result?: string;
          summary?: string;
          formatVersion?: number;
        };
        if (latest.runId && !latest.stale && (latest.formatVersion || 0) >= 5) {
          return {
            runId: latest.runId,
            result: latest.result || "PASS",
            summary: latest.summary || "",
            reused: true,
          };
        }
      } catch {
        // run fresh audit below
      }
    }
    const freshRes = await app.inject({
      method: "POST",
      url: `/local/releases/${encodeURIComponent(releaseId)}/audit`,
    });
    if (freshRes.statusCode >= 400) {
      let msg = `拉取版本本机快照失败（HTTP ${freshRes.statusCode}）`;
      try {
        const errBody = JSON.parse(freshRes.body) as { message?: string };
        if (errBody.message) msg = errBody.message;
      } catch {
        // keep default
      }
      throw new Error(msg);
    }
    const fresh = JSON.parse(freshRes.body) as { id: string; result: string; summary: string };
    return {
      runId: fresh.id,
      result: fresh.result || "PASS",
      summary: fresh.summary || "",
      reused: false,
    };
  };

  const buildSkillMetaTools = (options: {
    sessionId: string;
    mentions: MentionInput[];
    userMessage: string;
    settings: { baseUrl: string; model: string; apiKey: string };
    signal?: AbortSignal;
    recorder?: FlightRecorder;
    emitStep: (event: "step_start" | "step_update" | "step_done", step: ChatAgentStep) => void;
    emitProposal: (proposal: ChatActionProposal) => void;
    collectedProposals: ChatActionProposal[];
  }): ChatAgentTool[] => {
    const runnableSkillIds = listRunnableIsolatedSkillIds(home);
    return [
      {
        name: "run_skill",
        label: "执行应用内 Skill",
        category: "Skills",
        description: `调用内置隔离上下文 Skill（${runnableSkillIds.join(" / ")}），完成版本审查、分支审查、跨仓库源码检索与全链路流程分析、仓库摘要或推送计划起草。调用 code-search 时：必须传入完整自包含的 query（同话题追问先将指代词消解为具体接口/Topic/表名）；除非用户本轮明确点名或 @ 限定了仓库，否则禁止把上一轮回答中出现的仓库名填入 repositories。`,
        parameters: {
          type: "object",
          properties: {
            skill_id: {
              type: "string",
              enum: runnableSkillIds,
              description: "要执行的 Skill ID",
            },
            query: {
              type: "string",
              description: "代码检索与全链路分析问题（code-search 专用，需自包含、无模糊指代词）",
            },
            repositories: {
              type: "array",
              items: { type: "string" },
              description:
                "可选，仅当用户本轮明确限定特定仓库时传入的仓库别名数组（code-search 专用，禁止继承上一轮无关仓库）",
            },
            ref: {
              type: "string",
              description: "可选，指定 Git 分支或引用（如 origin/production，code-search 专用）",
            },
            release: {
              type: "string",
              description: "目标版本号、发布日期或版本 ID（版本类 Skill）",
            },
            workspace: {
              type: "string",
              description: "可选，目标 Workspace ID 或 slug（code-search / branch-review 支持）",
            },
            requirement: {
              type: "string",
              description:
                "可选，目标需求编号或 ID（code-search / branch-review 支持自动穿透关联 Workspace）",
            },
            repository: { type: "string", description: "目标仓库别名或仓库 ID（仓库类 Skill）" },
          },
          required: ["skill_id"],
        },
        execute: async (args) => {
          const skillId = String(args.skill_id || "").trim();
          rememberSkill(options.sessionId, skillId);
          const { promise } = startSkillChatJob({
            skillId,
            sessionId: options.sessionId,
            invocation: {
              home,
              apiOrigin,
              loadState: load,
              settings: options.settings,
              userMessage: options.userMessage,
              mentions: options.mentions,
              params: args,
              ensureReleaseAudit,
              recorder: options.recorder,
              parentAgentId: "main",
            },
            signal: options.signal,
            onStepStart: (step) => options.emitStep("step_start", step),
            onStepUpdate: (step) => options.emitStep("step_update", step),
            onStepDone: (step) => options.emitStep("step_done", step),
            onProposal: (proposal) => {
              options.collectedProposals.push(proposal);
              options.emitProposal(proposal);
            },
          });
          const outcome = await promise;
          return {
            summary: `已完成 Skill /${skillId}`,
            data: {
              skill_id: skillId,
              markdown: outcome.markdown,
              proposals_count: outcome.proposals.length,
            },
          };
        },
      },
      {
        name: "load_skill",
        label: "加载 Skill 指导",
        category: "Skills",
        description: "按需读取指定应用内 Skill 的完整 SKILL.md 规则指导。",
        parameters: {
          type: "object",
          properties: {
            skill_id: { type: "string", description: "Skill ID" },
          },
          required: ["skill_id"],
        },
        execute: async (args) => {
          const skillId = String(args.skill_id || "").trim();
          const doc = getSkillDocument(skillId, home);
          if (!doc) throw new Error(`未找到 Skill：${skillId}`);
          rememberSkill(options.sessionId, skillId);
          return {
            summary: `已加载 Skill /${skillId}（${doc.manifest.name}）`,
            data: {
              id: doc.manifest.id,
              name: doc.manifest.name,
              mode: doc.manifest.mode,
              prompt: doc.prompt,
            },
          };
        },
      },
    ];
  };

  app.get("/local/agent/context-meta", async (request) => {
    const query = (request.query ?? {}) as { sessionId?: string };
    const sessionId = typeof query.sessionId === "string" ? query.sessionId.trim() : "";
    const state = load();
    const model = state.ai?.model || "";
    const limitInfo = resolveModelContextLimit(model);
    const parts = buildChatAgentSystemPromptParts({
      today: todayDateString(),
      localRoot: state.root,
      mentionsContext: "",
    });
    const skillSummaries = listActiveSkillSummaries(home);
    const skillIndexText = buildSkillIndexPrompt(skillSummaries);
    const activeSkills = sessionId
      ? (sessionActiveSkills.get(sessionId) ?? new Set<string>())
      : new Set<string>();
    const tools = [
      ...createChatAgentTools(apiOrigin, load),
      ...buildSkillMetaTools({
        sessionId: sessionId || "meta",
        mentions: [],
        userMessage: "",
        settings: { baseUrl: "", model: "", apiKey: "" },
        emitStep: () => undefined,
        emitProposal: () => undefined,
        collectedProposals: [],
      }),
    ];
    const builtinTools: Array<{
      name: string;
      label: string;
      category: string;
      kind: "tool";
      tokens: number;
      chars: number;
    }> = [];
    const mcpTools: Array<{
      name: string;
      label: string;
      server_name: string;
      kind: "mcp";
      tokens: number;
      chars: number;
    }> = [];

    for (const tool of tools) {
      const serialized = JSON.stringify({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      });
      const tokens = estimateTokens(serialized);
      if (tool.kind === "mcp") {
        mcpTools.push({
          name: tool.name,
          label: tool.label,
          server_name: tool.serverName || tool.category || "MCP",
          kind: "mcp",
          tokens,
          chars: serialized.length,
        });
      } else {
        builtinTools.push({
          name: tool.name,
          label: tool.label,
          category: tool.category,
          kind: "tool",
          tokens,
          chars: serialized.length,
        });
      }
    }

    const indexTokens = estimateTokens(skillIndexText);
    const activeInlineTokens = skillSummaries
      .filter((item) => item.mode === "inline" && activeSkills.has(item.id))
      .reduce((sum, item) => sum + item.promptTokens, 0);

    return {
      model,
      context_limit: limitInfo.limit,
      context_limit_source: limitInfo.source,
      history_window_messages: CHAT_HISTORY_WINDOW,
      system_prompt: {
        tokens: estimateTokens(parts.systemBase),
        chars: parts.systemBase.length,
        preview: parts.systemBase,
      },
      rules: {
        tokens: estimateTokens(parts.rules),
        chars: parts.rules.length,
        count: parts.ruleCount,
        preview: parts.rules,
      },
      skills: {
        tokens: indexTokens + activeInlineTokens,
        index_tokens: indexTokens,
        active_tokens: activeInlineTokens,
        count: skillSummaries.length,
        items: skillSummaries.map((item) => ({
          id: item.id,
          name: item.name,
          description: item.description,
          mode: item.mode,
          long_running: item.longRunning,
          target_entity: item.targetEntity,
          source: item.source,
          tokens: item.promptTokens,
          active: activeSkills.has(item.id),
        })),
      },
      tools: {
        tokens: builtinTools.reduce((sum, item) => sum + item.tokens, 0),
        count: builtinTools.length,
        items: builtinTools,
      },
      mcp_tools: {
        tokens: mcpTools.reduce((sum, item) => sum + item.tokens, 0),
        count: mcpTools.length,
        items: mcpTools,
      },
      last_turn_usage: sessionId ? (sessionUsage.get(sessionId) ?? null) : null,
    };
  });

  app.post("/local/agent/sessions/:id/turns", async (request, reply) => {
    const sessionId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as {
      content?: string;
      mentions?: MentionInput[];
      skill?: { id?: string } | null;
    };
    const content = String(body.content || "").trim();
    const mentions = Array.isArray(body.mentions) ? body.mentions : [];
    const requestedSkillId = (() => {
      const explicit = typeof body.skill?.id === "string" ? body.skill.id.trim() : "";
      if (explicit) return explicit;
      const slash = content.match(/^\/([a-z0-9-]+)(?:\s|$)/);
      if (slash && getSkillDocument(slash[1], home)) return slash[1];
      return "";
    })();
    if (!content && !requestedSkillId) {
      return reply.code(400).send({ code: "EMPTY_MESSAGE", message: "请输入对话内容" });
    }
    const effectiveContent = content || `/${requestedSkillId}`;

    const state = load();
    if (!state.ai?.baseUrl || !state.ai?.model || !state.ai?.apiKey) {
      return reply.code(400).send({
        code: "AI_NOT_CONFIGURED",
        message: "请先在设置页配置 AI 模型地址、模型名称与密钥",
      });
    }

    const sessionRes = await apiJson<ChatSessionDto & { message?: string }>(
      apiOrigin,
      `/api/chats/${encodeURIComponent(sessionId)}`,
    );
    if (!sessionRes.ok) {
      return reply.code(sessionRes.status).send(sessionRes.body);
    }
    const session = sessionRes.body;

    const userMsgRes = await apiJson<ChatMessageDto & { message?: string }>(
      apiOrigin,
      `/api/chats/${encodeURIComponent(sessionId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ role: "user", content_md: effectiveContent, mentions }),
      },
    );
    if (!userMsgRes.ok) {
      return reply.code(userMsgRes.status).send(userMsgRes.body);
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const controller = new AbortController();
    request.raw.on("close", () => controller.abort());

    let updatedTitle = "";
    if (session.title === "新对话" && (session.messages ?? []).length === 0) {
      updatedTitle = deriveSessionTitle(effectiveContent);
      await apiJson(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        body: JSON.stringify({ title: updatedTitle }),
      });
      if (!raw.writableEnded) sendSse(raw, "title_updated", { title: updatedTitle });
    }

    const emit = (event: ChatStreamEvent) => {
      if (raw.writableEnded) return;
      sendSse(raw, event.type, event);
    };

    const explicitSkillDoc = requestedSkillId ? getSkillDocument(requestedSkillId, home) : null;
    const isExplicitIsolated = Boolean(
      explicitSkillDoc &&
      explicitSkillDoc.manifest.mode === "isolated" &&
      getSkillHandler(explicitSkillDoc.manifest.id),
    );
    const recorder = createFlightRecorder({
      home,
      sessionId,
      kind: isExplicitIsolated ? "skill" : "chat",
      ...(explicitSkillDoc ? { skillId: explicitSkillDoc.manifest.id } : {}),
      userPrompt: effectiveContent,
      model: state.ai.model,
      source: {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/sessions/:id/turns",
      },
    });
    if (!raw.writableEnded) {
      sendSse(raw, "xray_run", { runId: recorder.runId });
    }

    if (requestedSkillId && !explicitSkillDoc) {
      const message = `未找到 Skill：/${requestedSkillId}`;
      recorder.finish("failed", message);
      await apiJson(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
        method: "POST",
        body: JSON.stringify({
          role: "assistant",
          content_md: "",
          status: "error",
          error_message: message,
        }),
      });
      if (!raw.writableEnded) {
        sendSse(raw, "error", { message });
        raw.end();
      }
      return;
    }

    // Explicit isolated Skill direct execution (skips intent-routing LLM round & survives tab switch when longRunning=true)
    if (isExplicitIsolated && explicitSkillDoc) {
      rememberSkill(sessionId, explicitSkillDoc.manifest.id);
      const previousSkillReport =
        explicitSkillDoc.manifest.id === "code-search"
          ? [...(session.messages ?? [])]
              .reverse()
              .find((item) => item.role === "assistant" && item.content_md.trim())?.content_md || ""
          : undefined;
      recorder.emit({
        agentId: "coordinator",
        kind: "context_assembled",
        title: `显式直调隔离 Skill /${explicitSkillDoc.manifest.id}（跳过主对话意图路由）`,
        source: {
          file: "frontend/client/agent-routes.ts",
          fn: "POST /local/agent/sessions/:id/turns",
        },
        data: {
          mode: "isolated",
          skillId: explicitSkillDoc.manifest.id,
          skillName: explicitSkillDoc.manifest.name,
          longRunning: explicitSkillDoc.manifest.longRunning,
          skillPrompt: explicitSkillDoc.prompt,
          userMessage: effectiveContent,
          mentions,
          ...(previousSkillReport ? { previousSkillReport } : {}),
        },
      });
      let streamedText = "";
      const { job, promise } = startSkillChatJob({
        skillId: explicitSkillDoc.manifest.id,
        sessionId,
        invocation: {
          home,
          apiOrigin,
          loadState: load,
          settings: state.ai,
          userMessage: effectiveContent,
          mentions,
          ...(previousSkillReport ? { previousSkillReport } : {}),
          ensureReleaseAudit,
          recorder,
        },
        signal: controller.signal,
        onStepStart: (step) => emit({ type: "step_start", step }),
        onStepUpdate: (step) => emit({ type: "step_update", step }),
        onStepDone: (step) => emit({ type: "step_done", step }),
        onProposal: (proposal) => emit({ type: "action_card", proposal }),
        onTextDelta: (delta) => {
          if (!delta) return;
          streamedText += delta;
          emit({ type: "text_delta", delta });
        },
        onFinished: async (finishedJob) => {
          if (finishedJob.state === "succeeded") {
            const usage: ChatAgentTurnUsage = {
              rounds: 1,
              ...(finishedJob.usageTokens
                ? {
                    last_prompt_tokens: finishedJob.usageTokens,
                    total_prompt_tokens: finishedJob.usageTokens,
                  }
                : {}),
            };
            rememberUsage(sessionId, usage);
            const savedAssistant = await apiJson<
              ChatMessageDto & { action_cards?: ActionCardDto[] }
            >(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
              method: "POST",
              body: JSON.stringify({
                role: "assistant",
                content_md: finishedJob.markdown,
                steps: finishedJob.steps,
                status: "completed",
                action_cards: finishedJob.proposals.map((proposal) => ({
                  intent: proposal.intent,
                  title: proposal.title,
                  payload: proposal.payload,
                  preview: proposal.preview,
                })),
              }),
            });
            if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
            recorder.finish("succeeded");
            if (!raw.writableEnded) {
              if (!streamedText) {
                sendSse(raw, "text_delta", { delta: finishedJob.markdown });
              } else {
                const normalizedStreamed = streamedText.trimStart();
                if (finishedJob.markdown.startsWith(normalizedStreamed)) {
                  const tail = finishedJob.markdown.slice(normalizedStreamed.length);
                  if (tail) sendSse(raw, "text_delta", { delta: tail });
                }
              }
              sendSse(raw, "usage", { usage });
              sendSse(raw, "persisted", {
                message: savedAssistant.body,
                title: updatedTitle || session.title,
              });
              sendSse(raw, "done", {
                content: finishedJob.markdown,
                steps: finishedJob.steps,
                proposals: finishedJob.proposals,
                usage,
              });
              raw.end();
            }
          } else {
            const errMsg = finishedJob.error || "Skill 执行失败";
            const savedErr = await apiJson<ChatMessageDto>(
              apiOrigin,
              `/api/chats/${encodeURIComponent(sessionId)}/messages`,
              {
                method: "POST",
                body: JSON.stringify({
                  role: "assistant",
                  content_md: "",
                  steps: finishedJob.steps,
                  status: "error",
                  error_message: errMsg,
                }),
              },
            );
            if (savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
            recorder.finish(finishedJob.state === "cancelled" ? "cancelled" : "failed", errMsg);
            if (!raw.writableEnded) {
              sendSse(raw, "error", { message: errMsg });
              raw.end();
            }
          }
        },
      });

      if (!raw.writableEnded) {
        sendSse(raw, "skill_job", {
          jobId: job.id,
          skillId: explicitSkillDoc.manifest.id,
          longRunning: explicitSkillDoc.manifest.longRunning,
        });
      }

      if (explicitSkillDoc.manifest.longRunning) {
        // Keep HTTP SSE stream alive until either the job finishes OR the client disconnects;
        // on disconnect the background job keeps running and persists the final message in onFinished.
        await Promise.race([
          promise.catch(() => undefined),
          new Promise<void>((resolve) => {
            request.raw.once("close", () => resolve());
          }),
        ]);
        if (
          !raw.writableEnded &&
          (job.state === "succeeded" || job.state === "failed" || job.state === "cancelled")
        ) {
          raw.end();
        }
        return;
      }

      await promise.catch(() => undefined);
      if (!raw.writableEnded) raw.end();
      return;
    }

    const skillSummaries = listActiveSkillSummaries(home);
    const skillIndexPrompt = buildSkillIndexPrompt(skillSummaries);
    const inlineSkillPrompt =
      explicitSkillDoc && explicitSkillDoc.manifest.mode === "inline"
        ? (() => {
            rememberSkill(sessionId, explicitSkillDoc.manifest.id);
            return `\n[已激活 Skill：/${explicitSkillDoc.manifest.id}（${explicitSkillDoc.manifest.name}）]\n${explicitSkillDoc.prompt}`;
          })()
        : "";
    const systemParts = buildChatAgentSystemPromptParts({
      today: todayDateString(),
      localRoot: state.root,
      mentionsContext: formatMentionsContext(mentions),
    });
    const system = [
      buildChatAgentSystemPrompt({
        today: todayDateString(),
        localRoot: state.root,
        mentionsContext: formatMentionsContext(mentions),
      }),
      skillIndexPrompt ? `\n${skillIndexPrompt}` : "",
      inlineSkillPrompt,
    ]
      .filter(Boolean)
      .join("\n");
    const rawSessionMessages = session.messages ?? [];
    const windowStartIndex = Math.max(0, rawSessionMessages.length - CHAT_HISTORY_WINDOW);
    const historyDetailed = rawSessionMessages.map((item, idx) => {
      const cardSummary = formatActionCardsForHistory(item.action_cards);
      const assembledContent = cardSummary
        ? `${item.content_md}\n\n[历史操作卡片状态]\n${cardSummary}`.trim()
        : item.content_md;
      return {
        index: idx,
        id: item.id,
        role: item.role,
        inWindow: idx >= windowStartIndex,
        trimmedByWindow: idx < windowStartIndex,
        hasActionCards: Boolean(cardSummary),
        injectedActionCardsText: cardSummary,
        content: assembledContent,
        tokensEstimated: estimateTokens(assembledContent),
      };
    });
    const history = historyDetailed.map((item) => ({
      role: item.role,
      content: item.content,
    }));
    const userPrompt = mentions.length
      ? `${effectiveContent}\n\n[引用实体]\n${formatMentionsContext(mentions)}`
      : effectiveContent;
    const previewReviewNotification = async (releaseId: string) => {
      const res = await app.inject({
        method: "GET",
        url: `/local/releases/${encodeURIComponent(releaseId)}/review/notification-preview`,
      });
      const parsed = JSON.parse(res.body || "{}") as {
        message?: string;
        channel?: { platform?: string; purpose?: string };
        content?: string;
        token?: string;
        already_sent?: boolean;
        stale?: boolean;
      };
      if (res.statusCode >= 400) {
        throw new Error(parsed.message || `获取审查通知预览失败（HTTP ${res.statusCode}）`);
      }
      return parsed;
    };
    const collectedSkillProposals: ChatActionProposal[] = [];
    const tools = [
      ...createChatAgentTools(apiOrigin, load, { previewReviewNotification }),
      ...buildSkillMetaTools({
        sessionId,
        mentions,
        userMessage: effectiveContent,
        settings: state.ai,
        signal: controller.signal,
        recorder,
        emitStep: (type, step) => emit({ type, step }),
        emitProposal: (proposal) => emit({ type: "action_card", proposal }),
        collectedProposals: collectedSkillProposals,
      }),
    ];

    recorder.emit({
      agentId: "main",
      kind: "context_assembled",
      title: `上下文组装完成（窗口内 ${historyDetailed.filter((m) => m.inWindow).length}/${historyDetailed.length} 条历史 · ${tools.length} 个工具）`,
      source: {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/sessions/:id/turns",
      },
      data: {
        model: state.ai.model,
        modelContextLimit: resolveModelContextLimit(state.ai.model),
        historyWindow: CHAT_HISTORY_WINDOW,
        totalHistoryMessages: historyDetailed.length,
        trimmedHistoryMessages: historyDetailed.filter((m) => m.trimmedByWindow).length,
        systemParts: {
          systemBase: systemParts.systemBase,
          rules: systemParts.rules,
          ruleCount: systemParts.ruleCount,
          mentions: systemParts.mentions,
          skillIndexPrompt,
          inlineSkillPrompt,
        },
        system,
        systemTokensEstimated: estimateTokens(system),
        history: historyDetailed,
        userPrompt,
        userPromptTokensEstimated: estimateTokens(userPrompt),
        mentions,
        skillSummaries,
        toolsCount: tools.length,
      },
    });

    try {
      const result = await runChatAgentTurn({
        settings: state.ai,
        system,
        history,
        userMessage: userPrompt,
        tools,
        signal: controller.signal,
        recorder,
        emit,
      });
      const allProposals = [...collectedSkillProposals, ...result.proposals];

      const savedAssistant = await apiJson<ChatMessageDto & { action_cards?: ActionCardDto[] }>(
        apiOrigin,
        `/api/chats/${encodeURIComponent(sessionId)}/messages`,
        {
          method: "POST",
          body: JSON.stringify({
            role: "assistant",
            content_md: result.content,
            steps: result.steps,
            status: "completed",
            action_cards: allProposals.map((proposal: ChatActionProposal) => ({
              intent: proposal.intent,
              title: proposal.title,
              payload: proposal.payload,
              preview: proposal.preview,
            })),
          }),
        },
      );

      rememberUsage(sessionId, result.usage);
      if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
      recorder.finish("succeeded");

      sendSse(raw, "persisted", {
        message: savedAssistant.body,
        title: updatedTitle || session.title,
      });
      sendSse(raw, "done", {
        content: result.content,
        steps: result.steps,
        proposals: allProposals,
        usage: result.usage,
      });
    } catch (failure) {
      const message = controller.signal.aborted
        ? "已停止本次生成"
        : failure instanceof Error
          ? failure.message
          : "AI 对话执行失败";
      const savedErr = await apiJson<ChatMessageDto>(
        apiOrigin,
        `/api/chats/${encodeURIComponent(sessionId)}/messages`,
        {
          method: "POST",
          body: JSON.stringify({
            role: "assistant",
            content_md: "",
            status: "error",
            error_message: message,
          }),
        },
      );
      if (savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
      recorder.finish(controller.signal.aborted ? "cancelled" : "failed", message);
      sendSse(raw, "error", { message });
    } finally {
      if (!raw.writableEnded) raw.end();
    }
  });

  app.post("/local/agent/actions/:cardId/cancel", async (request, reply) => {
    const cardId = (request.params as { cardId: string }).cardId;
    const res = await apiJson<ActionCardDto>(
      apiOrigin,
      `/api/chats/actions/${encodeURIComponent(cardId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ status: "cancelled", error_message: "" }),
      },
    );
    return reply.code(res.status).send(res.body);
  });

  app.post("/local/agent/actions/:cardId/execute", async (request, reply) => {
    const cardId = (request.params as { cardId: string }).cardId;
    const body = (request.body ?? {}) as ActionExecuteRequestBody;

    const cardRes = await apiJson<ActionCardDto & { message?: string }>(
      apiOrigin,
      `/api/chats/actions/${encodeURIComponent(cardId)}`,
    );
    if (!cardRes.ok) return reply.code(cardRes.status).send(cardRes.body);
    const card = cardRes.body;
    if (card.status === "succeeded") return card;

    const persistCard = async (patch: Record<string, unknown>) => {
      const updated = await apiJson<ActionCardDto>(
        apiOrigin,
        `/api/chats/actions/${encodeURIComponent(cardId)}`,
        {
          method: "PATCH",
          body: JSON.stringify(patch),
        },
      );
      return updated.body;
    };

    const actionRecorder = createFlightRecorder({
      home,
      sessionId: card.session_id || "",
      messageId: card.message_id || undefined,
      actionCardId: card.id,
      kind: "action",
      userPrompt: `执行确认卡片：${card.title}`,
      model: "deterministic-action-executor",
      source: {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/actions/:cardId/execute",
      },
    });
    const execCtx = { app, apiOrigin, load, recorder: actionRecorder };

    actionRecorder.emit({
      agentId: card.intent === "task_plan" ? "action:task_plan" : `action:${card.intent}`,
      kind: "action_execution",
      title: `用户点击确认执行：${card.title}（${card.intent}）`,
      source: {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/actions/:cardId/execute",
      },
      data: {
        phase: "card_start",
        cardId: card.id,
        intent: card.intent,
        initialStatus: card.status,
        requestBody: body,
        cardPayload: card.payload,
        cardPreview: card.preview,
      },
    });

    if (card.intent === "task_plan") {
      try {
        const finalCard = await executeTaskPlan(execCtx, card, body, persistCard);
        actionRecorder.emit({
          agentId: "action:task_plan",
          kind: "action_execution",
          title: `任务执行计划本轮结束（状态：${finalCard.status}）`,
          source: {
            file: "frontend/client/agent-routes.ts",
            fn: "POST /local/agent/actions/:cardId/execute",
          },
          data: {
            phase: "card_done",
            cardId: card.id,
            status: finalCard.status,
            result: finalCard.result,
            error_message: finalCard.error_message,
          },
        });
        actionRecorder.finish(
          finalCard.status === "failed" ? "failed" : "succeeded",
          finalCard.error_message || undefined,
        );
        return finalCard;
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : "任务计划执行失败";
        actionRecorder.finish("failed", message);
        throw failure;
      }
    }

    const payload = { ...(card.payload || {}), ...(body.payload || {}) };
    await apiJson(apiOrigin, `/api/chats/actions/${encodeURIComponent(cardId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "executing", payload, error_message: "" }),
    });

    const singleStarted = Date.now();
    try {
      if (!isSingleActionIntent(card.intent)) {
        throw new Error(`不支持的意图动作：${card.intent}`);
      }
      const outcome = await executeSingleAction(execCtx, {
        intent: card.intent,
        title: card.title,
        payload,
        preview: card.preview || {},
        previousResult: card.result || {},
        retryMaterialize: body.retryMaterialize,
        retryClone: body.retryClone,
        retryDeleteDefinition: body.retryDeleteDefinition,
        retryApply: body.retryApply,
      });
      const durationMs = Math.max(1, Date.now() - singleStarted);
      if (outcome.status === "pending") {
        actionRecorder.emit({
          agentId: `action:${card.intent}`,
          durationMs,
          kind: "guardrail_event",
          title: `单步动作 ${card.intent} 触发二次确认（脏检查或 409 预览刷新）`,
          source: {
            file: "frontend/client/agent-action-executor.ts",
            fn: "executeSingleAction",
          },
          data: {
            rule: "P-10_hitl_action_pause_or_dirty_check",
            cardId: card.id,
            intent: card.intent,
            outcome,
          },
        });
      } else if (outcome.status === "partial_failed") {
        actionRecorder.emit({
          agentId: `action:${card.intent}`,
          durationMs,
          kind: "guardrail_event",
          title: `两阶段动作 ${card.intent} 进入 partial_failed，保留阶段一产物可单点重试`,
          source: {
            file: "frontend/client/agent-action-executor.ts",
            fn: "executeSingleAction",
          },
          data: {
            rule: "P-11_two_phase_partial_failed",
            cardId: card.id,
            intent: card.intent,
            outcome,
          },
        });
      }
      actionRecorder.emit({
        agentId: `action:${card.intent}`,
        durationMs,
        kind: "action_execution",
        title: `单步动作执行结束（${card.intent} → ${outcome.status}）`,
        source: {
          file: "frontend/client/agent-action-executor.ts",
          fn: "executeSingleAction",
        },
        data: {
          phase: "card_done",
          cardId: card.id,
          intent: card.intent,
          status: outcome.status,
          payload: outcome.payload ?? payload,
          preview: outcome.preview,
          result: outcome.result,
          error_message: outcome.error_message,
        },
      });
      const persisted = await persistCard({
        status: outcome.status,
        ...(outcome.title ? { title: outcome.title } : {}),
        ...(outcome.payload ? { payload: outcome.payload } : {}),
        ...(outcome.preview ? { preview: outcome.preview } : {}),
        ...(outcome.result ? { result: outcome.result } : {}),
        error_message: outcome.error_message,
      });
      actionRecorder.finish(
        outcome.status === "failed" ? "failed" : "succeeded",
        outcome.error_message || undefined,
      );
      return persisted;
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "动作执行失败";
      actionRecorder.emit({
        agentId: `action:${card.intent}`,
        durationMs: Math.max(1, Date.now() - singleStarted),
        kind: "action_execution",
        title: `单步动作执行异常：${card.intent}`,
        source: {
          file: "frontend/client/agent-action-executor.ts",
          fn: "executeSingleAction",
        },
        data: { phase: "card_error", cardId: card.id, intent: card.intent, error: message },
      });
      actionRecorder.finish("failed", message);
      return await persistCard({ status: "failed", error_message: message });
    }
  });
}
