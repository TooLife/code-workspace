import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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

test("code-search 默认禁用且 explicitOnly 硬隔离，开启 Worker 路由时强约束派发并补录 X-Ray supervisorContext", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-sup-iso-1-"));
  let capturedTools: Array<{ function?: { name?: string; parameters?: Record<string, unknown> } }> =
    [];
  let capturedSystem = "";

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-sup") {
      return json(200, { id: "s-sup", title: "Worker 路由测试", messages: [] });
    }
    if (req.method === "POST" && url === "/api/chats/s-sup/messages") {
      return json(201, { id: `m-${Date.now()}`, ...(JSON.parse(body) as Record<string, unknown>) });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    const parsed = JSON.parse(body) as {
      messages: Array<{ role: string; content?: string }>;
      tools?: Array<{ function?: { name?: string; parameters?: Record<string, unknown> } }>;
    };
    capturedTools = parsed.tools ?? [];
    capturedSystem = String(parsed.messages.find((m) => m.role === "system")?.content || "");
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "收到。" } }] })}\n\n`);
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
      ai: { baseUrl: llm.origin, model: "deepseek-flash", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    // 1. 默认单机状态下，code-search 已在 DEFAULT_DISABLED_SKILLS 中默认禁用
    const skillsRes = await fetch(`${address}/local/skills`);
    const skillsBody = (await skillsRes.json()) as { items: Array<{ id: string }> };
    assert.ok(
      !skillsBody.items.some((item) => item.id === "code-search"),
      "code-search 必须默认禁用",
    );

    const catalogRes = await fetch(`${address}/local/skills/catalog`);
    const catalogBody = (await catalogRes.json()) as {
      items: Array<{ id: string; enabled: boolean; explicitOnly?: boolean }>;
    };
    const csItem = catalogBody.items.find((item) => item.id === "code-search");
    assert.ok(csItem, "code-search 仍保留在 catalog 中");
    assert.equal(csItem.enabled, false);
    assert.equal(csItem.explicitOnly, true);

    // 2. 即使手动重新启用 code-search，主对话普通回合的 run_skill enum 也不得暴露 code-search（explicitOnly 硬隔离）
    await fetch(`${address}/local/skills/code-search/enabled`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });

    const turnNormal = await fetch(`${address}/local/agent/sessions/s-sup/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "帮我看看应用结构和路由" }),
    });
    assert.equal(turnNormal.status, 200);
    await turnNormal.text();
    const runSkillNormal = capturedTools.find((t) => t.function?.name === "run_skill");
    const normalEnum =
      ((runSkillNormal?.function?.parameters?.properties as Record<string, { enum?: string[] }>)
        ?.skill_id?.enum as string[] | undefined) ?? [];
    assert.ok(
      !normalEnum.includes("code-search"),
      "即使开启了 code-search，explicitOnly 也不得进入 run_skill 隐式枚举",
    );
    assert.doesNotMatch(capturedSystem, /查源码实现与跨模块调用链调用 `code-search`/);

    // 3. 开启 Supervisor -> Claude 路由时：强约束覆盖调研/文档与缺 Workspace 两步串联，并屏蔽竞争分析 Skill（repo-summary 等），同时 X-Ray 记录 supervisorContext
    const turnWorker = await fetch(`${address}/local/agent/sessions/s-sup/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "摸清楚仓库结构并输出一份开发文档",
        worker_routing: { agents: ["claude"], permission_mode: "edit", auto_dispatch: false },
      }),
    });
    assert.equal(turnWorker.status, 200);
    await turnWorker.text();

    assert.match(capturedSystem, /开发文档/);
    assert.match(capturedSystem, /propose_task_plan/);
    assert.match(capturedSystem, /propose_dispatch_workers/);

    const runSkillWorker = capturedTools.find((t) => t.function?.name === "run_skill");
    const workerEnum =
      ((runSkillWorker?.function?.parameters?.properties as Record<string, { enum?: string[] }>)
        ?.skill_id?.enum as string[] | undefined) ?? [];
    assert.ok(
      !workerEnum.includes("repo-summary") && !workerEnum.includes("code-search"),
      "Worker 模式下不得暴露竞争性的代码分析 Skill",
    );

    const runsRes = await fetch(`${address}/local/agent/runs?sessionId=s-sup`);
    const runsBody = (await runsRes.json()) as { items: Array<{ runId: string }> };
    const latestRunId = runsBody.items[0]?.runId;
    assert.ok(latestRunId);
    const runDetailRes = await fetch(`${address}/local/agent/runs/${latestRunId}`);
    const runDetail = (await runDetailRes.json()) as {
      events: Array<{
        kind: string;
        data?: { systemParts?: { supervisorContext?: string } };
      }>;
    };
    const ctxEv = runDetail.events.find((ev) => ev.kind === "context_assembled");
    assert.ok(
      ctxEv?.data?.systemParts?.supervisorContext?.includes("claude"),
      "X-Ray context_assembled 必须完整记录 supervisorContext",
    );
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("隔离 Skill 作为 Sub-Agent 运行时，主对话仅保留 1 条聚合 kind=sub_agent 步骤，内部工具步不刷屏主消息", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-sup-iso-2-"));
  const repoDir = path.join(home, "demo-repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "demo-repo", dependencies: { react: "^19.0.0" } }),
  );
  fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export const hello = 1;\n");

  const persistedAssistantMessages: Array<{
    content_md?: string;
    steps?: Array<{ kind: string; title: string; sub_agent?: Record<string, unknown> }>;
  }> = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-sub") {
      return json(200, { id: "s-sub", title: "Sub-Agent 隔离测试", messages: [] });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [{ id: "repo-1", alias: "demo-repo", remote_url: "https://git.test/demo.git" }],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "POST" && url === "/api/chats/s-sub/messages") {
      const parsed = JSON.parse(body) as {
        role?: string;
        content_md?: string;
        steps?: Array<{ kind: string; title: string; sub_agent?: Record<string, unknown> }>;
      };
      if (parsed.role === "assistant") persistedAssistantMessages.push(parsed);
      return json(201, { id: `m-${Date.now()}`, ...parsed });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, _body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              content: JSON.stringify({
                role: "frontend",
                techStack: ["React 19", "TypeScript"],
                summary: "前端演示仓库",
                keyEntities: [],
                matchTerms: ["demo-repo"],
              }),
            },
          },
        ],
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
      repositoryPaths: { "repo-1": repoDir },
      mounts: {},
      ai: { baseUrl: llm.origin, model: "deepseek-flash", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const res = await fetch(`${address}/local/agent/sessions/s-sub/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/repo-summary @demo-repo",
        skill: { id: "repo-summary" },
        mentions: [{ type: "repository", id: "repo-1", label: "demo-repo" }],
      }),
    });
    assert.equal(res.status, 200);
    await res.text();

    assert.equal(persistedAssistantMessages.length, 1);
    const steps = persistedAssistantMessages[0].steps ?? [];
    const subSteps = steps.filter((s) => s.kind === "sub_agent");
    const rawToolSteps = steps.filter((s) => s.kind === "tool");
    assert.equal(subSteps.length, 1, "主消息应只保留 1 条聚合的 sub_agent 步骤");
    assert.equal(rawToolSteps.length, 0, "Sub-Agent 内部工具调用不得平铺泄露到主对话 steps");
    assert.equal(subSteps[0].sub_agent?.source, "skill");
    assert.equal(subSteps[0].sub_agent?.engine, "repo-summary");
    assert.ok(typeof subSteps[0].sub_agent?.run_id === "string" && subSteps[0].sub_agent.run_id);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
