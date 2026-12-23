import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createUpdateManager, type ClientRestartRequest } from "../../client/runtime/index.ts";
import { buildClient } from "../../client/server.ts";

function git(cwd: string, args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempReleaseRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-upd-"));
  const bare = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  git(bare, ["init", "--bare", "-b", "main"]);
  git(work, ["init", "-b", "main"]);
  git(work, ["config", "user.name", "Tester"]);
  git(work, ["config", "user.email", "tester@example.com"]);
  git(work, ["remote", "add", "origin", bare]);
  fs.writeFileSync(
    path.join(work, "package.json"),
    JSON.stringify({ name: "cwm", version: "0.1.0" }),
  );
  fs.mkdirSync(path.join(work, "backend", "alembic", "versions"), { recursive: true });
  fs.writeFileSync(
    path.join(work, "backend", "alembic", "versions", "0001_init.py"),
    'revision = "0001"\n',
  );
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "init"]);
  git(work, ["tag", "v0.1.0"]);
  git(work, ["push", "-u", "origin", "main", "--tags"]);

  const author = path.join(root, "author");
  execFileSync("git", ["clone", bare, author], { stdio: "ignore" });
  git(author, ["config", "user.name", "Release"]);
  git(author, ["config", "user.email", "release@example.com"]);
  fs.writeFileSync(
    path.join(author, "package.json"),
    JSON.stringify({ name: "cwm", version: "0.2.0" }),
  );
  fs.writeFileSync(
    path.join(author, "backend", "alembic", "versions", "0016_new_feature.py"),
    '"""Add feature table."""\nrevision = "0016"\ndef upgrade():\n    op.create_table("x")\n',
  );
  git(author, ["add", "."]);
  git(author, ["commit", "-m", "release v0.2.0"]);
  git(author, ["tag", "v0.2.0"]);
  git(author, ["push", "origin", "main", "--tags"]);

  return { root, bare, work, home };
}

