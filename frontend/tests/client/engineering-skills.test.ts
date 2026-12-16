import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { writeState } from "../../client/state.ts";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createFeatureGitRepo(dir: string, baseBranch = "production"): void {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  runGit(dir, ["init", "-b", baseBranch]);
  runGit(dir, ["config", "user.email", "tester@example.com"]);
  runGit(dir, ["config", "user.name", "Tester"]);
  fs.writeFileSync(
    path.join(dir, "src", "AuditService.java"),
    [
      "public class AuditService {",
      "  public void submit(Long id) {",
      "    // baseline logic",
      "  }",
      "}",
    ].join("\n"),
    "utf8",
  );
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "chore: baseline"]);
}

function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => handler(req, body, res));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function sendStreamOrJsonToolCalls(
  res: http.ServerResponse,
  stream: boolean,
  toolCalls: Array<{ id: string; function: { name: string; arguments: string } }>,
) {
  if (stream) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    toolCalls.forEach((tc, index) => {
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index,
                    id: tc.id,
                    type: "function",
                    function: tc.function,
                  },
                ],
              },
              finish_reason: index === toolCalls.length - 1 ? "tool_calls" : null,
            },
          ],
        })}\n\n`,
      );
    });
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            content: "",
            tool_calls: toolCalls.map((tc) => ({ ...tc, type: "function" })),
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 40 },
    }),
  );
}

function sendStreamOrJsonText(res: http.ServerResponse, stream: boolean, content: string) {
  if (stream) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content }, finish_reason: "stop" }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 180, completion_tokens: 90 },
    }),
  );
}

test("/think 基于真实源码、业务分组与并行碰撞输出决策完备方案，且严格零写操作卡片", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-think-e2e-"));
  const repoDir = path.join(home, "repos", "supply-goods-ms");
  createFeatureGitRepo(repoDir, "production");

  let sawCollisionsInPrompt = false;
  const savedReplies: Array<{ content_md: string; cards: unknown[] }> = [];

  const llmServer = await startHttpServer((req, body, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }
    const parsed = JSON.parse(body) as {
      stream?: boolean;
      messages?: Array<{ role: string; content: string }>;
    };
    if ((parsed.messages ?? []).some((m) => m.content.includes("#35088"))) {
      sawCollisionsInPrompt = true;
    }
    const toolMsgs = (parsed.messages ?? []).filter((m) => m.role === "tool");
    if (toolMsgs.length === 0) {
      return sendStreamOrJsonToolCalls(res, Boolean(parsed.stream), [
        {
          id: "tc-think-slice",
          function: {
            name: "read_code_slice",
            arguments: JSON.stringify({
              repo: "supply-goods-ms",
              path: "src/AuditService.java",
              start_line: 1,
              end_line: 5,
            }),
          },
        },
      ]);
    }

    const planReply = [
      "## 1. 结论与推荐立场",
      "建议采用**方案 A：事务提交后异步发送企微应用消息**；若后续需要跨 3 个以上域广播再升级为 MQ 事件。",
      "",
      "## 2. 现状实证与架构约束",
      "- `supply-goods-ms:src/AuditService.java:L1-L5` 为当前审核主入口，且检测到同仓活跃需求 `#35088` 并行开发。",
      "",
      "## 3. 方案对比与权衡",
      "- 推荐方案 A（轻量事件回调）优于直接引入新 MQ Topic，改动面可控。",
      "",
      "## 4. 决策完备实施计划",
      "- 修改 `supply-goods-ms:src/AuditService.java:L2-L4` 注册事务后回调，并新增 `supply-goods-ms:src/AuditWecomNotifier.java`（预计新增）。",
      "",
      "## 5. 验证标准与待拍板假设",
      "- 审批主事务提交失败时不得触发消息发送；待拍板：批量审批是否聚合成一条通知（推荐聚合）。",
    ].join("\n");
    return sendStreamOrJsonText(res, Boolean(parsed.stream), planReply);
  });

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-1",
            alias: "supply-goods-ms",
            remote_url: "git@example.com:team/supply-goods-ms.git",
            commit_compare_branch: "production",
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repository-groups")) {
      return json(200, {
        items: [
          {
            id: "grp-1",
            name: "商品域",
            description: "新品与商品主数据",
            members: [{ repository_id: "repo-1", alias: "supply-goods-ms", is_primary: true }],
          },
        ],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements/collisions")) {
      return json(200, {
        items: [
          {
            requirement_id: "req-other",
            requirement_key: "#35088",
            requirement_title: "新品准入批量审批改造",
            shared_repository_ids: ["repo-1"],
            shared_repository_aliases: ["supply-goods-ms"],
            release_name: "V2.1.0",
            overlapping_code_anchors: ["supply-goods-ms:src/AuditService.java"],
          },
        ],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/chats/s-think")) {
      return json(200, { id: "s-think", title: "方案论证会话", messages: [] });
    }
    if (req.method === "POST" && url.startsWith("/api/chats/s-think/messages")) {
      const parsed = JSON.parse(body || "{}") as {
        role?: string;
        content_md?: string;
        action_cards?: unknown[];
      };
      if (parsed.role === "assistant") {
        savedReplies.push({
          content_md: parsed.content_md || "",
          cards: parsed.action_cards ?? [],
        });
      }
      return json(201, { id: "m-think", role: parsed.role || "assistant", content_md: "" });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: { "repo-1": repoDir },
      mounts: {},
      ai: { baseUrl: llmServer.origin, model: "test-model", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const blocked = await fetch(`${address}/local/agent/sessions/s-think/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/think 新品准入审核通知该接企微应用消息还是抽成 MQ 事件？",
        skill: { id: "think" },
        mentions: [{ type: "repository", id: "repo-1", label: "supply-goods-ms" }],
      }),
    });
    assert.match(await blocked.text(), /已在设置中停用/);
    savedReplies.length = 0;
    assert.equal(
      (
        await fetch(`${address}/local/skills/think/enabled`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
      200,
    );

    const res = await fetch(`${address}/local/agent/sessions/s-think/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/think 新品准入审核通知该接企微应用消息还是抽成 MQ 事件？",
        skill: { id: "think" },
        mentions: [{ type: "repository", id: "repo-1", label: "supply-goods-ms" }],
      }),
    });
    assert.equal(res.status, 200);
    await res.text();

    assert.equal(sawCollisionsInPrompt, true, "应将同仓活跃碰撞需求注入方案论证上下文");
    assert.equal(savedReplies.length, 1);
    const reply = savedReplies[0]!;
    assert.equal(reply.cards.length, 0, "/think 拍板前严禁生成写操作确认卡片");
    assert.match(reply.content_md, /方案论证取证摘要/);
    assert.match(reply.content_md, /#35088/);
    assert.match(reply.content_md, /坐标核验通过 1\/1 处/);
    assert.match(reply.content_md, /\/requirement-draft/);
  } finally {
    await app.close();
    await llmServer.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("GET /local/agent/active-sessions 在会话运行期间实时返回活跃会话并在结束后自动清除", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-active-sessions-"));
  const gate: { release: (() => void) | null; arrived: (() => void) | null } = {
    release: null,
    arrived: null,
  };
  const arrivedPromise = new Promise<void>((resolve) => {
    gate.arrived = resolve;
  });

  const llmServer = await startHttpServer((req, body, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }
    const parsed = JSON.parse(body) as { stream?: boolean };
    gate.arrived?.();
    gate.release = () => {
      sendStreamOrJsonText(res, Boolean(parsed.stream), "已处理完成。");
    };
  });

  const backend = await startHttpServer((req, _body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/chats/s-live")) {
      return json(200, { id: "s-live", title: "进行中会话", messages: [] });
    }
    if (req.method === "POST" && url.startsWith("/api/chats/s-live/messages")) {
      return json(201, { id: "m-live", role: "assistant", content_md: "已处理完成。" });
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
      ai: { baseUrl: llmServer.origin, model: "test-model", apiKey: "sk-test" },
    },
    home,
  );

  const releaseOnce = () => {
    const fn = gate.release;
    gate.release = null;
    fn?.();
  };

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const before = (await (await fetch(`${address}/local/agent/active-sessions`)).json()) as {
      items: Array<{ sessionId: string }>;
    };
    assert.deepEqual(before.items, []);

    const turnPromise = fetch(`${address}/local/agent/sessions/s-live/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "你好，帮我查一下状态" }),
    }).then((r) => r.text());

    await arrivedPromise;

    const during = (await (await fetch(`${address}/local/agent/active-sessions`)).json()) as {
      items: Array<{ sessionId: string; kind: string }>;
    };
    assert.equal(during.items.length, 1);
    assert.equal(during.items[0]!.sessionId, "s-live");
    assert.equal(during.items[0]!.kind, "chat");

    releaseOnce();
    await turnPromise;

    const after = (await (await fetch(`${address}/local/agent/active-sessions`)).json()) as {
      items: Array<{ sessionId: string }>;
    };
    assert.deepEqual(after.items, []);
  } finally {
    releaseOnce();
    await app.close();
    await llmServer.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
