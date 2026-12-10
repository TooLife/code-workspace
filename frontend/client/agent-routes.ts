import {
  CHAT_HISTORY_WINDOW,
  estimateTokens,
  resolveModelContextLimit,
  runChatAgentTurn,
  type ChatActionProposal,
  type ChatAgentStep,
  type ChatAgentTool,
  type ChatAgentTurnUsage,
  type ChatStreamEvent,
} from "./runtime/index.ts";
import type { FastifyInstance } from "fastify";
import {
  buildChatAgentSystemPrompt,
  buildChatAgentSystemPromptParts,
  createChatAgentTools,
  validateRemoteUrl,
} from "./agent-tools.ts";
import { buildSkillIndexPrompt, listSkillSummaries } from "./skills/registry.ts";
import {
  getSkillDocument,
  getSkillHandler,
  startSkillChatJob,
  userSkillsDirectory,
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
};

type ChatSessionDto = {
  id: string;
  title: string;
  messages: ChatMessageDto[];
};

type ActionCardDto = {
  id: string;
  session_id: string;
  message_id: string;
  intent: string;
  title: string;
  status: string;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  result: Record<string, unknown>;
  error_message: string;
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

async function apiJson<T>(
  apiOrigin: string,
  route: string,
  init?: RequestInit,
): Promise<{ status: number; ok: boolean; body: T }> {
  const response = await fetch(apiOrigin + route, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  let body: unknown = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
  }
  return { status: response.status, ok: response.ok, body: body as T };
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
    emitStep: (event: "step_start" | "step_update" | "step_done", step: ChatAgentStep) => void;
    emitProposal: (proposal: ChatActionProposal) => void;
    collectedProposals: ChatActionProposal[];
  }): ChatAgentTool[] => [
    {
      name: "run_skill",
      label: "执行应用内 Skill",
      category: "Skills",
      description:
        "调用内置隔离上下文 Skill（staging-review / branch-review / repo-summary / push-plan），完成版本审查、分支审查、仓库摘要或推送计划起草。",
      parameters: {
        type: "object",
        properties: {
          skill_id: {
            type: "string",
            enum: ["staging-review", "branch-review", "repo-summary", "push-plan"],
            description: "要执行的 Skill ID",
          },
          release: { type: "string", description: "目标版本号、发布日期或版本 ID（版本类 Skill）" },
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
    const skillSummaries = listSkillSummaries(userSkillsDirectory(home));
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
    if (requestedSkillId && !explicitSkillDoc) {
      const message = `未找到 Skill：/${requestedSkillId}`;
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
    if (
      explicitSkillDoc &&
      explicitSkillDoc.manifest.mode === "isolated" &&
      getSkillHandler(explicitSkillDoc.manifest.id)
    ) {
      rememberSkill(sessionId, explicitSkillDoc.manifest.id);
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
          ensureReleaseAudit,
        },
        signal: controller.signal,
        onStepStart: (step) => emit({ type: "step_start", step }),
        onStepUpdate: (step) => emit({ type: "step_update", step }),
        onStepDone: (step) => emit({ type: "step_done", step }),
        onProposal: (proposal) => emit({ type: "action_card", proposal }),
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
            if (!raw.writableEnded) {
              sendSse(raw, "text_delta", { delta: finishedJob.markdown });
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
            await apiJson(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
              method: "POST",
              body: JSON.stringify({
                role: "assistant",
                content_md: "",
                steps: finishedJob.steps,
                status: "error",
                error_message: errMsg,
              }),
            });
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

    const skillSummaries = listSkillSummaries(userSkillsDirectory(home));
    const skillIndexPrompt = buildSkillIndexPrompt(skillSummaries);
    const inlineSkillPrompt =
      explicitSkillDoc && explicitSkillDoc.manifest.mode === "inline"
        ? (() => {
            rememberSkill(sessionId, explicitSkillDoc.manifest.id);
            return `\n[已激活 Skill：/${explicitSkillDoc.manifest.id}（${explicitSkillDoc.manifest.name}）]\n${explicitSkillDoc.prompt}`;
          })()
        : "";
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
    const history = (session.messages ?? []).map((item) => ({
      role: item.role,
      content: item.content_md,
    }));
    const userPrompt = mentions.length
      ? `${effectiveContent}\n\n[引用实体]\n${formatMentionsContext(mentions)}`
      : effectiveContent;
    const collectedSkillProposals: ChatActionProposal[] = [];
    const tools = [
      ...createChatAgentTools(apiOrigin, load),
      ...buildSkillMetaTools({
        sessionId,
        mentions,
        userMessage: effectiveContent,
        settings: state.ai,
        signal: controller.signal,
        emitStep: (type, step) => emit({ type, step }),
        emitProposal: (proposal) => emit({ type: "action_card", proposal }),
        collectedProposals: collectedSkillProposals,
      }),
    ];

    try {
      const result = await runChatAgentTurn({
        settings: state.ai,
        system,
        history,
        userMessage: userPrompt,
        tools,
        signal: controller.signal,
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
      await apiJson(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
        method: "POST",
        body: JSON.stringify({
          role: "assistant",
          content_md: "",
          status: "error",
          error_message: message,
        }),
      });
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
    const body = (request.body ?? {}) as {
      payload?: Record<string, unknown>;
      retryMaterialize?: boolean;
      retryClone?: boolean;
      retryDeleteDefinition?: boolean;
    };

    const cardRes = await apiJson<ActionCardDto & { message?: string }>(
      apiOrigin,
      `/api/chats/actions/${encodeURIComponent(cardId)}`,
    );
    if (!cardRes.ok) return reply.code(cardRes.status).send(cardRes.body);
    const card = cardRes.body;
    if (card.status === "succeeded") return card;

    const payload = { ...(card.payload || {}), ...(body.payload || {}) };
    await apiJson(apiOrigin, `/api/chats/actions/${encodeURIComponent(cardId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "executing", payload, error_message: "" }),
    });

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

    try {
      if (card.intent === "create_requirement") {
        const key = String(payload.key || "").trim();
        const title = String(payload.title || "").trim();
        const contentMd = String(payload.content_md || "");
        const acceptanceItems = Array.isArray(payload.acceptance_items)
          ? payload.acceptance_items.map((item) => String(item).trim()).filter(Boolean)
          : [];
        const repositories = Array.isArray(payload.repositories)
          ? (
              payload.repositories as Array<{
                repository_id: string;
                branch: string;
                mode?: string;
              }>
            ).map((repo) => ({
              repository_id: repo.repository_id,
              branch: String(repo.branch || "main").trim() || "main",
              mode: repo.mode === "checkout" ? "checkout" : "worktree",
            }))
          : [];

        const createdRes = await apiJson<{
          id: string;
          key: string;
          title: string;
          message?: string;
        }>(apiOrigin, "/api/requirements", {
          method: "POST",
          body: JSON.stringify({ key, title, content_md: contentMd, repositories }),
        });
        if (!createdRes.ok) {
          throw new Error(createdRes.body.message || `创建需求失败（HTTP ${createdRes.status}）`);
        }
        const created = createdRes.body;
        for (const item of acceptanceItems) {
          await apiJson(apiOrigin, `/api/requirements/${created.id}/acceptance-items`, {
            method: "POST",
            body: JSON.stringify({ content: item }),
          });
        }
        return await persistCard({
          status: "succeeded",
          result: {
            id: created.id,
            key: created.key,
            title: created.title,
            href: `/requirements/${created.id}`,
            label: `查看需求 ${created.key}`,
          },
          error_message: "",
        });
      }

      if (card.intent === "create_workspace") {
        const kind = payload.kind === "virtual" ? "virtual" : "local";
        let workspaceId =
          body.retryMaterialize && typeof card.result?.id === "string" ? card.result.id : "";
        let slug = String(payload.slug || card.result?.slug || "").trim();

        if (!workspaceId) {
          const repositories = Array.isArray(payload.repositories)
            ? (
                payload.repositories as Array<{
                  repository_id: string;
                  branch?: string;
                  from_ref?: string;
                  mode?: string;
                  subpath?: string;
                }>
              ).map((repo) => ({
                repository_id: repo.repository_id,
                branch: String(repo.branch || repo.from_ref || "").trim(),
                from_ref: String(repo.from_ref || "").trim(),
                mode: repo.mode === "checkout" ? "checkout" : "worktree",
                subpath: String(repo.subpath || "").trim(),
              }))
            : [];
          const createdRes = await apiJson<{ id: string; slug: string; message?: string }>(
            apiOrigin,
            "/api/workspaces",
            {
              method: "POST",
              body: JSON.stringify({
                slug,
                description: String(payload.description || ""),
                kind,
                ...(payload.requirement_id ? { requirement_id: payload.requirement_id } : {}),
                repositories,
              }),
            },
          );
          if (!createdRes.ok) {
            throw new Error(
              createdRes.body.message || `创建 Workspace 失败（HTTP ${createdRes.status}）`,
            );
          }
          workspaceId = createdRes.body.id;
          slug = createdRes.body.slug || slug;
        }

        if (kind === "local") {
          const mat = await app.inject({
            method: "POST",
            url: `/local/workspaces/${encodeURIComponent(workspaceId)}/materialize`,
          });
          if (mat.statusCode >= 400) {
            let reason = `本机挂载失败（HTTP ${mat.statusCode}）`;
            try {
              const parsed = JSON.parse(mat.body) as { message?: string };
              if (parsed.message) reason = parsed.message;
            } catch {
              // keep fallback
            }
            return await persistCard({
              status: "partial_failed",
              result: {
                id: workspaceId,
                slug,
                kind,
                materialized: false,
                href: `/workspaces/${workspaceId}`,
                label: `查看 Workspace ${slug}`,
              },
              error_message: reason,
            });
          }
          let localPath = "";
          try {
            const parsed = JSON.parse(mat.body) as { path?: string };
            localPath = parsed.path || "";
          } catch {
            // ignore
          }
          return await persistCard({
            status: "succeeded",
            result: {
              id: workspaceId,
              slug,
              kind,
              materialized: true,
              path: localPath,
              href: `/workspaces/${workspaceId}`,
              label: `查看 Workspace ${slug}`,
            },
            error_message: "",
          });
        }

        return await persistCard({
          status: "succeeded",
          result: {
            id: workspaceId,
            slug,
            kind,
            href: `/workspaces/${workspaceId}`,
            label: `查看 Workspace ${slug}`,
          },
          error_message: "",
        });
      }

      if (card.intent === "schedule_requirement") {
        const requirementId = String(payload.requirement_id || "").trim();
        const releaseDate = String(payload.release_date || "").trim();
        const token = String(payload.token || "").trim();
        const scheduledRes = await apiJson<{ id: string; name: string; message?: string }>(
          apiOrigin,
          `/api/requirements/${encodeURIComponent(requirementId)}/schedule`,
          {
            method: "POST",
            body: JSON.stringify({ release_date: releaseDate, token }),
          },
        );
        if (scheduledRes.status === 409) {
          const fresh = await apiJson<{
            summary?: string;
            token?: string;
            changes?: unknown[];
          }>(
            apiOrigin,
            `/api/requirements/${encodeURIComponent(requirementId)}/schedule-preview?release_date=${encodeURIComponent(releaseDate)}`,
          );
          if (fresh.ok) {
            return await persistCard({
              status: "pending",
              payload: { ...payload, token: fresh.body.token || "" },
              preview: {
                summary: fresh.body.summary || "",
                changes: fresh.body.changes || [],
              },
              error_message: "版本排期刚刚发生变化，已刷新最新版本号预览，请再次确认执行。",
            });
          }
        }
        if (!scheduledRes.ok) {
          throw new Error(
            scheduledRes.body.message || `安排排期失败（HTTP ${scheduledRes.status}）`,
          );
        }
        return await persistCard({
          status: "succeeded",
          result: {
            id: scheduledRes.body.id,
            name: scheduledRes.body.name,
            release_date: releaseDate,
            href: `/versions/${scheduledRes.body.id}`,
            label: `查看版本 ${scheduledRes.body.name}`,
          },
          error_message: "",
        });
      }

      if (card.intent === "create_repository") {
        const cloneAfter = Boolean(payload.clone_after_create);
        let repositoryId =
          body.retryClone && typeof card.result?.id === "string" ? card.result.id : "";
        let alias = String(payload.alias || card.result?.alias || "").trim();

        if (!repositoryId) {
          const remoteUrl = validateRemoteUrl(String(payload.remote_url || ""));
          const createdRes = await apiJson<{ id: string; alias: string; message?: string }>(
            apiOrigin,
            "/api/repositories",
            {
              method: "POST",
              body: JSON.stringify({
                alias,
                remote_url: remoteUrl,
                commit_compare_branch:
                  String(payload.commit_compare_branch || "production").trim() || "production",
                subpath: String(payload.subpath || "").trim(),
                review_enabled:
                  payload.review_enabled === undefined ? true : Boolean(payload.review_enabled),
                ai_summary_enabled: Boolean(payload.ai_summary_enabled),
              }),
            },
          );
          if (!createdRes.ok) {
            throw new Error(createdRes.body.message || `登记仓库失败（HTTP ${createdRes.status}）`);
          }
          repositoryId = createdRes.body.id;
          alias = createdRes.body.alias || alias;
        }

        if (cloneAfter) {
          const cloned = await app.inject({
            method: "POST",
            url: `/local/repositories/${encodeURIComponent(repositoryId)}/clone`,
          });
          if (cloned.statusCode >= 400) {
            let reason = `本机克隆失败（HTTP ${cloned.statusCode}）`;
            try {
              const parsed = JSON.parse(cloned.body) as { message?: string };
              if (parsed.message) reason = parsed.message;
            } catch {
              // fallback
            }
            return await persistCard({
              status: "partial_failed",
              result: {
                id: repositoryId,
                alias,
                cloned: false,
                href: `/repositories/${repositoryId}`,
                label: `查看仓库 ${alias}`,
              },
              error_message: reason,
            });
          }
          let localPath = "";
          try {
            const parsed = JSON.parse(cloned.body) as { path?: string };
            localPath = parsed.path || "";
          } catch {
            // ignore
          }
          return await persistCard({
            status: "succeeded",
            result: {
              id: repositoryId,
              alias,
              cloned: true,
              path: localPath,
              href: `/repositories/${repositoryId}`,
              label: `查看仓库 ${alias}`,
            },
            error_message: "",
          });
        }

        return await persistCard({
          status: "succeeded",
          result: {
            id: repositoryId,
            alias,
            href: `/repositories/${repositoryId}`,
            label: `查看仓库 ${alias}`,
          },
          error_message: "",
        });
      }

      if (card.intent === "delete_requirement") {
        const requirementId = String(payload.requirement_id || "").trim();
        const key = String(payload.requirement_key || card.preview?.requirement_key || "").trim();
        const title = String(
          payload.requirement_title || card.preview?.requirement_title || "",
        ).trim();
        const mode = payload.mode === "permanent" ? "permanent" : "cancel";
        if (!requirementId) throw new Error("缺少待操作的需求 ID");

        if (mode === "permanent") {
          const delRes = await apiJson<{ message?: string }>(
            apiOrigin,
            `/api/requirements/${encodeURIComponent(requirementId)}`,
            { method: "DELETE" },
          );
          if (!delRes.ok) {
            throw new Error(delRes.body.message || `彻底删除需求失败（HTTP ${delRes.status}）`);
          }
          return await persistCard({
            status: "succeeded",
            title: key ? `彻底删除需求 ${key}` : card.title,
            result: {
              id: requirementId,
              key,
              title,
              mode: "permanent",
              href: "/requirements",
              label: "返回需求列表",
            },
            error_message: "",
          });
        }

        const cancelRes = await apiJson<{
          id: string;
          key: string;
          title: string;
          message?: string;
        }>(apiOrigin, `/api/requirements/${encodeURIComponent(requirementId)}/cancel`, {
          method: "POST",
        });
        if (!cancelRes.ok) {
          throw new Error(cancelRes.body.message || `取消需求失败（HTTP ${cancelRes.status}）`);
        }
        const resolvedKey = cancelRes.body.key || key;
        return await persistCard({
          status: "succeeded",
          title: resolvedKey ? `取消需求 ${resolvedKey}` : card.title,
          result: {
            id: requirementId,
            key: resolvedKey,
            title: cancelRes.body.title || title,
            mode: "cancel",
            href: "/versions/archives",
            label: "前往归档中心",
          },
          error_message: "",
        });
      }

      if (card.intent === "delete_workspace") {
        const workspaceId = String(payload.workspace_id || "").trim();
        const slug = String(payload.slug || card.preview?.slug || "").trim();
        if (!workspaceId) throw new Error("缺少待操作的 Workspace ID");

        const state = load();
        const mount = state.mounts[workspaceId];
        const mountedHere = Boolean(mount);
        const alreadyRemovedLocal =
          Boolean(body.retryDeleteDefinition) && card.result?.local_removed === true;
        const deleteDefinition = mountedHere
          ? Boolean(payload.delete_definition)
          : alreadyRemovedLocal
            ? true
            : payload.delete_definition !== false;
        const discardChanges = Boolean(payload.discard_changes);

        if (!mountedHere && !alreadyRemovedLocal && !deleteDefinition) {
          return await persistCard({
            status: "pending",
            payload: { ...payload, remove_local: false, delete_definition: true },
            preview: {
              ...(card.preview || {}),
              mounted_here: false,
              local_path: "",
              requires_confirmation: false,
              warnings: [],
            },
            error_message:
              "当前电脑已无该 Workspace 的本机副本；如需删除共享定义记录，请确认后再次执行。",
          });
        }

        let localRemoved = alreadyRemovedLocal;
        let removedPath = String(card.result?.path || mount?.directory || "");

        if (mountedHere && !alreadyRemovedLocal) {
          const rem = await app.inject({
            method: "POST",
            url: `/local/workspaces/${encodeURIComponent(workspaceId)}/remove`,
            payload: { discardChanges },
          });
          if (rem.statusCode >= 400) {
            let reason = `移除本机副本失败（HTTP ${rem.statusCode}）`;
            try {
              const parsed = JSON.parse(rem.body) as { message?: string };
              if (parsed.message) reason = parsed.message;
            } catch {
              // keep fallback
            }
            throw new Error(reason);
          }
          let parsed: { removed?: boolean; requiresConfirmation?: boolean; warnings?: string[] } =
            {};
          try {
            parsed = JSON.parse(rem.body) as typeof parsed;
          } catch {
            // ignore
          }
          if (parsed.requiresConfirmation) {
            return await persistCard({
              status: "pending",
              payload: { ...payload, discard_changes: false },
              preview: {
                ...(card.preview || {}),
                mounted_here: true,
                local_path: mount?.directory || "",
                requires_confirmation: true,
                warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
              },
              error_message:
                "检测到本地存在未提交修改、未推送提交、stash 或额外文件，请核对下方风险并勾选确认后再继续删除。",
            });
          }
          localRemoved = true;
        }

        if (deleteDefinition) {
          const delRes = await apiJson<{ message?: string }>(
            apiOrigin,
            `/api/workspaces/${encodeURIComponent(workspaceId)}`,
            { method: "DELETE" },
          );
          if (!delRes.ok) {
            const reason =
              delRes.body.message || `删除 Workspace 定义失败（HTTP ${delRes.status}）`;
            if (localRemoved) {
              return await persistCard({
                status: "partial_failed",
                title: slug ? `删除 Workspace 及本机副本：${slug}` : card.title,
                result: {
                  id: workspaceId,
                  slug,
                  local_removed: true,
                  definition_deleted: false,
                  path: removedPath,
                  href: `/workspaces/${workspaceId}`,
                  label: `查看 Workspace ${slug || ""}`.trim(),
                },
                error_message: `本机副本已移除，但删除定义失败：${reason}`,
              });
            }
            throw new Error(reason);
          }
          return await persistCard({
            status: "succeeded",
            title: slug
              ? localRemoved
                ? `删除 Workspace 及本机副本：${slug}`
                : `删除 Workspace：${slug}`
              : card.title,
            preview: {
              ...(card.preview || {}),
              requires_confirmation: false,
              warnings: [],
            },
            result: {
              id: workspaceId,
              slug,
              local_removed: localRemoved,
              definition_deleted: true,
              path: removedPath,
              href: "/workspaces",
              label: "返回工作台",
            },
            error_message: "",
          });
        }

        return await persistCard({
          status: "succeeded",
          title: slug ? `移除 Workspace 本机副本：${slug}` : card.title,
          preview: {
            ...(card.preview || {}),
            requires_confirmation: false,
            warnings: [],
          },
          result: {
            id: workspaceId,
            slug,
            local_removed: true,
            definition_deleted: false,
            path: removedPath,
            href: `/workspaces/${workspaceId}`,
            label: `查看 Workspace ${slug || ""}`.trim(),
          },
          error_message: "",
        });
      }

      if (card.intent === "save_repo_summary") {
        const repositoryId = String(payload.repository_id || "").trim();
        const alias = String(payload.alias || card.preview?.alias || "").trim();
        if (!repositoryId) throw new Error("缺少目标仓库 ID");
        const basePayload =
          payload.full_payload && typeof payload.full_payload === "object"
            ? (payload.full_payload as Record<string, unknown>)
            : {};
        const merged = {
          ...basePayload,
          domain: String(payload.domain ?? basePayload.domain ?? "").trim(),
          role: String(payload.role ?? basePayload.role ?? "unknown").trim() || "unknown",
          summary: String(payload.summary ?? basePayload.summary ?? "").trim(),
          matchTerms: Array.isArray(payload.match_terms)
            ? payload.match_terms.map(String).filter(Boolean)
            : Array.isArray(basePayload.matchTerms)
              ? basePayload.matchTerms
              : [],
          matchHints:
            payload.match_hints && typeof payload.match_hints === "object"
              ? payload.match_hints
              : basePayload.matchHints || { strong: [], weak: [] },
        };
        const headSha = String(payload.head_sha || "").trim();
        const saved = await apiJson<{ message?: string }>(
          apiOrigin,
          `/api/repositories/${encodeURIComponent(repositoryId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              ai_summary_json: JSON.stringify(merged),
              ai_summary_head: headSha,
              ai_summary_error: "",
            }),
          },
        );
        if (!saved.ok) {
          throw new Error(saved.body.message || `保存仓库摘要失败（HTTP ${saved.status}）`);
        }
        return await persistCard({
          status: "succeeded",
          result: {
            id: repositoryId,
            alias,
            href: `/repositories/${repositoryId}`,
            label: `查看仓库 ${alias || ""}`.trim(),
          },
          error_message: "",
        });
      }

      if (card.intent === "save_push_plan") {
        const releaseId = String(payload.release_id || "").trim();
        const versionName = String(payload.version_name || card.preview?.version_name || "").trim();
        if (!releaseId) throw new Error("缺少目标版本 ID");
        const saved = await apiJson<{ message?: string }>(
          apiOrigin,
          `/api/releases/${encodeURIComponent(releaseId)}/push-plan`,
          {
            method: "PUT",
            body: JSON.stringify({
              project_name: String(payload.project_name || "").trim(),
              version_type: String(payload.version_type || "小版本").trim(),
              wiki: String(payload.wiki || "").trim(),
              scripts: String(payload.scripts || "").trim(),
              configs: String(payload.configs || "").trim(),
            }),
          },
        );
        if (!saved.ok) {
          throw new Error(saved.body.message || `保存推送计划失败（HTTP ${saved.status}）`);
        }
        return await persistCard({
          status: "succeeded",
          result: {
            id: releaseId,
            name: versionName,
            href: `/versions/${releaseId}`,
            label: `查看版本 ${versionName || ""}`.trim(),
          },
          error_message: "",
        });
      }

      throw new Error(`不支持的意图动作：${card.intent}`);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "动作执行失败";
      return await persistCard({ status: "failed", error_message: message });
    }
  });
}
