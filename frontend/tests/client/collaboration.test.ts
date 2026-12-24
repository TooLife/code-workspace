import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { writeState } from "../../client/state.ts";

async function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server failed");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("Pipeline MCP Watcher 可通过本机 HTTP MCP 探测 CI 与 ArgoCD 状态并回写后端", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-pipeline-watch-"));
  const recordedEvents: Array<Record<string, unknown>> = [];
  const mcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const watchState: Record<string, unknown> = {
    id: "watch-1",
    owner: "jason",
    owner_display_name: "Jason",
    repository_id: "repo-1",
    repo_alias: "order-service",
    target_branch: "test",
    environment: "test",
    commit_sha: "a1b2c3d4",
    watch_mode: "hybrid",
    ci_status: "pending",
    deploy_status: "pending",
    overall_status: "watching",
    notify_members: ["jason"],
    events: [],
  };

  // Mock Streamable HTTP MCP server providing both CI and ArgoCD tools
  const mockMcp = await startHttpServer((_req, rawBody, res) => {
    const rpc = JSON.parse(rawBody || "{}") as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    if (rpc.method === "initialize") {
      return res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-devops-mcp", version: "1.0.0" },
          },
        }),
      );
    }
    if (rpc.method === "tools/list") {
      return res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              {
                name: "get_ci_pipeline",
                description: "Query CI build",
                inputSchema: { type: "object" },
              },
              {
                name: "get_argo_app",
                description: "Query ArgoCD app",
                inputSchema: { type: "object" },
              },
            ],
          },
        }),
      );
    }
    if (rpc.method === "tools/call") {
      const toolName = rpc.params?.name || "";
      const args = rpc.params?.arguments || {};
      mcpCalls.push({ name: toolName, arguments: args });
      if (toolName === "get_ci_pipeline") {
        return res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              structuredContent: {
                status: "success",
                web_url: "https://ci.internal/pipelines/88",
                summary: "build & tests passed",
              },
              content: [{ type: "text", text: "CI build succeeded" }],
            },
          }),
        );
      }
      if (toolName === "get_argo_app") {
        return res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              structuredContent: {
                sync: { status: "Synced" },
                health: { status: "Healthy" },
                url: "https://argocd.internal/apps/order-service-test",
              },
              content: [{ type: "text", text: "ArgoCD Synced & Healthy" }],
            },
          }),
        );
      }
    }
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
  });

  const mockBackend = await startHttpServer((req, rawBody, res) => {
    const url = req.url || "";
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/repositories/repo-1") {
      return json(200, {
        id: "repo-1",
        alias: "order-service",
        pipeline_config: {
          ci_project_key: "erp/order-service",
          argocd_app_test: "order-service-test",
        },
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-1",
            alias: "order-service",
            pipeline_config: {
              ci_project_key: "erp/order-service",
              argocd_app_test: "order-service-test",
            },
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "POST" && url === "/api/pipelines/watches") {
      return json(201, watchState);
    }
    if (req.method === "GET" && url === "/api/pipelines/watches/watch-1") {
      return json(200, watchState);
    }
    if (req.method === "POST" && url === "/api/pipelines/watches/watch-1/events") {
      const ev = JSON.parse(rawBody || "{}") as Record<string, unknown>;
      recordedEvents.push(ev);
      if (ev.stage === "ci") watchState.ci_status = ev.status;
      if (ev.stage === "deploy") watchState.deploy_status = ev.status;
      if (watchState.ci_status === "succeeded" && watchState.deploy_status === "synced") {
        watchState.overall_status = "succeeded";
      }
      return json(200, watchState);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      team: { member: "jason", displayName: "Jason", aliases: [] },
      mcpServers: [
        {
          id: "devops",
          name: "Company DevOps MCP",
          enabled: true,
          transport: "http",
          url: mockMcp.origin,
          approvalPolicy: "auto_readonly",
        },
      ],
    },
    home,
  );

  const app = await buildClient({ apiOrigin: mockBackend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const patchCfg = await fetch(`${address}/local/pipeline-watch/config`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ciMcpServerId: "devops",
        ciToolName: "get_ci_pipeline",
        ciArgsTemplate: { project: "{{ci_project}}", branch: "{{branch}}", sha: "{{commit_sha}}" },
        argoMcpServerId: "devops",
        argoToolName: "get_argo_app",
        argoArgsTemplate: { app: "{{argocd_app}}" },
        pollIntervalSec: 60,
      }),
    });
    assert.equal(patchCfg.status, 200);

    const startRes = await fetch(`${address}/local/pipeline-watch/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repository_id: "repo-1",
        repo_alias: "order-service",
        environment: "test",
        target_branch: "test",
        commit_sha: "a1b2c3d4",
      }),
    });
    assert.equal(startRes.status, 200);

    const probeRes = await fetch(`${address}/local/pipeline-watch/watch-1/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(probeRes.status, 200);
    const probed = (await probeRes.json()) as {
      overall_status?: string;
      ci_status?: string;
      deploy_status?: string;
    };
    assert.equal(probed.overall_status, "succeeded");
    assert.equal(probed.ci_status, "succeeded");
    assert.equal(probed.deploy_status, "synced");
    assert.deepEqual(
      mcpCalls.map((c) => c.name),
      ["get_ci_pipeline", "get_argo_app"],
    );
    assert.equal(mcpCalls[0]?.arguments.project, "erp/order-service");
    assert.equal(mcpCalls[1]?.arguments.app, "order-service-test");
    assert.equal(recordedEvents.length, 2);
  } finally {
    await app.close();
    await mockMcp.close();
    await mockBackend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("确定性本地 Skill /handoff 与 /watch-deploy 零 AI 密钥直出确认卡片，且签收接力自动注入 .cwm-handoff.md", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-handoff-skill-"));
  const wsDir = path.join(home, "cw-alice-ws");
  fs.mkdirSync(wsDir, { recursive: true });

  let persistedCards: Array<{
    intent?: string;
    title?: string;
    payload?: Record<string, unknown>;
  }> = [];
  const mockBackend = await startHttpServer((req, rawBody, res) => {
    const url = req.url || "";
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/members") {
      return json(200, {
        items: [
          {
            slug: "jason",
            display_name: "Jason",
            aliases: ["杰森"],
            active_requirement_count: 1,
            active_workspace_count: 1,
          },
          {
            slug: "alice",
            display_name: "Alice",
            aliases: ["爱丽丝"],
            active_requirement_count: 1,
            active_workspace_count: 1,
          },
        ],
      });
    }
    if (req.method === "GET" && url === "/api/repositories/repo-1") {
      return json(200, {
        id: "repo-1",
        alias: "order-service",
        pipeline_config: {
          ci_project_key: "erp/order-service",
          argocd_app_test: "order-service-test",
        },
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [{ id: "repo-1", alias: "order-service", commit_compare_branch: "production" }],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          {
            id: "req-1",
            key: "#1001",
            title: "订单导出优化",
            owner: "jason",
            content_md: "导出详情",
            acceptance_items: [],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-alice",
            slug: "alice-ws",
            owner: "alice",
            description: "Alice 联调工作台",
            kind: "local",
            requirement_id: "req-1",
            repositories: [{ repository_id: "repo-1", branch: "feat/alice-ui", mode: "worktree" }],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/pipelines/watches")) {
      return json(200, { items: [], total: 0, page: 1, page_size: 20 });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/s-1")) {
      return json(200, { id: "s-1", title: "协作测试", messages: [] });
    }
    if (req.method === "POST" && url === "/api/chats/s-1/messages") {
      const body = JSON.parse(rawBody || "{}") as {
        role?: string;
        action_cards?: Array<{
          intent?: string;
          title?: string;
          payload?: Record<string, unknown>;
        }>;
      };
      if (body.role === "assistant" && Array.isArray(body.action_cards)) {
        persistedCards = body.action_cards;
      }
      return json(201, {
        id: "msg-1",
        session_id: "s-1",
        seq: 1,
        role: body.role || "assistant",
        content_md: "",
        steps: [],
        action_cards: body.action_cards || [],
      });
    }
    if (req.method === "PATCH" && url === "/api/handoffs/h-1/action") {
      return json(200, {
        id: "h-1",
        from_member: "jason",
        from_display_name: "Jason",
        to_member: "alice",
        to_display_name: "Alice",
        title: "订单导出接口已就绪",
        summary_md: "新增 `POST /api/v2/export`，已部署至 test 环境。",
        status: "accepted",
        target_workspace_id: "ws-alice",
        payload: {
          repositories: [
            {
              alias: "order-service",
              branch: "feat/export",
              target_branch: "test",
              commit_sha: "abc1234",
              api_contracts: ["POST /api/v2/export"],
              changed_files: ["src/export.py"],
            },
          ],
          wiki_links: [{ title: "接口 Wiki", url: "https://wiki.internal/export" }],
          checklist: [{ text: "联调导出按钮", done: false }],
          downstream_prompt: "请基于最新 v2 接口完成前端对接。",
        },
        deploy_watch: {
          repo_alias: "order-service",
          environment: "test",
          overall_status: "succeeded",
          ci_status: "succeeded",
          deploy_status: "synced",
        },
      });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  // Deliberately configure NO AI key to prove deterministic skills work offline without LLM
  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {
        "ws-alice": {
          directory: wsDir,
          workspaceFile: path.join(wsDir, "alice-ws.code-workspace"),
          repositoryFolders: {},
        },
      },
      team: { member: "alice", displayName: "Alice", aliases: ["爱丽丝"] },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: mockBackend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    // 1. /handoff deterministic skill
    const handoffTurn = await fetch(`${address}/local/agent/sessions/s-1/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/handoff 给 @Jason 交付前端联调结果",
        mentions: [{ type: "member", id: "jason", label: "Jason" }],
        skill: { id: "handoff" },
      }),
    });
    assert.equal(handoffTurn.status, 200);
    const handoffSse = await handoffTurn.text();
    assert.match(handoffSse, /create_handoff/);
    assert.equal(persistedCards[0]?.intent, "create_handoff");
    assert.equal(persistedCards[0]?.payload?.to_member, "jason");

    // 2. /watch-deploy deterministic skill
    const watchTurn = await fetch(`${address}/local/agent/sessions/s-1/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/watch-deploy order-service test",
        mentions: [],
        skill: { id: "watch-deploy" },
      }),
    });
    assert.equal(watchTurn.status, 200);
    const watchSse = await watchTurn.text();
    assert.match(watchSse, /start_deploy_watch/);
    assert.equal(persistedCards[0]?.intent, "start_deploy_watch");
    assert.equal(persistedCards[0]?.payload?.repo_alias, "order-service");

    // 3. Accept & prepare writes upstream handoff section into .cwm-handoff.md
    const prepRes = await fetch(`${address}/local/handoffs/h-1/accept-and-prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetWorkspaceId: "ws-alice" }),
    });
    assert.equal(prepRes.status, 200);
    const prep = (await prepRes.json()) as {
      mountedHere: boolean;
      brief: { path: string; markdown: string } | null;
      chatPrefillPrompt: string;
    };
    assert.equal(prep.mountedHere, true);
    assert.ok(prep.brief?.path && fs.existsSync(prep.brief.path));
    const diskMd = fs.readFileSync(prep.brief.path, "utf8");
    assert.match(diskMd, /上游队友 Agent 交付上下文/);
    assert.match(diskMd, /POST \/api\/v2\/export/);
    assert.match(diskMd, /https:\/\/wiki\.internal\/export/);
    assert.match(prep.chatPrefillPrompt, /v2 接口/);
  } finally {
    await app.close();
    await mockBackend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