function startMockBackend(repoRoot: string) {
  const cards = new Map<string, Record<string, unknown>>();
  const messages: Array<Record<string, unknown>> = [];
  let cardSeq = 0;

  const server = http.createServer(async (req, res) => {
    const url = req.url || "/";
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};

    res.setHeader("Content-Type", "application/json");
    if (url === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (url === "/api/system/version") {
      res.end(
        JSON.stringify({
          version: "0.1.0",
          commit: "1111111",
          runtime_mode: "source",
          repo_root: repoRoot,
          pid: process.pid,
          started_at: "2026-12-23T00:00:00Z",
          alembic_current: "0001",
          alembic_head: "0001",
          schema_status: "up_to_date",
        }),
      );
      return;
    }
    if (url === "/api/chats/s1" && req.method === "GET") {
      res.end(JSON.stringify({ id: "s1", title: "升级测试", messages }));
      return;
    }
    if (url === "/api/chats/s1/messages" && req.method === "POST") {
      const createdCards = (Array.isArray(body.action_cards) ? body.action_cards : []).map(
        (card: Record<string, unknown>) => {
          const id = `card-${++cardSeq}`;
          const saved = {
            id,
            session_id: "s1",
            message_id: `msg-${messages.length + 1}`,
            intent: card.intent,
            title: card.title,
            status: "pending",
            payload: card.payload || {},
            preview: card.preview || {},
            result: {},
            error_message: "",
          };
          cards.set(id, saved);
          return saved;
        },
      );
      const savedMsg = {
        id: `msg-${messages.length + 1}`,
        session_id: "s1",
        seq: messages.length + 1,
        role: body.role,
        content_md: body.content_md || "",
        steps: body.steps || [],
        status: body.status || "completed",
        action_cards: createdCards,
      };
      messages.push(savedMsg);
      res.statusCode = 201;
      res.end(JSON.stringify(savedMsg));
      return;
    }
    const cardMatch = /^\/api\/chats\/actions\/([^/]+)$/.exec(url);
    if (cardMatch) {
      const card = cards.get(cardMatch[1]);
      if (!card) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "not found" }));
        return;
      }
      if (req.method === "PATCH") {
        Object.assign(card, body);
      }
      res.end(JSON.stringify(card));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: `unhandled ${req.method} ${url}` }));
  });

  return {
    cards,
    messages,
    start: () =>
      new Promise<string>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          resolve(`http://127.0.0.1:${port}`);
        });
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("/local/update/* 路由、忽略版本、/upgrade 零密钥直调与跨重启回写对话卡片全链路", async () => {
  const fixture = createTempReleaseRepo();
  const mockApi = startMockBackend(fixture.work);
  const apiOrigin = await mockApi.start();
  const restartCalls: ClientRestartRequest[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(
        JSON.stringify({
          tag_name: "v0.2.0",
          name: "v0.2.0",
          body: "### 新特性\n- 支持系统自更新与 /upgrade",
          html_url: "https://github.com/TooLife/code-workspace/releases/tag/v0.2.0",
          published_at: "2026-12-23T04:00:00Z",
          target_commitish: "main",
          draft: false,
          prerelease: false,
        }),
        { status: 200, headers: { etag: 'W/"rel-2"' } },
      );
    }
    return fetch(input, init);
  };

  const app = await buildClient({
    apiOrigin,
    home: fixture.home,
    onRequestRestart: (req) => {
      restartCalls.push(req);
    },
    updater: {
      repoRoot: fixture.work,
      gitFetchTargetOverride: fixture.bare,
      fetchImpl: mockFetch,
      disableAutoTimer: true,
      env: { ...process.env, CWM_SUPERVISED: "1" },
      runCommandOverride: async () => "ok",
      backendSyncOverride: async () => ({ appliedMigrations: ["0016"] }),
    },
  });

  try {
    // 1. 检查更新并验证忽略版本开关
    const checkRes = await app.inject({ method: "POST", url: "/local/update/check" });
    assert.equal(checkRes.statusCode, 200);
    const checked = checkRes.json();
    assert.equal(checked.hasUpdate, true);
    assert.equal(checked.latestRelease.tagName, "v0.2.0");
    assert.equal(checked.backend.mode, "local_source");

    const ignoreRes = await app.inject({
      method: "PATCH",
      url: "/local/update/settings",
      payload: { ignoredVersion: "0.2.0" },
    });
    assert.equal(ignoreRes.statusCode, 200);
    assert.equal(ignoreRes.json().hasUpdate, false);

    const unignoreRes = await app.inject({
      method: "PATCH",
      url: "/local/update/settings",
      payload: { ignoredVersion: "" },
    });
    assert.equal(unignoreRes.json().hasUpdate, true);

    // 2. 在未配置任何 AI 密钥的情况下，通过 Chat /upgrade 直调完成诊断并生成 system_upgrade 卡片
    const turnRes = await app.inject({
      method: "POST",
      url: "/local/agent/sessions/s1/turns",
      payload: { content: "/upgrade" },
    });
    assert.equal(turnRes.statusCode, 200);
    assert.match(turnRes.body, /system_upgrade/);
    assert.match(turnRes.body, /0016/);

    const upgradeCard = [...mockApi.cards.values()].find((c) => c.intent === "system_upgrade");
    assert.ok(upgradeCard, "应生成 system_upgrade 确认卡片");
    const cardId = String(upgradeCard.id);

    // 3. 点击确认卡片执行升级 → 持久化 executing → 触发更新并回调重启
    const execRes = await app.inject({
      method: "POST",
      url: `/local/agent/actions/${cardId}/execute`,
      payload: { payload: { target_tag: "v0.2.0", sync_backend: true } },
    });
    assert.equal(execRes.statusCode, 200);
    assert.equal(execRes.json().status, "executing");

    // 等待异步更新流水线完成并触发重启回调
    const deadline = Date.now() + 8000;
    while (restartCalls.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(restartCalls.length, 1);
    assert.equal(restartCalls[0].mode, "launcher_restart");

    // 模拟重启完成：新建实例校验自动回写对话卡片为 succeeded
    const nextBootManager = createUpdateManager({
      home: fixture.home,
      apiOrigin,
      repoRoot: fixture.work,
      disableAutoTimer: true,
      fetchImpl: mockFetch,
    });
    await nextBootManager.reconcilePostRestart();
    nextBootManager.dispose();

    const finalized = mockApi.cards.get(cardId);
    assert.equal(finalized?.status, "succeeded");
    assert.equal((finalized?.result as Record<string, unknown>)?.to_version, "0.2.0");
  } finally {
    await app.close();
    await mockApi.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
