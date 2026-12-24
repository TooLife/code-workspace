import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildChatAgentSystemPromptParts, createChatAgentTools } from "../../client/agent-tools.ts";
import { buildClient } from "../../client/server.ts";
import { publicState, readState, writeState } from "../../client/state.ts";

function startMockTeamBackend() {
  const receivedHeaders: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
  let profilePatch: Record<string, unknown> | null = null;
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    receivedHeaders.push({ url, headers: req.headers });
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      if (url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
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
                aliases: ["杰森"],
                active_requirement_count: 2,
                active_workspace_count: 1,
              },
            ],
          }),
        );
        return;
      }
      if (url === "/api/members/me" && req.method === "PATCH") {
        profilePatch = JSON.parse(rawBody || "{}");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ slug: "jason", ...profilePatch }));
        return;
      }
      if (url.startsWith("/api/requirements")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            items: [
              {
                id: "req-1",
                key: "#501",
                title: "局域网共享工作台",
                owner: "jason",
                content_md: "内容",
                cancelled_at: null,
                acceptance_items: [],
              },
            ],
            total: 1,
            page: 1,
            page_size: 100,
          }),
        );
        return;
      }
      if (url.startsWith("/api/releases")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            items: [
              {
                id: "rel-1",
                name: "V1.9.30",
                release_date: "2026-12-30",
                archived_at: null,
                requirement_ids: ["req-1"],
              },
            ],
            total: 1,
            page: 1,
            page_size: 100,
          }),
        );
        return;
      }
      if (url.startsWith("/api/workspaces") || url.startsWith("/api/repositories")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: [], total: 0, page: 1, page_size: 100 }));
        return;
      }
      if (url === "/mcp" && req.method === "POST") {
        const rpc = JSON.parse(rawBody || "{}") as { id?: number; method?: string };
        if (rpc.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (rpc.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: "code-workspace-manager", version: "0.1.94" },
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "query_requirements",
                    description: "查询团队需求",
                    inputSchema: { type: "object", properties: {} },
                    annotations: { readOnlyHint: true },
                  },
                ],
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
  });

  return new Promise<{
    origin: string;
    receivedHeaders: typeof receivedHeaders;
    getProfilePatch: () => Record<string, unknown> | null;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        receivedHeaders,
        getProfilePatch: () => profilePatch,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("客户端团队设置保存、脱敏、代理注入成员/设备头及 /mcp 连通探测", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-team-client-"));
  const backend = await startMockTeamBackend();
  const app = await buildClient({
    home,
    apiOrigin: "http://127.0.0.1:1",
    updater: { disableAutoTimer: true },
  });
  try {
    const initial = await app.inject({ method: "GET", url: "/local/team" });
    assert.equal(initial.statusCode, 200);
    const initialBody = initial.json() as { deviceId: string; member: string };
    assert.ok(initialBody.deviceId.length >= 16);
    assert.equal(initialBody.member, "");

    const patch = await app.inject({
      method: "PATCH",
      url: "/local/team",
      payload: {
        apiOrigin: backend.origin,
        member: "Jason",
        displayName: "Jason Tang",
        aliases: ["杰森", "zhanglei"],
        teamToken: "lan-secret",
      },
    });
    assert.equal(patch.statusCode, 200);
    const patchBody = patch.json() as {
      member: string;
      teamTokenSet: boolean;
      profileSynced: boolean;
      mcpEndpoint: string;
    };
    assert.equal(patchBody.member, "jason");
    assert.equal(patchBody.teamTokenSet, true);
    assert.equal(patchBody.profileSynced, true);
    assert.equal(patchBody.mcpEndpoint, `${backend.origin}/mcp`);
    assert.deepEqual(backend.getProfilePatch(), {
      display_name: "Jason Tang",
      aliases: ["杰森", "zhanglei"],
    });

    // teamToken 只保留在 state.json，不经 publicState 泄露
    const stored = readState(home);
    assert.equal(stored.team?.teamToken, "lan-secret");
    const pub = publicState(stored, home);
    assert.equal(pub.team.teamTokenSet, true);
    assert.equal("teamToken" in pub.team, false);

    // 切换服务端地址未重新填写或清除口令时应被拒绝
    const unsafeSwitch = await app.inject({
      method: "PATCH",
      url: "/local/team",
      payload: { apiOrigin: "http://127.0.0.1:9999" },
    });
    assert.equal(unsafeSwitch.statusCode, 400);

    // 经 /api/* 代理转发时动态切至新后端并注入成员/设备/口令头
    const proxied = await app.inject({ method: "GET", url: "/api/members" });
    assert.equal(proxied.statusCode, 200);
    const lastReq = backend.receivedHeaders.at(-1);
    assert.equal(lastReq?.headers["x-cwm-member"], "jason");
    assert.equal(lastReq?.headers["x-cwm-device-id"], initialBody.deviceId);
    assert.equal(lastReq?.headers.authorization, "Bearer lan-secret");

    // 探测接口能同时校验 /health、/api/members 和 /mcp Streamable HTTP
    const testRes = await app.inject({ method: "POST", url: "/local/team/test", payload: {} });
    assert.equal(testRes.statusCode, 200);
    const testBody = testRes.json() as {
      ok: boolean;
      api: { ok: boolean; memberCount: number };
      mcp: { ok: boolean; toolCount: number };
    };
    assert.equal(testBody.ok, true);
    assert.equal(testBody.api.memberCount, 1);
    assert.equal(testBody.mcp.ok, true);
    assert.equal(testBody.mcp.toolCount, 1);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("内置 Agent 工具支持 list_team_members 与按 owner 过滤需求/版本", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-team-tools-"));
  const backend = await startMockTeamBackend();
  try {
    writeState(
      {
        root: home,
        git: "git",
        tools: {},
        repositoryPaths: {},
        mounts: {},
        team: { member: "alice" },
      },
      home,
    );
    const tools = createChatAgentTools(backend.origin, () => readState(home), { home });
    const membersTool = tools.find((item) => item.name === "list_team_members");
    const searchTool = tools.find((item) => item.name === "search_requirements");
    const releasesTool = tools.find((item) => item.name === "list_releases");
    assert.ok(membersTool && searchTool && releasesTool);

    const membersRes = await membersTool.execute({});
    assert.equal((membersRes.data as { total: number }).total, 1);

    const reqRes = await searchTool.execute({ owner: "杰森" });
    const reqUrl = backend.receivedHeaders.find((item) =>
      item.url.startsWith("/api/requirements"),
    )?.url;
    assert.ok(reqUrl?.includes("owner=%E6%9D%B0%E6%A3%AE"));
    const reqItems = (reqRes.data as { items: Array<{ owner?: string }> }).items;
    assert.equal(reqItems[0]?.owner, "jason");

    const relRes = await releasesTool.execute({ owner: "杰森" });
    const relItems = (
      relRes.data as { items: Array<{ requirements: Array<{ key: string; owner?: string }> }> }
    ).items;
    assert.equal(relItems[0]?.requirements[0]?.key, "#501");
    assert.equal(relItems[0]?.requirements[0]?.owner, "jason");
  } finally {
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function startRichMultiAgentBackend() {
  const cardPatches: Array<{
    cardId: string;
    memberHeader: string | undefined;
    body: Record<string, unknown>;
  }> = [];
  let claimCalls = 0;
  let storedCard: Record<string, unknown> = {
    id: "card-cfg-1",
    session_id: "sess-team-1",
    message_id: "msg-assist-1",
    intent: "configure_user",
    title: "配置本机成员与团队共享",
    status: "pending",
    payload: {
      api_origin: "",
      member: "jason",
      display_name: "Jason",
      aliases: ["杰森"],
      claim_unowned: false,
      clear_team_token: false,
    },
    preview: { is_onboarding: false },
    result: {},
    error_message: "",
  };

  const server = http.createServer((req, res) => {
    const url = req.url || "";
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url === "/health") return json(200, { status: "ok" });
      if (url === "/api/members" && req.method === "GET") {
        return json(200, {
          items: [
            {
              slug: "jason",
              display_name: "Jason",
              aliases: ["杰森"],
              active_requirement_count: 2,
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
      if (url === "/api/members/me" && req.method === "PATCH") {
        const parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
        return json(200, { slug: req.headers["x-cwm-member"] || "bob", ...parsed });
      }
      if (url === "/api/members/claim-unowned" && req.method === "POST") {
        claimCalls += 1;
        return json(200, {
          member: String(req.headers["x-cwm-member"] || "bob"),
          requirements: 1,
          workspaces: 0,
          chat_sessions: 2,
          chat_attachments: 0,
        });
      }
      if (url.startsWith("/api/requirements")) {
        return json(200, {
          items: [
            {
              id: "req-1",
              key: "#1001",
              title: "订单批量导出优化",
              owner: "jason",
              cancelled_at: null,
            },
            {
              id: "req-2",
              key: "#1002",
              title: "订单退款看板",
              owner: "alice",
              cancelled_at: null,
            },
            {
              id: "req-3",
              key: "D-001",
              title: "历史无主需求",
              owner: "",
              cancelled_at: null,
            },
          ],
          total: 3,
          page: 1,
          page_size: 100,
        });
      }
      if (url.startsWith("/api/workspaces")) {
        return json(200, {
          items: [
            {
              id: "ws-1",
              slug: "ws-jason-order",
              owner: "jason",
              description: "订单导出",
              kind: "virtual",
              requirement_id: "req-1",
              archived_at: null,
              repositories: [
                { repository_id: "repo-order", branch: "feat/export", mode: "worktree" },
              ],
            },
            {
              id: "ws-2",
              slug: "ws-alice-refund",
              owner: "alice",
              description: "退款看板",
              kind: "virtual",
              requirement_id: "req-2",
              archived_at: null,
              repositories: [
                { repository_id: "repo-order", branch: "feat/refund", mode: "worktree" },
              ],
            },
          ],
          total: 2,
          page: 1,
          page_size: 100,
        });
      }
      if (url.startsWith("/api/repositories")) {
        return json(200, {
          items: [
            {
              id: "repo-order",
              alias: "order-service",
              remote_url: "https://example.test/order-service.git",
              commit_compare_branch: "main",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (url.startsWith("/api/releases")) {
        return json(200, {
          items: [
            {
              id: "rel-1",
              name: "V1.9.13",
              release_date: "2026-12-30",
              archived_at: null,
              requirement_ids: ["req-1", "req-2"],
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (url === "/api/chats/sess-team-1" && req.method === "GET") {
        return json(200, { id: "sess-team-1", title: "团队协同", messages: [] });
      }
      if (url === "/api/chats/sess-team-1/messages" && req.method === "POST") {
        const parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
        return json(201, {
          id: `msg-${Date.now()}`,
          session_id: "sess-team-1",
          seq: 1,
          role: parsed.role || "assistant",
          content_md: parsed.content_md || "",
          mentions: parsed.mentions || [],
          steps: parsed.steps || [],
          status: parsed.status || "completed",
          error_message: "",
          action_cards: Array.isArray(parsed.action_cards)
            ? parsed.action_cards.map((card, i) => ({
                id: `card-${i}`,
                session_id: "sess-team-1",
                message_id: "msg-1",
                status: "pending",
                result: {},
                error_message: "",
                ...(card as Record<string, unknown>),
              }))
            : [],
          attachments: [],
        });
      }
      if (url === "/api/chats/actions/card-cfg-1" && req.method === "GET") {
        return json(200, storedCard);
      }
      if (url === "/api/chats/actions/card-cfg-1" && req.method === "PATCH") {
        const parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
        cardPatches.push({
          cardId: "card-cfg-1",
          memberHeader:
            typeof req.headers["x-cwm-member"] === "string"
              ? req.headers["x-cwm-member"]
              : undefined,
          body: parsed,
        });
        storedCard = { ...storedCard, ...parsed };
        return json(200, storedCard);
      }
      if (url === "/mcp" && req.method === "POST") {
        const rpc = JSON.parse(rawBody || "{}") as { id?: number; method?: string };
        if (rpc.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (rpc.method === "initialize") {
          return json(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "code-workspace-manager", version: "0.1.95" },
            },
          });
        }
        if (rpc.method === "tools/list") {
          return json(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "query_requirements",
                  description: "查询团队需求",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          });
        }
      }
      return json(404, { message: `not found: ${url}` });
    });
  });

  return new Promise<{
    origin: string;
    cardPatches: typeof cardPatches;
    getClaimCalls: () => number;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        cardPatches,
        getClaimCalls: () => claimCalls,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("首次接入本地引导端点支持探测、保持单机模式、保存认领且绝不泄露 teamToken", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-onboarding-"));
  const backend = await startRichMultiAgentBackend();
  const app = await buildClient({
    home,
    apiOrigin: backend.origin,
    updater: { disableAutoTimer: true },
  });
  try {
    const teamBefore = (await app.inject({ method: "GET", url: "/local/team" })).json() as {
      enabled: boolean;
      needsOnboarding: boolean;
      onboardingDismissed: boolean;
    };
    assert.equal(teamBefore.enabled, false);
    assert.equal(teamBefore.needsOnboarding, false);
    assert.equal(teamBefore.onboardingDismissed, false);

    const boot = await app.inject({
      method: "POST",
      url: "/local/team/onboarding-bootstrap",
      payload: { userMessage: "/config-user" },
    });
    assert.equal(boot.statusCode, 200);
    const bootBody = boot.json() as {
      steps: Array<{ tool_name?: string }>;
      markdown: string;
      proposal: {
        intent: string;
        payload: Record<string, unknown>;
        preview: { existing_members: unknown[]; unowned_counts: { requirements: number } };
      };
    };
    assert.equal(bootBody.steps.length, 2);
    assert.equal(bootBody.proposal.intent, "configure_user");
    assert.equal("team_token" in bootBody.proposal.payload, false);
    assert.equal(bootBody.proposal.preview.existing_members.length, 2);
    assert.equal(bootBody.proposal.preview.unowned_counts.requirements, 1);

    // 保持单机模式后不再自动引导
    const dismissRes = await app.inject({
      method: "POST",
      url: "/local/team/onboarding-apply",
      payload: { onboarding_dismissed: true },
    });
    assert.equal(dismissRes.statusCode, 200);
    const afterDismiss = (await app.inject({ method: "GET", url: "/local/team" })).json() as {
      needsOnboarding: boolean;
      onboardingDismissed: boolean;
    };
    assert.equal(afterDismiss.onboardingDismissed, true);
    assert.equal(afterDismiss.needsOnboarding, false);

    // 后续重新保存成员后自动清除 onboardingDismissed、保存口令并认领无主数据
    const applyRes = await app.inject({
      method: "POST",
      url: "/local/team/onboarding-apply",
      payload: {
        api_origin: backend.origin,
        member: "Bob",
        display_name: "Bob Chen",
        aliases: ["鲍勃"],
        team_token: "secret-bob-token",
        claim_unowned: true,
      },
    });
    assert.equal(applyRes.statusCode, 200);
    const applyText = applyRes.body;
    assert.equal(applyText.includes("secret-bob-token"), false);
    const applyBody = applyRes.json() as {
      status: string;
      team: {
        enabled: boolean;
        member: string;
        onboardingDismissed: boolean;
        needsOnboarding: boolean;
      };
      result: { claimed?: { requirements: number } };
    };
    assert.equal(applyBody.status, "succeeded");
    assert.equal(applyBody.team.enabled, true);
    assert.equal(applyBody.team.member, "bob");
    assert.equal(applyBody.team.onboardingDismissed, false);
    assert.equal(applyBody.team.needsOnboarding, false);
    assert.equal(applyBody.result.claimed?.requirements, 1);
    assert.equal(backend.getClaimCalls(), 1);
    assert.equal(readState(home).team?.teamToken, "secret-bob-token");
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("确定性本地 Skill /config-user 与 /team-sync 无需 AI 密钥即可直调，且 configure_user 写回脱敏并保持原会话属主", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-multi-agent-skills-"));
  const backend = await startRichMultiAgentBackend();
  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      team: { member: "jason", displayName: "Jason", aliases: ["杰森"] },
    },
    home,
  );
  const app = await buildClient({
    home,
    apiOrigin: backend.origin,
    updater: { disableAutoTimer: true },
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    // 1. 无 AI 密钥直调 /team-sync，识别跨人同仓碰撞 order-service
    const syncRes = await fetch(`${address}/local/agent/sessions/sess-team-1/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "/team-sync", skill: { id: "team-sync" } }),
    });
    assert.equal(syncRes.status, 200);
    const syncSse = await syncRes.text();
    assert.match(syncSse, /order-service/);
    assert.match(syncSse, /Jason/);
    assert.match(syncSse, /Alice/);
    assert.match(syncSse, /跨人同仓碰撞雷达/);

    // 2. 无 AI 密钥直调 /config-user，产出 configure_user 卡片
    const cfgRes = await fetch(`${address}/local/agent/sessions/sess-team-1/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "/config-user", skill: { id: "config-user" } }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgSse = await cfgRes.text();
    assert.match(cfgSse, /configure_user/);

    // 3. 已绑定成员 ID jason 时，未经显式 allow_member_switch 授权不得修改成员 ID
    const blockedMut = await app.inject({
      method: "PATCH",
      url: "/local/team",
      payload: { member: "jason666" },
    });
    assert.equal(blockedMut.statusCode, 400);
    assert.match(blockedMut.body, /绑定后不可修改/);
    assert.equal(readState(home).team?.member, "jason");

    // 4. 执行持久化 configure_user 卡片显式切换成员 jason -> bob 并携带 team_token：
    //    PATCH /api/chats/actions/card-cfg-1 必须仍携带原属主 jason 且绝不含 team_token
    const execRes = await fetch(`${address}/local/agent/actions/card-cfg-1/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        payload: {
          api_origin: backend.origin,
          member: "bob",
          display_name: "Bob",
          aliases: ["鲍勃"],
          team_token: "ultra-secret-token",
          allow_member_switch: true,
        },
      }),
    });
    assert.equal(execRes.status, 200);
    const execText = await execRes.text();
    assert.equal(execText.includes("ultra-secret-token"), false);
    assert.equal(readState(home).team?.member, "bob");
    assert.equal(readState(home).team?.teamToken, "ultra-secret-token");
    assert.ok(backend.cardPatches.length >= 2);
    for (const patch of backend.cardPatches) {
      assert.equal(patch.memberHeader, "jason");
      assert.equal(JSON.stringify(patch.body).includes("ultra-secret-token"), false);
    }

    // 4. 主 Agent System Prompt 自动注入当前成员身份与多成员协同准则
    const promptParts = buildChatAgentSystemPromptParts({
      today: "2026-12-23",
      localRoot: home,
      mentionsContext: "- [member] Alice (owner_slug: alice)",
      enabledSkillIds: ["config-user", "team-sync"],
      teamIdentity: {
        member: "jason",
        displayName: "Jason",
        aliases: ["杰森"],
        effectiveApiOrigin: backend.origin,
      },
    });
    assert.match(promptParts.systemBase, /当前本机成员：Jason（slug: jason，别名：杰森）/);
    assert.match(promptParts.rules, /owner="jason"/);
    assert.match(promptParts.rules, /team-sync/);
    assert.match(promptParts.rules, /config-user/);
  } finally {
    await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("团队协作模式开关支持单进程热切换：关闭时回退本机后端、停用成员/口令头并保留已填配置，重开即恢复", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-team-toggle-"));
  const fallbackBackend = await startMockTeamBackend();
  const teamBackend = await startMockTeamBackend();
  const app = await buildClient({
    home,
    apiOrigin: fallbackBackend.origin,
    updater: { disableAutoTimer: true },
  });
  try {
    // 1. 初始关闭态：回落默认本机后端，不发送成员头/口令头，仅暴露 4 个单机 Skill 与 29 个对话工具
    const initialTeam = (await app.inject({ method: "GET", url: "/local/team" })).json() as {
      enabled: boolean;
      effectiveApiOrigin: string;
      defaultApiOrigin: string;
    };
    assert.equal(initialTeam.enabled, false);
    assert.equal(initialTeam.effectiveApiOrigin, fallbackBackend.origin);
    assert.equal(initialTeam.defaultApiOrigin, fallbackBackend.origin);

    const standaloneProxy = await app.inject({ method: "GET", url: "/api/requirements" });
    assert.equal(standaloneProxy.statusCode, 200);
    assert.equal(teamBackend.receivedHeaders.length, 0);
    const fbReq1 = fallbackBackend.receivedHeaders.at(-1);
    assert.equal(fbReq1?.headers["x-cwm-member"], undefined);
    assert.equal(fbReq1?.headers.authorization, undefined);
    assert.ok(typeof fbReq1?.headers["x-cwm-device-id"] === "string");

    // 2. 保存团队配置自动启用团队协作，流量切到 teamBackend 并附带成员头与口令
    const enablePatch = await app.inject({
      method: "PATCH",
      url: "/local/team",
      payload: {
        enabled: true,
        apiOrigin: teamBackend.origin,
        member: "jason",
        displayName: "Jason",
        teamToken: "lan-secret-2",
      },
    });
    assert.equal(enablePatch.statusCode, 200);
    assert.equal((enablePatch.json() as { enabled: boolean }).enabled, true);

    const teamProxy = await app.inject({ method: "GET", url: "/api/requirements" });
    assert.equal(teamProxy.statusCode, 200);
    const tbReq = teamBackend.receivedHeaders.at(-1);
    assert.equal(tbReq?.headers["x-cwm-member"], "jason");
    assert.equal(tbReq?.headers.authorization, "Bearer lan-secret-2");

    // 3. 热关闭团队协作：保留已填字段，但流量立即切回 fallbackBackend 且不再发送成员/口令头
    const disablePatch = await app.inject({
      method: "PATCH",
      url: "/local/team",
      payload: { enabled: false },
    });
    assert.equal(disablePatch.statusCode, 200);
    const disabledBody = disablePatch.json() as {
      enabled: boolean;
      apiOrigin: string;
      effectiveApiOrigin: string;
      member: string;
      teamTokenSet: boolean;
      enabledChanged: boolean;
    };
    assert.equal(disabledBody.enabled, false);
    assert.equal(disabledBody.enabledChanged, true);
    assert.equal(disabledBody.apiOrigin, teamBackend.origin);
    assert.equal(disabledBody.effectiveApiOrigin, fallbackBackend.origin);
    assert.equal(disabledBody.member, "jason");
    assert.equal(disabledBody.teamTokenSet, true);

    const teamCountBefore = teamBackend.receivedHeaders.length;
    const afterDisableProxy = await app.inject({ method: "GET", url: "/api/requirements" });
    assert.equal(afterDisableProxy.statusCode, 200);
    assert.equal(teamBackend.receivedHeaders.length, teamCountBefore);
    const fbReq2 = fallbackBackend.receivedHeaders.at(-1);
    assert.equal(fbReq2?.headers["x-cwm-member"], undefined);
    assert.equal(fbReq2?.headers.authorization, undefined);

    const skillsAfterDisable = (
      await app.inject({ method: "GET", url: "/local/skills" })
    ).json() as { items: Array<{ id: string }> };
    assert.equal(skillsAfterDisable.items.length, 4);

    // 4. 再次热开启（不重复填写任何字段）：立即恢复团队后端与 8 个 Skill
    const reEnablePatch = await app.inject({
      method: "PATCH",
      url: "/local/team",
      payload: { enabled: true },
    });
    assert.equal(reEnablePatch.statusCode, 200);
    const reEnabledBody = reEnablePatch.json() as {
      enabled: boolean;
      effectiveApiOrigin: string;
      member: string;
    };
    assert.equal(reEnabledBody.enabled, true);
    assert.equal(reEnabledBody.effectiveApiOrigin, teamBackend.origin);
    assert.equal(reEnabledBody.member, "jason");
    assert.equal(teamBackend.receivedHeaders.at(-1)?.url, "/api/members/me");

    const teamCountAfterReEnable = teamBackend.receivedHeaders.length;
    const reEnabledProxy = await app.inject({ method: "GET", url: "/api/requirements" });
    assert.equal(reEnabledProxy.statusCode, 200);
    assert.equal(teamBackend.receivedHeaders.length, teamCountAfterReEnable + 1);
    assert.equal(teamBackend.receivedHeaders.at(-1)?.url, "/api/requirements");
    assert.equal(teamBackend.receivedHeaders.at(-1)?.headers["x-cwm-member"], "jason");

    const skillsAfterReEnable = (
      await app.inject({ method: "GET", url: "/local/skills" })
    ).json() as { items: Array<{ id: string }> };
    assert.equal(skillsAfterReEnable.items.length, 8);
  } finally {
    await app.close();
    await fallbackBackend.close();
    await teamBackend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
