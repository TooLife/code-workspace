import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { parseSkillMarkdown } from "../../client/skills/frontmatter.ts";
import { loadSkillRegistry } from "../../client/skills/registry.ts";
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

test("parseSkillMarkdown 严格校验 Frontmatter 必填字段并支持本机用户目录覆盖与自定义 Skill", () => {
  assert.throws(
    () => parseSkillMarkdown("没有 frontmatter 的内容", "bad.md"),
    /缺少 YAML Frontmatter/,
  );
  assert.throws(
    () =>
      parseSkillMarkdown(
        `---\nid: demo\nname: 测试\ndescription: 描述\nmode: invalid\n---\n正文`,
        "bad-mode.md",
      ),
    /mode 必须为 isolated 或 inline/,
  );

  const builtIns = loadSkillRegistry();
  assert.deepEqual([...builtIns.keys()].sort(), [
    "branch-review",
    "code-search",
    "push-plan",
    "repo-summary",
    "staging-review",
  ]);
  for (const doc of builtIns.values()) {
    assert.ok(doc.promptTokens > 20, `${doc.manifest.id} promptTokens 应大于 20`);
    assert.equal(doc.source, "builtin");
  }

  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-user-skills-"));
  try {
    const customDir = path.join(userDir, "sql-guard");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(
      path.join(customDir, "SKILL.md"),
      [
        "---",
        "id: sql-guard",
        "name: SQL 规范检查",
        "description: 检查 DDL 审计字段和索引规范。",
        "mode: inline",
        "targetEntity: none",
        "---",
        "严格检查 CREATE/ALTER 语句是否带注释和 NOT NULL。",
      ].join("\n"),
    );
    const merged = loadSkillRegistry(userDir);
    assert.equal(merged.has("sql-guard"), true);
    assert.equal(merged.get("sql-guard")?.source, "user");
    assert.equal(merged.get("sql-guard")?.manifest.mode, "inline");
  } finally {
    fs.rmSync(userDir, { recursive: true, force: true });
  }
});

