import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import { writeSse } from "./agent-turn-runner.ts";
import {
  completeChat,
  defaultWorkerSessionManager,
  handleOrchestrationMcpRequest,
  isLoopbackAddress,
  isManagedCliTool,
  normalizePermissionMode,
  resolveAiSettingsForRole,
  resolveToolCommandForIde,
  resolveWorkerAgentId,
  workerAgentIdToLegacyCliTool,
  type CreateOrchestrationWorkerInput,
  type ManagedCliTool,
  type OrchestrationManager,
  type WorkerReviewEvaluatorInput,
  type WorkerReviewEvaluatorResult,
  type WorkerSessionManager,
} from "./runtime/index.ts";
import {
  buildEffectiveWorkerAgentOverrides,
  readState,
  sanitizeWorkerAgentOverrides,
  writeState,
  type ClientState,
} from "./state.ts";
import { buildWorkspaceArtifactsInput } from "./workspace-artifact-routes.ts";

/** 构建基于 `coordinator` 模型路由的结构化子 Agent 自动验收回调。 */
export function createWorkerReviewEvaluator(
  loadState: () => ClientState,
): (input: WorkerReviewEvaluatorInput) => Promise<WorkerReviewEvaluatorResult | null> {
  return async ({ batch, worker, run, acceptanceRequirement }) => {
    const state = loadState();
    let settings;
    try {
      const resolved = resolveAiSettingsForRole(state, "coordinator");
      settings = resolved.settings;
    } catch {
      return null;
    }
    if (!settings?.apiKey || !settings.baseUrl || !settings.model) {
      return null;
    }

    const diffLines: string[] = [];
    if (run.acceptance?.hasChanges) {
      for (const repo of run.acceptance.repos) {
        if (!repo.files.length && !repo.newCommits.length) continue;
        diffLines.push(
          `仓库 ${repo.alias} (${repo.branch}): +${repo.insertions}/-${repo.deletions}, ${repo.files.length} 文件`,
        );
        for (const f of repo.files.slice(0, 15)) {
          diffLines.push(`  - [${f.status}] ${f.path} (+${f.insertions}/-${f.deletions})`);
          if (f.patch) diffLines.push(f.patch.slice(0, 800));
        }
      }
    } else {
      diffLines.push("（本轮未检测到代码改动）");
    }

    const reqBlock = acceptanceRequirement?.acceptanceItems?.length
      ? [
          `关联需求：${acceptanceRequirement.key || ""} ${acceptanceRequirement.title}`,
          "验收项：",
          ...acceptanceRequirement.acceptanceItems.map(
            (i, idx) => `${idx + 1}. [${i.checked ? "x" : " "}] ${i.content}`,
          ),
        ].join("\n")
      : "（无关联需求验收项）";

    const prompt = [
      "你是 CWM 主控编排验收官。请根据子 Agent 的任务要求、执行产出摘要和本轮真实多仓 Git Diff，给出客观、严格的验收结论。",
      "只返回合法 JSON，不要附带 Markdown 代码块之外的文字：",
      '{"verdict":"approved"|"changes_requested","feedback":"简明中文结论与修改建议","missingItems":["缺漏点1"]}',
      "",
      `【批次目标】${batch.title} — ${batch.goal || "无"}`,
      `【子任务】[${worker.role}] ${worker.title}（第 ${worker.attempt} 轮）`,
      `【子任务原始指令】\n${worker.prompt}`,
      `【子 Agent 交卷摘要】\n${worker.workerSummary?.summary || run.finalSummary?.slice(0, 2000) || run.output.slice(-1500)}`,
      worker.workerSummary?.verificationCommand
        ? `【子 Agent 报告验证命令】${worker.workerSummary.verificationCommand} -> passed=${String(worker.workerSummary.verificationPassed)}`
        : "",
      `【${reqBlock}】`,
      `【本轮真实多仓 Git Diff 摘要】\n${diffLines.join("\n").slice(0, 9000)}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const completion = await completeChat(settings, [
      {
        role: "system",
        content:
          "你是严谨的代码研发验收评审助手，仅输出合法 JSON 对象（字段 verdict, feedback, missingItems）。仅当明显漏做任务要求、存在语法/逻辑缺陷或测试未通过时才返回 changes_requested。",
      },
      { role: "user", content: prompt },
    ]);
    const raw = (completion.content || "").trim();
    const jsonStart = raw.indexOf("{");
    const jsonEnd = raw.lastIndexOf("}");
    if (jsonStart < 0 || jsonEnd <= jsonStart) return null;
    try {
      const parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1)) as {
        verdict?: string;
        feedback?: string;
        missingItems?: unknown[];
      };
      const verdict = parsed.verdict === "changes_requested" ? "changes_requested" : "approved";
      const feedback =
        String(parsed.feedback || "").trim() ||
        (verdict === "approved" ? "已核对本轮改动，符合预期。" : "存在待修补项，请核对后重跑。");
      const missingItems = Array.isArray(parsed.missingItems)
        ? parsed.missingItems
            .map((i) => String(i).trim())
            .filter(Boolean)
            .slice(0, 8)
        : undefined;
      return {
        verdict,
        feedback,
        ...(missingItems?.length ? { missingItems } : {}),
      };
    } catch {
      return null;
    }
  };
}

export function registerOrchestrationRoutes(
  app: FastifyInstance,
  options: {
    home: string;
    apiOrigin: string;
    orchestrationManager: OrchestrationManager;
    workerSessionManager?: WorkerSessionManager;
    generateWorkspaceHandoff: (
      workspaceId: string,
      customNote?: string,
    ) => Promise<{ path: string; filename: string; markdown: string; launchPrompt: string }>;
  },
) {
  const load = () => readState(options.home);
  const manager = options.orchestrationManager;
  const workerSessions = options.workerSessionManager ?? defaultWorkerSessionManager;

  /** 查询当前电脑 4 个 Worker Agent（Claude/Grok/Codex/Antigravity）的真实协议通道与安装状态。 */
  app.get("/local/worker-agents/catalog", async () => {
    const state = load();
    const overrides = buildEffectiveWorkerAgentOverrides(state);
    return {
      agents: workerSessions.detectCatalog(overrides),
      overrides: state.workerAgents ?? {},
    };
  });

  /** 保存本机 Worker Agent 自定义 ACP / CLI / App 路径覆盖，立即刷新能力目录。 */
  app.patch("/local/worker-agents/overrides", async (request) => {
    const body = (request.body ?? {}) as { overrides?: unknown };
    const current = load();
    const cleaned = sanitizeWorkerAgentOverrides(body.overrides ?? body);
    writeState({ ...current, workerAgents: cleaned }, options.home);
    const updated = load();
    return {
      agents: workerSessions.detectCatalog(buildEffectiveWorkerAgentOverrides(updated)),
      overrides: updated.workerAgents ?? {},
    };
  });

  /** 查询单个常驻/历史 Worker Session 详细事件流与产出状态。 */
  app.get("/local/worker-sessions/:sessionId", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const session = workerSessions.getSession(options.home, sessionId);
    if (!session) {
      return reply
        .code(404)
        .send({ code: "WORKER_SESSION_NOT_FOUND", message: "未找到该 Worker 会话" });
    }
    return { session };
  });

  /** SSE 实时订阅单个 Worker Session 的 CanonicalAgentEvent 增量流。 */
  app.get("/local/worker-sessions/:sessionId/stream", async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const session = workerSessions.getSession(options.home, sessionId);
    if (!session) {
      return reply
        .code(404)
        .send({ code: "WORKER_SESSION_NOT_FOUND", message: "未找到该 Worker 会话" });
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    raw.flushHeaders?.();
    writeSse(raw, "snapshot", { session });
    if (session.status !== "running") {
      writeSse(raw, "done", { session });
      raw.end();
      return;
    }
    const heartbeat = setInterval(() => {
      if (!raw.writableEnded && !raw.destroyed) raw.write(": ping\n\n");
    }, 25_000);
    heartbeat.unref();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsub();
    };
    const unsub = workerSessions.subscribe(sessionId, (msg) => {
      if (closed || raw.writableEnded || raw.destroyed) {
        cleanup();
        return;
      }
      if (msg.type === "event") {
        writeSse(raw, "event", { event: msg.event, session: msg.record });
      } else if (msg.type === "done") {
        writeSse(raw, "done", { session: msg.record });
        cleanup();
        if (!raw.writableEnded && !raw.destroyed) raw.end();
      }
    });
    raw.on("close", cleanup);
  });

  app.get("/local/workspaces/:id/orchestrations", async (request) => {
    const workspaceId = (request.params as { id: string }).id;
    return { items: manager.listBatches({ workspaceId }) };
  });

  app.get("/local/orchestrations/:batchId", async (request, reply) => {
    const batchId = (request.params as { batchId: string }).batchId;
    const batch = manager.getBatch(batchId);
    if (!batch) {
      return reply.code(404).send({ code: "ORCHESTRATION_NOT_FOUND", message: "未找到该编排批次" });
    }
    return { batch };
  });

  app.get("/local/orchestrations/:batchId/stream", async (request, reply) => {
    const batchId = (request.params as { batchId: string }).batchId;
    const batch = manager.getBatch(batchId);
    if (!batch) {
      return reply.code(404).send({ code: "ORCHESTRATION_NOT_FOUND", message: "未找到该编排批次" });
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    raw.flushHeaders?.();
    writeSse(raw, "snapshot", { batch });

    const terminal =
      batch.status === "completed" ||
      batch.status === "partial_failed" ||
      batch.status === "cancelled";
    if (terminal) {
      writeSse(raw, "done", { batch });
      raw.end();
      return;
    }

    const heartbeat = setInterval(() => {
      if (!raw.writableEnded && !raw.destroyed) {
        raw.write(": ping\n\n");
      }
    }, 25_000);
    heartbeat.unref();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsub();
    };

    const unsub = manager.subscribeBatch(batchId, (event) => {
      if (closed || raw.writableEnded || raw.destroyed) {
        cleanup();
        return;
      }
      writeSse(raw, event.type, event);
      if (event.type === "done") {
        cleanup();
        if (!raw.writableEnded && !raw.destroyed) raw.end();
      }
    });
    raw.on("close", cleanup);
  });

  app.post("/local/workspaces/:id/orchestrations", async (request, reply) => {
    const workspaceId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as {
      title?: string;
      goal?: string;
      parentSessionId?: string;
      parentCardId?: string;
      autoReviewPolicy?: { enabled?: boolean; maxRetriesPerWorker?: number };
      workers?: Array<{
        taskKey?: string;
        role?: string;
        title?: string;
        prompt?: string;
        repositoryId?: string;
        repositoryAlias?: string;
        tool?: string;
        agentId?: string;
        permissionMode?: string;
        dependsOn?: string[];
        maxRetries?: number;
      }>;
    };
    const state = load();
    const mount = state.mounts[workspaceId];
    if (!mount?.directory || !fs.existsSync(mount.directory)) {
      return reply.code(409).send({
        code: "WORKSPACE_NOT_MOUNTED",
        message: "请先在当前电脑挂载该 Workspace 本地副本后再发起编排",
      });
    }
    const rawWorkers = Array.isArray(body.workers) ? body.workers : [];
    if (rawWorkers.length === 0) {
      return reply.code(400).send({
        code: "MISSING_WORKERS",
        message: "编排批次至少需要 1 个子 Agent 任务",
      });
    }

    const ctx = await buildWorkspaceArtifactsInput({
      apiOrigin: options.apiOrigin,
      home: options.home,
      state,
      workspaceId,
      orchestrationManager: manager,
    });

    let baseHandoffMarkdown = "";
    try {
      const brief = await options.generateWorkspaceHandoff(workspaceId);
      baseHandoffMarkdown = brief.markdown;
    } catch {
      // non-fatal
    }

    const resolvedWorkers: CreateOrchestrationWorkerInput[] = rawWorkers.map((item, idx) => {
      const explicitAgentId = resolveWorkerAgentId(item.agentId);
      const tool: ManagedCliTool = isManagedCliTool(item.tool)
        ? item.tool
        : explicitAgentId
          ? workerAgentIdToLegacyCliTool(explicitAgentId)
          : "claudecode-cli";
      const matchedRepo = item.repositoryId
        ? ctx.repoTargets.find((r) => r.repositoryId === item.repositoryId)
        : item.repositoryAlias
          ? ctx.repoTargets.find(
              (r) => r.alias.toLowerCase() === String(item.repositoryAlias).trim().toLowerCase(),
            )
          : undefined;
      if ((item.repositoryId || item.repositoryAlias) && !matchedRepo) {
        throw new Error(
          `子任务 ${idx + 1} 指定的仓库「${item.repositoryAlias || item.repositoryId}」未挂载在当前 Workspace`,
        );
      }
      const executionCwd = matchedRepo?.folderPath || mount.directory;
      return {
        taskKey: String(item.taskKey || `w${idx + 1}`).trim() || `w${idx + 1}`,
        role:
          String(item.role || "").trim() ||
          (matchedRepo ? `${matchedRepo.alias} 开发` : "子 Agent"),
        title: String(item.title || "").trim() || String(item.prompt || "").slice(0, 72),
        prompt: String(item.prompt || "").trim(),
        ...(matchedRepo?.repositoryId ? { repositoryId: matchedRepo.repositoryId } : {}),
        ...(matchedRepo?.alias ? { repositoryAlias: matchedRepo.alias } : {}),
        targetScope: matchedRepo ? "repository" : "workspace",
        isolationMode: "workspace",
        executionCwd,
        tool,
        ...(explicitAgentId ? { agentId: explicitAgentId } : {}),
        permissionMode: normalizePermissionMode(item.permissionMode ?? "edit"),
        dependsOn: Array.isArray(item.dependsOn)
          ? item.dependsOn.map((d) => String(d).trim()).filter(Boolean)
          : [],
        configuredCommand: resolveToolCommandForIde(tool, state.tools),
        ...(typeof item.maxRetries === "number" ? { maxRetries: item.maxRetries } : {}),
      };
    });

    const batch = await manager.createAndStartBatch({
      workspaceId,
      workspaceSlug: ctx.workspaceSlug,
      workspaceDirectory: mount.directory,
      ...(body.parentSessionId ? { parentSessionId: body.parentSessionId } : {}),
      ...(body.parentCardId ? { parentCardId: body.parentCardId } : {}),
      title: String(body.title || "").trim() || `多 Agent 编排（${resolvedWorkers.length} 项）`,
      goal: String(body.goal || "").trim(),
      autoReviewPolicy: body.autoReviewPolicy,
      repoTargets: ctx.repoTargets.map((r) => ({
        ...(r.repositoryId ? { repositoryId: r.repositoryId } : {}),
        alias: r.alias,
        folderPath: r.folderPath,
      })),
      ...(ctx.requirement ? { acceptanceRequirement: ctx.requirement } : {}),
      baseHandoffMarkdown,
      workers: resolvedWorkers,
    });
    return reply.code(202).send({ batch });
  });

  app.post("/local/orchestrations/:batchId/workers/:dispatchId/resume", async (request, reply) => {
    const { batchId, dispatchId } = request.params as { batchId: string; dispatchId: string };
    const body = (request.body ?? {}) as { prompt?: string; tool?: string };
    const existing = manager.getBatch(batchId);
    if (!existing) {
      return reply.code(404).send({ code: "ORCHESTRATION_NOT_FOUND", message: "未找到该编排批次" });
    }
    const state = load();
    const ctx = await buildWorkspaceArtifactsInput({
      apiOrigin: options.apiOrigin,
      home: options.home,
      state,
      workspaceId: existing.workspaceId,
      orchestrationManager: manager,
    });
    const batch = await manager.resumeWorker(batchId, dispatchId, String(body.prompt || ""), {
      workspaceDirectory: ctx.workspaceDirectory,
      repoTargets: ctx.repoTargets.map((r) => ({
        ...(r.repositoryId ? { repositoryId: r.repositoryId } : {}),
        alias: r.alias,
        folderPath: r.folderPath,
      })),
      ...(ctx.requirement ? { acceptanceRequirement: ctx.requirement } : {}),
      ...(isManagedCliTool(body.tool) ? { tool: body.tool } : {}),
    });
    return reply.code(202).send({ batch });
  });

  app.post("/local/orchestrations/:batchId/workers/:dispatchId/review", async (request, reply) => {
    const { batchId, dispatchId } = request.params as { batchId: string; dispatchId: string };
    const existing = manager.getBatch(batchId);
    if (!existing) {
      return reply.code(404).send({ code: "ORCHESTRATION_NOT_FOUND", message: "未找到该编排批次" });
    }
    const state = load();
    let requirement;
    try {
      const ctx = await buildWorkspaceArtifactsInput({
        apiOrigin: options.apiOrigin,
        home: options.home,
        state,
        workspaceId: existing.workspaceId,
        orchestrationManager: manager,
      });
      requirement = ctx.requirement;
    } catch {
      requirement = undefined;
    }
    return await manager.triggerManualReview(batchId, dispatchId, requirement);
  });

  app.post("/local/orchestrations/:batchId/workers/:dispatchId/cancel", async (request, reply) => {
    const { batchId, dispatchId } = request.params as { batchId: string; dispatchId: string };
    const batch = manager.cancelWorker(batchId, dispatchId);
    if (!batch) {
      return reply
        .code(404)
        .send({ code: "ORCHESTRATION_NOT_FOUND", message: "未找到该子 Agent 任务" });
    }
    return { batch };
  });

  app.post("/local/orchestrations/:batchId/cancel", async (request, reply) => {
    const { batchId } = request.params as { batchId: string };
    const batch = manager.cancelBatch(batchId);
    if (!batch) {
      return reply.code(404).send({ code: "ORCHESTRATION_NOT_FOUND", message: "未找到该编排批次" });
    }
    return { batch };
  });

  app.post("/local/orchestrations/decisions/:decisionId/answer", async (request) => {
    const { decisionId } = request.params as { decisionId: string };
    const body = (request.body ?? {}) as { answer?: string; answeredBy?: "supervisor" | "user" };
    const decision = manager.answerDecision(
      decisionId,
      String(body.answer || ""),
      body.answeredBy === "supervisor" ? "supervisor" : "user",
    );
    return { decision };
  });

  /** 本机回环 MCP Streamable HTTP 端点（仅允许 127.0.0.1 / ::1 + Bearer callbackToken）。 */
  app.post("/local/orchestrations/mcp/:dispatchId", async (request, reply) => {
    if (!isLoopbackAddress(request.ip || request.socket?.remoteAddress)) {
      return reply.code(403).send({ code: "LOOPBACK_ONLY", message: "仅允许本机回环访问" });
    }
    const { dispatchId } = request.params as { dispatchId: string };
    const auth =
      (typeof request.headers.authorization === "string" && request.headers.authorization) ||
      (typeof request.headers["x-cwm-callback-token"] === "string" &&
        request.headers["x-cwm-callback-token"]) ||
      "";
    const handlers = manager.resolveCallbackHandlers(dispatchId, auth);
    if (!handlers) {
      return reply.code(401).send({ code: "INVALID_CALLBACK_TOKEN", message: "回环回调鉴权失败" });
    }
    const result = await handleOrchestrationMcpRequest(request.body, handlers);
    if (result.statusCode === 202 && !result.body) {
      return reply.code(202).send();
    }
    return reply.code(result.statusCode).send(result.body ?? {});
  });

  /** 纯 HTTP 回环回调兜底端点（供不支持动态 MCP 注入的 CLI / 脚本调用）。 */
  app.post("/local/orchestrations/callback/:dispatchId/:action", async (request, reply) => {
    if (!isLoopbackAddress(request.ip || request.socket?.remoteAddress)) {
      return reply.code(403).send({ code: "LOOPBACK_ONLY", message: "仅允许本机回环访问" });
    }
    const { dispatchId, action } = request.params as { dispatchId: string; action: string };
    const auth =
      (typeof request.headers.authorization === "string" && request.headers.authorization) ||
      (typeof request.headers["x-cwm-callback-token"] === "string" &&
        request.headers["x-cwm-callback-token"]) ||
      "";
    const handlers = manager.resolveCallbackHandlers(dispatchId, auth);
    if (!handlers) {
      return reply.code(401).send({ code: "INVALID_CALLBACK_TOKEN", message: "回环回调鉴权失败" });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (action === "report_plan") {
      const saved = await handlers.reportPlan({
        title: String(body.title || "").trim() || "子 Agent 方案",
        markdown: String(body.markdown || "").trim(),
        targetFiles: Array.isArray(body.target_files)
          ? body.target_files.map((i) => String(i).trim()).filter(Boolean)
          : undefined,
      });
      return { ok: true, ...saved };
    }
    if (action === "ask_supervisor") {
      const res = await handlers.askSupervisor({
        question: String(body.question || "").trim(),
        context: typeof body.context === "string" ? body.context : undefined,
        options: Array.isArray(body.options)
          ? body.options.map((i) => String(i).trim()).filter(Boolean)
          : undefined,
        recommendedOption:
          typeof body.recommended_option === "string" ? body.recommended_option : undefined,
        waitForAnswer: body.wait_for_answer !== false,
      });
      return { ok: true, ...res };
    }
    if (action === "worker_done") {
      const res = await handlers.workerDone({
        summary: String(body.summary || "").trim(),
        verificationCommand:
          typeof body.verification_command === "string" ? body.verification_command : undefined,
        verificationPassed:
          typeof body.verification_passed === "boolean" ? body.verification_passed : undefined,
        risks: Array.isArray(body.risks)
          ? body.risks.map((i) => String(i).trim()).filter(Boolean)
          : undefined,
      });
      return { ok: true, ...res };
    }
    return reply.code(400).send({ code: "UNKNOWN_ACTION", message: `未知回调动作：${action}` });
  });
}
