import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeSystemControlAction } from "../../client/agent-system-control.ts";
import { createChatAgentTools } from "../../client/agent-tools.ts";
import { buildClient } from "../../client/server.ts";
import { readState, writeState } from "../../client/state.ts";

function startMockApiServer() {
  const savedMessages: Array<Record<string, unknown>> = [];
  const cards = new Map<string, Record<string, unknown>>();
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      if (url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (url === "/api/notifications" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (url === "/api/settings/version-numbering" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ enabled: true, start_version: "V1.9.10", baseline: "V1.9.10" }));
        return;
      }
      if (url === "/api/members" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            items: [
              {
                slug: "jason",
                display_name: "Jason",
                aliases: [],
                active_requirement_count: 1,
                active_workspace_count: 1,
              },
            ],
          }),
        );
        return;
      }
      if (url === "/api/members/me" && req.method === "PATCH") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ slug: "jason", display_name: "Jason" }));
        return;
      }
      if (url === "/api/chats/sess-team-1" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "sess-team-1",
            title: "关闭团队协作测试",
            messages: [],
          }),
        );
        return;
      }
      if (url === "/api/chats/sess-team-1/messages" && req.method === "POST") {
        const msgId = `msg-${savedMessages.length + 1}`;
        const rawCards = Array.isArray(jsonBody.action_cards)
          ? (jsonBody.action_cards as Array<Record<string, unknown>>)
          : [];
        const storedCards = rawCards.map((card, idx) => {
          const cardId = `card-${savedMessages.length + 1}-${idx + 1}`;
          const stored = {
            id: cardId,
            session_id: "sess-team-1",
            message_id: msgId,
            intent: card.intent,
            title: card.title,
            status: "pending",
            payload: card.payload ?? {},
            preview: card.preview ?? {},
            result: {},
            error_message: "",
          };
          cards.set(cardId, stored);
          return stored;
        });
        const record = { id: msgId, ...jsonBody, action_cards: storedCards };
        savedMessages.push(record);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(record));
        return;
      }
      const actionMatch = /^\/api\/chats\/actions\/([^/?]+)$/.exec(url);
      if (actionMatch && req.method === "GET") {
        const found = cards.get(decodeURIComponent(actionMatch[1]!));
        if (!found) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "not found" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(found));
        return;
      }
      if (actionMatch && req.method === "PATCH") {
        const cardId = decodeURIComponent(actionMatch[1]!);
        const found = cards.get(cardId);
        if (!found) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "not found" }));
          return;
        }
        const next = { ...found, ...jsonBody };
        cards.set(cardId, next);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(next));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: [], total: 0, page: 1, page_size: 100 }));
    });
  });

  return {
    savedMessages,
    cards,
    listen: () =>
      new Promise<string>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`);
        });
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function startMockLlmServer() {
  let round = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      round += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      if (round === 1) {
        const callChunk = {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_close_team",
                    type: "function",
                    function: {
                      name: "execute_system_quick_action",
                      arguments: JSON.stringify({ action: "set_team_mode", enabled: false }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        };
        res.write(`data: ${JSON.stringify(callChunk)}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      const replyChunk = {
        choices: [
          {
            delta: { content: "已为你关闭团队协作模式，界面已切换为本机单机模式。" },
            finish_reason: null,
          },
        ],
      };
      res.write(`data: ${JSON.stringify(replyChunk)}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  return {
    listen: () =>
      new Promise<string>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`);
        });
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("全系统控制工具支持读取状态、即时关闭团队协作/释放轮询/切主题/启停 Skill 与 Tool，且支持撤销回执", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-sysctl-"));
  const remoteApi = startMockApiServer();
  const remoteOrigin = await remoteApi.listen();
  const localOrigin = "http://127.0.0.1:19999";

  let disposeCount = 0;
  const fakeWatcher = {
    dispose: () => {
      disposeCount += 1;
    },
    listActive: () => [],
  };

  try {
    writeState(
      {
        root: "",
        git: "git",
        tools: {},
        mounts: {},
        repositoryPaths: {},
        team: {
          enabled: true,
          apiOrigin: remoteOrigin,
          member: "jason",
          displayName: "Jason",
        },
      },
      home,
    );

    const tools = createChatAgentTools(localOrigin, () => readState(home), {
      home,
      pipelineWatcher: fakeWatcher as never,
    });
    const getStateTool = tools.find((t) => t.name === "get_system_state");
    const quickTool = tools.find((t) => t.name === "execute_system_quick_action");
    const proposeTool = tools.find((t) => t.name === "propose_system_control");
    assert.ok(getStateTool && quickTool && proposeTool);

    const overview = await getStateTool.execute({ section: "overview" });
    assert.equal((overview.data as { team: { enabled: boolean } }).team.enabled, true);

    // 1. 即时关闭团队协作：真实写入 state.json + 释放 pipelineWatcher + 推送 team_mode_changed + 生成撤销回执
    const disableRes = await quickTool.execute({ action: "set_team_mode", enabled: false });
    assert.equal(readState(home).team?.enabled, false);
    assert.equal(disposeCount, 1);
    assert.equal(disableRes.uiEffects?.length, 1);
    assert.equal(disableRes.uiEffects?.[0]?.type, "team_mode_changed");
    assert.equal(
      disableRes.uiEffects?.[0]?.type === "team_mode_changed" &&
        disableRes.uiEffects[0].originChanged,
      true,
    );
    assert.equal(disableRes.proposal?.intent, "system_control");
    assert.equal(disableRes.proposal?.preview?.quick_receipt, true);

    // 2. 点击回执卡片撤销：重新开启团队协作并输出 client_effects
    const undoOutcome = await executeSystemControlAction(
      {
        apiOrigin: localOrigin,
        home,
        load: () => readState(home),
        pipelineWatcher: fakeWatcher as never,
      },
      {
        payload: disableRes.proposal!.payload,
        preview: disableRes.proposal!.preview,
      },
    );
    assert.equal(undoOutcome.status, "succeeded");
    assert.equal(readState(home).team?.enabled, true);
    const undoEffects = undoOutcome.result?.client_effects as Array<{
      type: string;
      enabled?: boolean;
    }>;
    assert.equal(undoEffects[0]?.type, "team_mode_changed");
    assert.equal(undoEffects[0]?.enabled, true);

    // 3. 切主题与站内跳转（拒绝非法外链）
    const themeRes = await quickTool.execute({ action: "set_theme", theme: "dark" });
    assert.deepEqual(themeRes.uiEffects?.[0], {
      type: "set_theme",
      theme: "dark",
      message: "已切换外观主题为「深色」",
    });
    const navRes = await quickTool.execute({ action: "navigate", to: "settings" });
    assert.equal(navRes.uiEffects?.[0]?.type === "navigate" && navRes.uiEffects[0].to, "/settings");
    await assert.rejects(
      () => quickTool.execute({ action: "navigate", to: "//evil.example/phish" }),
      /无效的站内页面路径/,
    );

    // 4. 启停 Skill 与内置工具
    const skillOff = await quickTool.execute({
      action: "toggle_skill",
      skill_id: "repo-summary",
      enabled: false,
    });
    assert.ok((readState(home).disabledSkills ?? []).includes("repo-summary"));
    assert.equal(skillOff.uiEffects?.[0]?.type, "invalidate_queries");
    await quickTool.execute({
      action: "toggle_skill",
      skill_id: "repo-summary",
      enabled: true,
    });
    assert.ok(!(readState(home).disabledSkills ?? []).includes("repo-summary"));

    const toolOff = await quickTool.execute({
      action: "toggle_agent_tool",
      tool_name: "list_repositories",
      enabled: false,
    });
    assert.ok((readState(home).disabledTools ?? []).includes("list_repositories"));
    assert.equal(toolOff.uiEffects?.[0]?.type, "invalidate_queries");
    await quickTool.execute({ action: "toggle_agent_tool", reset_all: true });
    assert.deepEqual(readState(home).disabledTools ?? [], []);
  } finally {
    await remoteApi.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("对话流中关闭团队协作并发生后端切换时，SSE 推送 ui_effect 且原会话落库与撤销卡片均零 404", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-sysctl-e2e-"));
  const remoteApi = startMockApiServer();
  const localApi = startMockApiServer();
  const llm = startMockLlmServer();
  const [remoteOrigin, localOrigin, llmOrigin] = await Promise.all([
    remoteApi.listen(),
    localApi.listen(),
    llm.listen(),
  ]);

  const app = await buildClient({
    apiOrigin: localOrigin,
    home,
    updater: { disableAutoTimer: true },
  });

  try {
    writeState(
      {
        root: "",
        git: "git",
        tools: {},
        mounts: {},
        repositoryPaths: {},
        ai: { baseUrl: llmOrigin, model: "mock-chat", apiKey: "sk-test" },
        team: {
          enabled: true,
          apiOrigin: remoteOrigin,
          member: "jason",
          displayName: "Jason",
        },
      },
      home,
    );

    const turnRes = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/sess-team-1/turns",
      payload: { content: "关闭团队协作", mentions: [] },
    });
    assert.equal(turnRes.statusCode, 200);
    assert.match(turnRes.body, /event: ui_effect/);
    assert.match(turnRes.body, /"type":"team_mode_changed"/);
    assert.match(turnRes.body, /"enabled":false/);
    assert.match(turnRes.body, /event: persisted/);
    assert.match(turnRes.body, /event: done/);

    // 真实写入本机 state.json 关闭团队协作
    assert.equal(readState(home).team?.enabled, false);
    // 助手消息与撤销卡片已无 404 地落库至发起会话的远端后端
    assert.equal(remoteApi.savedMessages.length, 2);
    const assistantSaved = remoteApi.savedMessages[1] as {
      action_cards?: Array<{ id: string; intent: string }>;
    };
    assert.equal(assistantSaved.action_cards?.[0]?.intent, "system_control");
  } finally {
    await app.close();
    await Promise.all([remoteApi.close(), localApi.close(), llm.close()]);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
