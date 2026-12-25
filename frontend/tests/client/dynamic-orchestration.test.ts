import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChatAgentTools } from "../../client/agent-tools.ts";
import { buildClient } from "../../client/server.ts";
import { writeState } from "../../client/state.ts";

function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => handler(req, body, res));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("server address unavailable");
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

test("全工具通用编排与延迟编译：白名单外工具（schedule -> archive -> send_notification / create_workspace -> open_workspace_tool）通过 $task:<id>.<path> 零特判串联", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-dyn-orch-generic-"));
  const cards = new Map<string, Record<string, unknown>>();
  let releaseCreated = false;
  let archived = false;
  let notifySent = false;
  const linkedReqKeys: string[] = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/requirements?")) {
      return json(200, {
        items: [{ id: "req-40", key: "D-040", title: "特殊商品策略恢复" }],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases?")) {
      return json(200, {
        items: releaseCreated
          ? [
              {
                id: "rel-24",
                name: "2026-12-24",
                release_date: "2026-12-24",
                published_at: archived ? "2026-12-25T08:00:00Z" : null,
                archived_at: archived ? "2026-12-25T08:00:00Z" : null,
              },
            ]
          : [],
        total: releaseCreated ? 1 : 0,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-40/schedule-preview")) {
      return json(200, {
        summary: "将排到 2026-12-24，并新建版本",
        token: "sched-tok-1",
        changes: [],
      });
    }
    if (req.method === "POST" && url === "/api/requirements/req-40/schedule") {
      releaseCreated = true;
      linkedReqKeys.push("D-040");
      return json(200, { id: "rel-24", name: "2026-12-24" });
    }
    if (req.method === "GET" && url === "/api/releases/rel-24/archive-preview") {
      return json(200, {
        name: "2026-12-24",
        requirement_count: linkedReqKeys.length,
        workspace_count: 0,
        requirements: linkedReqKeys.map((key) => ({ key, title: "特殊商品策略恢复" })),
      });
    }
    if (req.method === "GET" && url === "/api/releases/rel-24/plan-preview?operation=publish") {
      return json(200, {
        summary: "归档后版本号冻结",
        token: "pub-tok",
        changes: [],
      });
    }
    if (req.method === "POST" && url === "/api/releases/rel-24/archive") {
      archived = true;
      return json(200, { id: "rel-24", name: "2026-12-24", archived_at: "2026-12-25T08:00:00Z" });
    }
    if (req.method === "GET" && url === "/api/releases/rel-24/push-plan/notification-preview") {
      return json(200, {
        channel_configured: true,
        platform: "wecom",
        already_sent: false,
        token: "notify-tok-1",
        content: "【发版计划】2026-12-24 包含 D-040",
      });
    }
    if (req.method === "POST" && url === "/api/releases/rel-24/push-plan/notify") {
      notifySent = true;
      return json(200, { ok: true });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState({ root: home, git: "git", tools: {}, repositoryPaths: {}, mounts: {} }, home);
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const tools = createChatAgentTools(backend.origin, () => ({
    root: home,
    git: "git",
    tools: {},
    repositoryPaths: {},
    mounts: {},
  }));
  const planTool = tools.find((t) => t.name === "propose_task_plan")!;

  try {
    // send_notification 原先不在 ALLOWED_PLAN_INTENTS 中，且通过通用 $task:t1.id 引用前置版本并延迟编译！
    const planned = await planTool.execute({
      tasks: [
        {
          id: "t1",
          intent: "schedule_requirement",
          params: { requirement_key_or_id: "D-040", release_date: "2026-12-24" },
        },
        {
          id: "t2",
          tool: "propose_send_notification",
          params: { release: "$task:t1.id", kind: "push_plan" },
        },
        {
          id: "t3",
          tool: "propose_archive_release",
          params: { release: "$task:t1.id" },
          depends_on: ["t2"],
        },
      ],
    });
    assert.equal(planned.proposal?.intent, "task_plan");
    const tasks = planned.proposal?.payload.tasks as Array<{
      id: string;
      intent: string;
      depends_on: string[];
      preview: Record<string, unknown>;
    }>;
    assert.equal(tasks.length, 3);
    assert.equal(tasks[1].intent, "send_notification");
    assert.deepEqual(tasks[1].depends_on, ["t1"]);
    assert.equal(tasks[1].preview.deferred_preview, true);
    assert.equal(tasks[2].intent, "archive_release");

    cards.set("card-generic-3", {
      id: "card-generic-3",
      session_id: "s-gen",
      message_id: "m-1",
      intent: "task_plan",
      title: planned.proposal!.title,
      status: "pending",
      payload: planned.proposal!.payload,
      preview: planned.proposal!.preview,
      result: {},
      error_message: "",
    });

    // 1. 执行：t1 建版排期成功 -> t2 自动延迟编译出真实推送文案并暂停 waiting_confirm
    const step1 = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-generic-3/execute",
      payload: {},
    });
    assert.equal(step1.statusCode, 200);
    const s1Body = JSON.parse(step1.body) as {
      status: string;
      payload: {
        tasks: Array<{
          status: string;
          payload: Record<string, unknown>;
          preview: Record<string, unknown>;
        }>;
      };
    };
    assert.equal(s1Body.status, "pending");
    assert.equal(s1Body.payload.tasks[0].status, "succeeded");
    assert.equal(s1Body.payload.tasks[1].status, "waiting_confirm");
    assert.equal(s1Body.payload.tasks[1].payload.release_id, "rel-24");
    assert.match(String(s1Body.payload.tasks[1].payload.content || ""), /D-040/);
    assert.equal(notifySent, false);

    // 2. 确认 t2 -> 群通知发出，自动推进到 t3 延迟编译归档影响并暂停 waiting_confirm
    const step2 = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-generic-3/execute",
      payload: { confirmedTaskId: "t2" },
    });
    assert.equal(step2.statusCode, 200);
    const s2Body = JSON.parse(step2.body) as {
      status: string;
      payload: { tasks: Array<{ status: string; preview: Record<string, unknown> }> };
    };
    assert.equal(notifySent, true);
    assert.equal(s2Body.payload.tasks[1].status, "succeeded");
    assert.equal(s2Body.payload.tasks[2].status, "waiting_confirm");
    assert.equal(s2Body.payload.tasks[2].preview.requirement_count, 1);

    // 3. 确认 t3 -> 归档完成，全部 3/3 成功
    const step3 = await app.inject({
      method: "POST",
      url: "/local/agent/actions/card-generic-3/execute",
      payload: { confirmedTaskId: "t3" },
    });
    assert.equal(step3.statusCode, 200);
    const s3Body = JSON.parse(step3.body) as {
      status: string;
      result: { completed_count?: number };
    };
    assert.equal(archived, true);
    assert.equal(s3Body.status, "succeeded");
    assert.equal(s3Body.result.completed_count, 3);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("动态编排与运行期 Replan：propose_task_plan(after_execute=continue_agent) 挂起 StateGraph 检查点，卡片执行后经 /resume 回填真实结果并动态生成下一阶段卡片", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-dyn-orch-replan-"));
  const cards = new Map<string, Record<string, unknown>>();
  const messages: Array<Record<string, unknown>> = [];
  let releaseCreated = false;
  let llmRound = 0;
  let observedToolResultInRound2 = "";

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/requirements?")) {
      return json(200, {
        items: [{ id: "req-40", key: "D-040", title: "特殊商品策略恢复" }],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases?")) {
      return json(200, {
        items: releaseCreated
          ? [{ id: "rel-24", name: "2026-12-24", release_date: "2026-12-24", published_at: null }]
          : [],
        total: releaseCreated ? 1 : 0,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/req-40/schedule-preview")) {
      return json(200, { summary: "将排到 2026-12-24，并新建版本", token: "tok-1", changes: [] });
    }
    if (req.method === "POST" && url === "/api/requirements/req-40/schedule") {
      releaseCreated = true;
      return json(200, { id: "rel-24", name: "2026-12-24" });
    }
    if (req.method === "GET" && url === "/api/releases/rel-24/archive-preview") {
      return json(200, {
        name: "2026-12-24",
        requirement_count: 1,
        workspace_count: 0,
        requirements: [{ key: "D-040", title: "特殊商品策略恢复" }],
      });
    }
    if (req.method === "GET" && url === "/api/releases/rel-24/plan-preview?operation=publish") {
      return json(200, { summary: "归档后版本号冻结", token: "pub-1", changes: [] });
    }
    if (req.method === "GET" && url === "/api/chats/s-replan") {
      return json(200, { id: "s-replan", title: "动态编排测试", messages });
    }
    if (req.method === "POST" && url === "/api/chats/s-replan/messages") {
      const parsed = JSON.parse(body) as {
        role: string;
        content_md?: string;
        action_cards?: Array<Record<string, unknown>>;
      };
      const msgId = `m-${messages.length + 1}`;
      const savedCards = (parsed.action_cards ?? []).map((c, i) => {
        const cardObj = {
          id: `card-${messages.length + 1}-${i + 1}`,
          session_id: "s-replan",
          message_id: msgId,
          status: "pending",
          result: {},
          error_message: "",
          ...c,
        };
        cards.set(String(cardObj.id), cardObj);
        return cardObj;
      });
      const msg = {
        id: msgId,
        role: parsed.role,
        content_md: parsed.content_md || "",
        action_cards: savedCards,
      };
      messages.push(msg);
      return json(201, msg);
    }
    if (req.method === "GET" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const row = cards.get(id);
      return row ? json(200, row) : json(404, { message: "not found" });
    }
    if (req.method === "PATCH" && url.startsWith("/api/chats/actions/")) {
      const id = url.split("/").pop() || "";
      const merged = { ...(cards.get(id) || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      cards.set(id, merged);
      return json(200, merged);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    llmRound += 1;
    const parsed = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> };
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (llmRound === 1) {
      // 第一阶段：Agent 发出带 after_execute="continue_agent" 的排期动作卡，期望执行完后自动回调自己继续决定归档
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_stage_1",
                    type: "function",
                    function: {
                      name: "propose_schedule_requirement",
                      arguments: JSON.stringify({
                        requirement_key_or_id: "D-040",
                        release_date: "2026-12-24",
                        after_execute: "continue_agent",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (llmRound === 2) {
      // 唤醒后：Agent 看到了真实落库后的 rel-24，动态调用 propose_archive_release 产出第二阶段归档卡！
      const toolMsg = [...parsed.messages].reverse().find((m) => m.role === "tool");
      observedToolResultInRound2 = String(toolMsg?.content || "");
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_stage_2",
                    type: "function",
                    function: {
                      name: "propose_archive_release",
                      arguments: JSON.stringify({ release: "rel-24" }),
                    },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "已根据排期真实结果动态生成归档确认卡。" } }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "glm-test", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // 1. 首轮对话：Agent 发出带 after_execute="continue_agent" 的排期卡，StateGraph 挂起检查点
    const turn1 = await fetch(`${address}/local/agent/sessions/s-replan/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "先把 D-040 排到 2026-12-24，再根据结果决定是否归档" }),
    });
    assert.equal(turn1.status, 200);
    await turn1.text();

    const firstCard = [...cards.values()][0] as {
      id: string;
      intent: string;
      preview: { checkpoint_thread_id?: string; auto_resume_on_approve?: boolean };
    };
    assert.ok(firstCard, "应生成第一阶段排期卡");
    assert.equal(firstCard.intent, "schedule_requirement");
    assert.ok(firstCard.preview.checkpoint_thread_id, "必须绑定 StateGraph 检查点 threadId");
    assert.equal(firstCard.preview.auto_resume_on_approve, true);

    // 2. 用户确认执行第一阶段卡片
    const exec1 = await app.inject({
      method: "POST",
      url: `/local/agent/actions/${firstCard.id}/execute`,
      payload: {},
    });
    assert.equal(exec1.statusCode, 200);
    assert.equal(releaseCreated, true);

    // 3. 经 /resume 唤醒同一 StateGraph 线程 -> 回填真实 rel-24 结果 -> Agent 动态生成归档卡片
    const resumeRes = await fetch(`${address}/local/agent/sessions/s-replan/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: firstCard.preview.checkpoint_thread_id,
        cardId: firstCard.id,
      }),
    });
    assert.equal(resumeRes.status, 200);
    await resumeRes.text();

    assert.match(observedToolResultInRound2, /rel-24/, "唤醒后 Agent 必须观测到真实新建的 rel-24");
    const allCards = [...cards.values()] as Array<{
      intent: string;
      payload: { release_id?: string };
    }>;
    const archiveCard = allCards.find((c) => c.intent === "archive_release");
    assert.ok(archiveCard, "Agent 必须在观测结果后动态生成第二阶段归档卡");
    assert.equal(archiveCard.payload.release_id, "rel-24");
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