test("GET /local/skills 返回 5 个内置 Skill，且通过 /push-plan 显式直调生成保存推送计划确认卡片并可确认落库", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-skill-push-"));
  let savedCard: Record<string, unknown> | null = null;
  const savedPushPlanBodies: Array<Record<string, unknown>> = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/releases/rel-1/push-plan")) {
      return json(200, {
        version_name: "V1.9.24",
        release_date: "2026-12-10",
        project_name: "供端商品",
        version_type: "小版本",
        wiki: "",
        scripts: "",
        configs: "",
        requirements: [{ key: "#34416", title: "商品映射优化" }],
        repositories: [{ alias: "supply-goods-ms", branches: ["feature/34416"] }],
      });
    }
    if (req.method === "PUT" && url === "/api/releases/rel-1/push-plan") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      savedPushPlanBodies.push(parsed);
      return json(200, { version_name: "V1.9.24", ...parsed });
    }
    if (req.method === "GET" && url.startsWith("/api/releases")) {
      return json(200, {
        items: [{ id: "rel-1", name: "V1.9.24", release_date: "2026-12-10", archived_at: null }],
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
            key: "#34416",
            title: "商品映射优化",
            content_md:
              "文档：https://wiki.example.com/34416\nSQL: ALTER TABLE t_map ADD COLUMN remark VARCHAR(64);",
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/chats/s-pp") {
      return json(200, { id: "s-pp", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-pp") {
      return json(200, { id: "s-pp", title: "/push-plan V1.9.24" });
    }
    if (req.method === "POST" && url === "/api/chats/s-pp/messages") {
      const parsed = JSON.parse(body) as {
        role: string;
        action_cards?: Array<Record<string, unknown>>;
      };
      if (parsed.role === "assistant" && parsed.action_cards?.[0]) {
        savedCard = {
          id: "card-pp-1",
          session_id: "s-pp",
          message_id: "m-pp-2",
          status: "pending",
          result: {},
          error_message: "",
          ...parsed.action_cards[0],
        };
      }
      return json(201, {
        id: parsed.role === "user" ? "m-pp-1" : "m-pp-2",
        ...parsed,
        action_cards: savedCard ? [savedCard] : [],
      });
    }
    if (req.method === "GET" && url === "/api/chats/actions/card-pp-1") {
      return json(200, savedCard);
    }
    if (req.method === "PATCH" && url === "/api/chats/actions/card-pp-1") {
      savedCard = { ...(savedCard || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      return json(200, savedCard);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, _body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                wiki: "https://wiki.example.com/34416",
                scripts: "ALTER TABLE t_map ADD COLUMN remark VARCHAR(64);",
                configs: "goods.map.enabled=true",
              }),
            },
          },
        ],
        usage: { prompt_tokens: 420, completion_tokens: 85 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "glm-5.3-flash", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const listRes = await fetch(`${address}/local/skills`);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { items: Array<{ id: string }> };
    assert.equal(listBody.items.length, 5);

    const detailRes = await fetch(`${address}/local/skills/staging-review`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as { id: string; prompt: string; longRunning: boolean };
    assert.equal(detail.id, "staging-review");
    assert.equal(detail.longRunning, true);
    assert.match(detail.prompt, /compare_staging/);

    const turnRes = await fetch(`${address}/local/agent/sessions/s-pp/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/push-plan @V1.9.24",
        mentions: [{ type: "release", id: "rel-1", label: "V1.9.24" }],
        skill: { id: "push-plan" },
      }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /event: skill_job/);
    assert.match(sse, /event: action_card/);
    assert.match(sse, /save_push_plan/);
    assert.match(sse, /https:\/\/wiki\.example\.com\/34416/);

    const execRes = await fetch(`${address}/local/agent/actions/card-pp-1/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(execRes.status, 200);
    const executed = (await execRes.json()) as { status: string };
    assert.equal(executed.status, "succeeded");
    assert.equal(savedPushPlanBodies[0]?.wiki, "https://wiki.example.com/34416");
    assert.equal(savedPushPlanBodies[0]?.configs, "goods.map.enabled=true");
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("长耗时 /staging-review 在客户端提前断开 SSE 后仍继续在后台完成并持久化助手消息", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-skill-long-"));
  const persistedAssistantMessages: Array<Record<string, unknown>> = [];

  // 预置一个有效本机快照（formatVersion >= 5），验证 staging-review 复用快照并在后台完成
  const reviewDir = path.join(home, "reviews", "rel-long", "run-existing");
  fs.mkdirSync(reviewDir, { recursive: true });
  fs.writeFileSync(
    path.join(reviewDir, "snapshot.json"),
    JSON.stringify({
      formatVersion: 5,
      runId: "run-existing",
      version: { id: "rel-long", name: "V1.9.24", archived_at: null },
      production: "production",
      staging: "staging",
      result: "PASS",
      summary: "快照正常",
      results: [],
      input: {
        version: { id: "rel-long", name: "V1.9.24", archived_at: null },
        requirements: [],
        mounts: [],
      },
    }),
  );

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/releases/rel-long") {
      return json(200, {
        id: "rel-long",
        name: "V1.9.24",
        release_date: "2026-12-10",
        archived_at: null,
        requirement_ids: [],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases")) {
      return json(200, {
        items: [{ id: "rel-long", name: "V1.9.24", release_date: "2026-12-10", archived_at: null }],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url === "/api/chats/s-long") {
      return json(200, { id: "s-long", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-long") {
      return json(200, { id: "s-long", title: "/staging-review V1.9.24" });
    }
    if (req.method === "POST" && url === "/api/chats/s-long/messages") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed.role === "assistant") persistedAssistantMessages.push(parsed);
      return json(201, { id: "m-long", ...parsed });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, _body, res) => {
    // 故意延迟 120ms，模拟用户在这期间切走页面断开 SSE
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  'supply-goods-ms:\n- feature/34416（staging 已包含）\n---script-changes---\n{"status":"none","items":[]}',
              },
            },
          ],
          usage: { prompt_tokens: 300, completion_tokens: 50 },
        }),
      );
    }, 120);
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "glm-5.3-flash", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const abort = new AbortController();
    let jobId = "";
    try {
      const res = await fetch(`${address}/local/agent/sessions/s-long/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "/staging-review @V1.9.24",
          mentions: [{ type: "release", id: "rel-long", label: "V1.9.24" }],
          skill: { id: "staging-review" },
        }),
        signal: abort.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const match = buf.match(/"jobId":"([^"]+)"/);
        if (match) {
          jobId = match[1];
          abort.abort();
          break;
        }
      }
    } catch {
      // 预期主动断开 SSE
    }

    assert.ok(jobId, "应当先收到 skill_job 的 jobId");
    // 等待后台 Job 在断流后继续跑完
    const deadline = Date.now() + 3000;
    let jobState = "";
    while (Date.now() < deadline) {
      const poll = await fetch(`${address}/local/skill-runs/${encodeURIComponent(jobId)}`);
      const body = (await poll.json()) as { state: string };
      jobState = body.state;
      if (jobState === "succeeded" || jobState === "failed") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(jobState, "succeeded");
    assert.equal(persistedAssistantMessages.length, 1);
    assert.match(String(persistedAssistantMessages[0].content_md), /Staging 内容审查完成/);

    const updatedSnapshot = JSON.parse(
      fs.readFileSync(path.join(reviewDir, "snapshot.json"), "utf8"),
    ) as { semanticReview?: { summary?: string } };
    assert.match(updatedSnapshot.semanticReview?.summary || "", /staging 已包含/);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("通过 /repo-summary 显式直调可分析非 Java 前端仓库并确认保存结构化画像", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-skill-repo-summary-"));
  const repoDir = path.join(home, "merchant-web");
  fs.mkdirSync(path.join(repoDir, "src/views/settlement"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src/stores"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# 商家结算后台\n\n面向财务与运营的结算台。\n");
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({
      name: "merchant-web",
      description: "Merchant settlement admin web",
      dependencies: { vue: "3.5.0", "element-plus": "2.9.0", pinia: "2.2.0" },
      devDependencies: { vite: "6.0.0", typescript: "5.7.0" },
    }),
  );
  fs.writeFileSync(
    path.join(repoDir, "src/views/settlement/index.vue"),
    "<template>settlement</template>",
  );
  fs.writeFileSync(
    path.join(repoDir, "src/stores/settlement.ts"),
    "export const useSettlementStore = () => ({});",
  );

  let savedCard: Record<string, unknown> | null = null;
  let capturedUserPrompt = "";
  const savedRepoPatches: Array<Record<string, unknown>> = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/repositories/repo-fe") {
      return json(200, {
        id: "repo-fe",
        alias: "merchant-web",
        remote_url: "https://example.test/merchant-web.git",
        ai_summary_json: "",
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-fe",
            alias: "merchant-web",
            remote_url: "https://example.test/merchant-web.git",
            ai_summary_json: "",
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "PATCH" && url === "/api/repositories/repo-fe") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      savedRepoPatches.push(parsed);
      return json(200, { id: "repo-fe", alias: "merchant-web", ...parsed });
    }
    if (req.method === "GET" && url === "/api/chats/s-rs") {
      return json(200, { id: "s-rs", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-rs") {
      return json(200, { id: "s-rs", title: "/repo-summary merchant-web" });
    }
    if (req.method === "POST" && url === "/api/chats/s-rs/messages") {
      const parsed = JSON.parse(body) as {
        role: string;
        action_cards?: Array<Record<string, unknown>>;
      };
      if (parsed.role === "assistant" && parsed.action_cards?.[0]) {
        savedCard = {
          id: "card-rs-1",
          session_id: "s-rs",
          message_id: "m-rs-2",
          status: "pending",
          result: {},
          error_message: "",
          ...parsed.action_cards[0],
        };
      }
      return json(201, {
        id: parsed.role === "user" ? "m-rs-1" : "m-rs-2",
        ...parsed,
        action_cards: savedCard ? [savedCard] : [],
      });
    }
    if (req.method === "GET" && url === "/api/chats/actions/card-rs-1") {
      return json(200, savedCard);
    }
    if (req.method === "PATCH" && url === "/api/chats/actions/card-rs-1") {
      savedCard = { ...(savedCard || {}), ...(JSON.parse(body) as Record<string, unknown>) };
      return json(200, savedCard);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    const parsed = JSON.parse(body) as {
      messages?: Array<{ role: string; content: string }>;
    };
    capturedUserPrompt = parsed.messages?.find((item) => item.role === "user")?.content || "";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                domain: "商家结算",
                role: "frontend",
                matchTerms: ["settlement", "结算台"],
                matchHints: { strong: ["商家结算", "对账单"], weak: ["财务"] },
                summary:
                  "基于 Vue 3 + Element Plus 的商家结算运营后台，提供结算页面与状态管理，不负责底层记账。",
              }),
            },
          },
        ],
        usage: { prompt_tokens: 280, completion_tokens: 72 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "repo-fe": repoDir },
      mounts: {},
      ai: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const turnRes = await fetch(`${address}/local/agent/sessions/s-rs/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/repo-summary @merchant-web",
        mentions: [{ type: "repository", id: "repo-fe", label: "merchant-web" }],
        skill: { id: "repo-summary" },
      }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /save_repo_summary/);
    assert.match(sse, /Vue/);
    assert.match(sse, /商家结算/);

    const promptObj = JSON.parse(capturedUserPrompt) as {
      structure: { kind: string; readmeExcerpt: string; pages: Array<{ name: string }> };
      techStack: { items: string[] };
      entities: { scanned: boolean };
    };
    assert.equal(promptObj.structure.kind, "frontend");
    assert.equal(promptObj.entities.scanned, true);
    assert.match(promptObj.structure.readmeExcerpt, /商家结算后台/);
    assert.ok(promptObj.techStack.items.includes("Vue"));
    assert.ok(promptObj.structure.pages.some((item) => item.name === "Settlement"));

    const execRes = await fetch(`${address}/local/agent/actions/card-rs-1/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(execRes.status, 200);
    const executed = (await execRes.json()) as { status: string };
    assert.equal(executed.status, "succeeded");
    assert.equal(savedRepoPatches.length, 1);
    const persisted = JSON.parse(String(savedRepoPatches[0]?.ai_summary_json || "{}")) as {
      role: string;
      structure: { kind: string };
      techStack: { items: string[] };
    };
    assert.equal(persisted.role, "frontend");
    assert.equal(persisted.structure.kind, "frontend");
    assert.ok(persisted.techStack.items.includes("Element Plus"));
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("回归：磁盘存在未注册 handler 的 isolated Skill 时，Prompt 索引与 run_skill 枚举保持一致不发生脑裂", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-skill-sync-"));
  const orphanDir = path.join(home, "skills", "orphan-isolated");
  const inlineDir = path.join(home, "skills", "my-inline-guide");
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.mkdirSync(inlineDir, { recursive: true });
  fs.writeFileSync(
    path.join(orphanDir, "SKILL.md"),
    [
      "---",
      "id: orphan-isolated",
      "name: 未加载执行器的隔离技能",
      "description: 模拟进程未重启时新落盘但无 handler 的 isolated Skill。",
      "mode: isolated",
      "targetEntity: none",
      "---",
      "隔离技能正文。",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(inlineDir, "SKILL.md"),
    [
      "---",
      "id: my-inline-guide",
      "name: 自定义内联规范",
      "description: 内联技能无需内置 handler，应正常出现在索引中。",
      "mode: inline",
      "targetEntity: none",
      "---",
      "内联技能正文。",
    ].join("\n"),
  );

  let capturedSystem = "";
  let capturedRunSkillEnum: string[] = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-sync") {
      return json(200, { id: "s-sync", title: "新对话", messages: [] });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-sync") {
      return json(200, { id: "s-sync", title: "测试" });
    }
    if (req.method === "POST" && url === "/api/chats/s-sync/messages") {
      return json(201, { id: "m-sync", ...JSON.parse(body), action_cards: [] });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    const reqObj = JSON.parse(body) as {
      messages?: Array<{ role: string; content: string }>;
      tools?: Array<{
        function?: {
          name?: string;
          parameters?: { properties?: { skill_id?: { enum?: string[] } } };
        };
      }>;
    };
    capturedSystem = reqObj.messages?.find((m) => m.role === "system")?.content || "";
    const runSkillTool = reqObj.tools?.find((t) => t.function?.name === "run_skill");
    capturedRunSkillEnum = runSkillTool?.function?.parameters?.properties?.skill_id?.enum ?? [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "好的，已核对。" } }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-test" },
    },
    home,
  );
  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const turnRes = await fetch(`${address}/local/agent/sessions/s-sync/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "帮我看看有哪些可用能力" }),
    });
    assert.equal(turnRes.status, 200);
    await turnRes.text();

    assert.ok(capturedRunSkillEnum.includes("code-search"), "run_skill 枚举应包含 code-search");
    assert.equal(
      capturedRunSkillEnum.includes("orphan-isolated"),
      false,
      "run_skill 枚举不得包含无 handler 的 isolated Skill",
    );
    assert.equal(
      capturedSystem.includes("/orphan-isolated"),
      false,
      "System Prompt 索引不得暴露当前进程无法通过 run_skill 执行的 isolated Skill",
    );
    assert.equal(
      capturedSystem.includes("/my-inline-guide"),
      true,
      "inline Skill 不依赖内置 handler，应正常出现在 System Prompt 索引中",
    );

    const listRes = await fetch(`${address}/local/skills`);
    const listBody = (await listRes.json()) as { items: Array<{ id: string }> };
    assert.equal(
      listBody.items.some((item) => item.id === "orphan-isolated"),
      false,
      "/local/skills 应过滤无 handler 的 isolated Skill，防止前端点击后报错",
    );
    assert.equal(
      listBody.items.some((item) => item.id === "my-inline-guide"),
      true,
      "/local/skills 应保留自定义 inline Skill",
    );
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
