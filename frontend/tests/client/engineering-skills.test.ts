import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import {
  classifyFileRiskTags,
  HANDOFF_BRIEF_FILENAME,
  inspectWorkspaceDelivery,
  readWorkspaceFileDiff,
} from "../../client/runtime/index.ts";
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

test("inspectWorkspaceDelivery 准确识别已提交改动、工作区脏改动、未跟踪文件与风险标签，并忽略 .cwm-handoff.md", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-ws-check-unit-"));
  const repoDir = path.join(root, "supply-goods-ms");
  try {
    createFeatureGitRepo(repoDir, "production");
    runGit(repoDir, ["checkout", "-b", "feat/35200"]);

    // 1. 已提交的代码与 DDL 改动
    fs.writeFileSync(
      path.join(repoDir, "src", "AuditService.java"),
      [
        "public class AuditService {",
        "  public void submit(Long id) {",
        "    notifyWecom(id);",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );
    fs.mkdirSync(path.join(repoDir, "db", "migrations"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "db", "migrations", "V20261213__add_notify_log.sql"),
      "CREATE TABLE notify_log (id BIGINT PRIMARY KEY);",
      "utf8",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "feat: add wecom notify and ddl"]);

    // 2. 工作区未提交改动 + 未跟踪新文件 + 需忽略的 .cwm-handoff.md
    fs.writeFileSync(
      path.join(repoDir, "src", "AuditService.java"),
      [
        "public class AuditService {",
        "  public void submit(Long id) {",
        "    if (id == null) return;",
        "    notifyWecom(id);",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(repoDir, "src", "AuditServiceTest.java"), "// test", "utf8");
    fs.writeFileSync(path.join(repoDir, HANDOFF_BRIEF_FILENAME), "# handoff brief", "utf8");

    assert.deepEqual(classifyFileRiskTags("db/migrations/V1__init.sql"), ["ddl"]);
    assert.deepEqual(classifyFileRiskTags("src/AuditServiceTest.java"), ["test"]);

    const summary = await inspectWorkspaceDelivery([
      {
        repositoryId: "repo-1",
        alias: "supply-goods-ms",
        folderPath: repoDir,
        compareBranch: "production",
        branch: "feat/35200",
      },
    ]);

    assert.equal(summary.totals.changedFiles, 3);
    assert.equal(summary.totals.dirtyFiles, 2);
    assert.equal(summary.totals.commits, 1);
    assert.equal(summary.totals.ddlFiles, 1);
    assert.equal(summary.totals.testFiles, 1);
    assert.equal(summary.repos.length, 1);

    const repoReport = summary.repos[0]!;
    assert.equal(repoReport.branch, "feat/35200");
    assert.equal(repoReport.compareRef, "production");
    assert.equal(repoReport.aheadCommits.length, 1);
    assert.equal(
      repoReport.changedFiles.some((f) => f.path === HANDOFF_BRIEF_FILENAME),
      false,
      "不应将 .cwm-handoff.md 视为业务改动",
    );
    assert.deepEqual(repoReport.riskSummary.ddlFiles, [
      "db/migrations/V20261213__add_notify_log.sql",
    ]);
    assert.deepEqual(repoReport.riskSummary.testFiles, ["src/AuditServiceTest.java"]);

    const diff = await readWorkspaceFileDiff({
      folderPath: repoDir,
      compareRef: repoReport.compareRef,
      filePath: "src/AuditService.java",
    });
    assert.match(diff.diff, /notifyWecom\(id\)/);
    assert.match(diff.diff, /if \(id == null\) return;/);

    const untrackedDiff = await readWorkspaceFileDiff({
      folderPath: repoDir,
      compareRef: repoReport.compareRef,
      filePath: "src/AuditServiceTest.java",
    });
    assert.equal(untrackedDiff.source, "untracked_file");
    assert.match(untrackedDiff.diff, /\/\/ test/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("/check：未挂载提示、零改动零 Token 快速路径、真实 Diff 验收与完成账本（零写操作卡片）", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-check-e2e-"));
  const cleanWsDir = path.join(home, "cw-clean");
  const dirtyWsDir = path.join(home, "cw-dirty");
  const cleanRepoDir = path.join(cleanWsDir, "supply-goods-ms");
  const dirtyRepoDir = path.join(dirtyWsDir, "supply-goods-ms");

  createFeatureGitRepo(cleanRepoDir, "production");
  runGit(cleanRepoDir, ["checkout", "-b", "feat/clean"]);

  createFeatureGitRepo(dirtyRepoDir, "production");
  runGit(dirtyRepoDir, ["checkout", "-b", "feat/35300"]);
  fs.writeFileSync(
    path.join(dirtyRepoDir, "src", "AuditService.java"),
    [
      "public class AuditService {",
      "  public void submit(Long id) {",
      '    if (id == null) throw new IllegalArgumentException("id required");',
      "    // send wecom message",
      "  }",
      "}",
    ].join("\n"),
    "utf8",
  );
  runGit(dirtyRepoDir, ["add", "."]);
  runGit(dirtyRepoDir, ["commit", "-m", "feat: validate id and notify wecom"]);

  let llmCalls = 0;
  let sawDiffTool = false;
  const savedMessages: Array<{ content_md: string; proposals?: unknown[] }> = [];

  const llmServer = await startHttpServer((req, body, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }
    llmCalls += 1;
    const parsed = JSON.parse(body) as {
      stream?: boolean;
      messages?: Array<{ role: string; content: string }>;
    };
    const toolMsgs = (parsed.messages ?? []).filter((m) => m.role === "tool");
    if (toolMsgs.length === 0) {
      return sendStreamOrJsonToolCalls(res, Boolean(parsed.stream), [
        {
          id: `tc-diff-${llmCalls}`,
          function: {
            name: "show_workspace_file_diff",
            arguments: JSON.stringify({
              repo: "supply-goods-ms",
              path: "src/AuditService.java",
            }),
          },
        },
        {
          id: `tc-slice-${llmCalls}`,
          function: {
            name: "read_code_slice",
            arguments: JSON.stringify({
              repo: "supply-goods-ms",
              path: "src/AuditService.java",
              start_line: 1,
              end_line: 6,
            }),
          },
        },
      ]);
    }
    if (toolMsgs.some((m) => m.content.includes("IllegalArgumentException"))) {
      sawDiffTool = true;
    }

    const report = [
      "## 1. 验收结论与阻塞项",
      "- **结论**：**有条件通过** — 已完成非空校验，但缺少自动化测试。",
      "- **未测风险**：新增参数校验逻辑尚未补充单元测试。",
      "",
      "## 2. 按严重级别的代码问题与风险",
      "- **[P2] 缺少单测覆盖**：`supply-goods-ms:src/AuditService.java:L2-L5` 新增了空 ID 校验，但本次 Diff 未含测试文件。",
      "",
      "## 3. 需求验收项逐条核对",
      "- `[待实测]` 提交前校验申请单 ID 非空（代码已见 `supply-goods-ms:src/AuditService.java:L3-L3`，仍需运行单测验证）。",
      "",
      "## 4. 完成账本（Completion Ledger）",
      "1. [已完成] 审查 `supply-goods-ms` 相对 `production` 的 1 个改动文件 Diff",
      "2. [不适用] DDL 迁移规范检查（本次无 `.sql` 改动）",
      "3. [未验证] 本机单元测试门禁 — 建议在本机执行：`mvn -Ptest test -Dtest=AuditServiceTest`",
    ].join("\n");
    return sendStreamOrJsonText(res, Boolean(parsed.stream), report);
  });

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-unmounted",
            slug: "req-unmounted",
            description: "未挂载工作台",
            kind: "virtual",
            requirement_id: null,
            repositories: [{ repository_id: "repo-1", branch: "feat/unmounted" }],
          },
          {
            id: "ws-clean",
            slug: "req-clean",
            description: "零改动工作台",
            kind: "local",
            requirement_id: "req-1",
            repositories: [
              { repository_id: "repo-1", branch: "feat/clean", from_ref: "production" },
            ],
          },
          {
            id: "ws-dirty",
            slug: "req-35300",
            description: "有改动工作台",
            kind: "local",
            requirement_id: "req-1",
            repositories: [
              { repository_id: "repo-1", branch: "feat/35300", from_ref: "production" },
            ],
          },
        ],
        total: 3,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          {
            id: "req-1",
            key: "#35300",
            title: "新品审核参数校验",
            content_md: "提交前必须校验申请单 ID 非空",
            acceptance_items: [{ content: "提交前校验申请单 ID 非空", checked_at: null }],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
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
    if (req.method === "GET" && url.startsWith("/api/chats/s-check")) {
      return json(200, { id: "s-check", title: "验收会话", messages: [] });
    }
    if (req.method === "POST" && url.startsWith("/api/chats/s-check/messages")) {
      const parsed = JSON.parse(body || "{}") as {
        role?: string;
        content_md?: string;
        action_cards?: unknown[];
      };
      if (parsed.role === "assistant") {
        savedMessages.push({
          content_md: parsed.content_md || "",
          proposals: parsed.action_cards ?? [],
        });
      }
      return json(201, {
        id: `m-${savedMessages.length + 1}`,
        role: parsed.role || "assistant",
        content_md: parsed.content_md || "",
        action_cards: [],
      });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {
        "ws-clean": { directory: cleanWsDir, workspaceFile: "" },
        "ws-dirty": { directory: dirtyWsDir, workspaceFile: "" },
      },
      ai: { baseUrl: llmServer.origin, model: "test-model", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    // 场景 1：未挂载 Workspace 直接给出明确引导，不调用 LLM
    const r1 = await fetch(`${address}/local/agent/sessions/s-check/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/check",
        skill: { id: "check" },
        mentions: [{ type: "workspace", id: "ws-unmounted", label: "req-unmounted" }],
      }),
    });
    assert.equal(r1.status, 200);
    await r1.text();
    assert.equal(llmCalls, 0);
    assert.match(savedMessages[0]!.content_md, /尚未挂载到本机电脑/);

    // 场景 2：零改动本地 Workspace 走零 Token 快速路径，列出未勾选验收项
    const r2 = await fetch(`${address}/local/agent/sessions/s-check/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/check",
        skill: { id: "check" },
        mentions: [{ type: "workspace", id: "ws-clean", label: "req-clean" }],
      }),
    });
    assert.equal(r2.status, 200);
    await r2.text();
    assert.equal(llmCalls, 0, "零改动 Workspace 应走零模型快速路径");
    assert.match(savedMessages[1]!.content_md, /尚无任何已提交或未提交代码改动/);
    assert.match(savedMessages[1]!.content_md, /Completion Ledger/);
    assert.match(savedMessages[1]!.content_md, /提交前校验申请单 ID 非空/);

    // 场景 3：有真实 Git Diff 的 Workspace 调用 show_workspace_file_diff + 输出完成账本 + 零写卡
    const r3 = await fetch(`${address}/local/agent/sessions/s-check/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/check",
        skill: { id: "check" },
        mentions: [{ type: "workspace", id: "ws-dirty", label: "req-35300" }],
      }),
    });
    assert.equal(r3.status, 200);
    await r3.text();
    assert.ok(llmCalls >= 2);
    assert.equal(sawDiffTool, true, "应真实读取工作台文件 Diff");
    const dirtyReply = savedMessages[2]!;
    assert.match(dirtyReply.content_md, /完成账本/);
    assert.match(dirtyReply.content_md, /本机多仓交付体检摘要/);
    assert.match(dirtyReply.content_md, /1\/1 仓有改动 · 1 提交 · 1 文件/);
    assert.match(dirtyReply.content_md, /坐标核验通过 1\/1 处/);
    assert.equal((dirtyReply.proposals ?? []).length, 0, "/check 必须纯只读不发写操作卡片");
  } finally {
    await app.close();
    await llmServer.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("/hunt 结合 git_recent_changes 定位根因，并在绑定本地 Workspace 时自动生成预填交接简报的修复卡片", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-hunt-e2e-"));
  const wsDir = path.join(home, "cw-hunt");
  const repoDir = path.join(wsDir, "supply-goods-ms");
  createFeatureGitRepo(repoDir, "production");
  fs.writeFileSync(
    path.join(repoDir, "src", "AuditService.java"),
    [
      "public class AuditService {",
      "  public void submit(Long id) {",
      "    // regression: directly query order table inside basedata tx",
      "    basOrgGoodsMapper.selectById(id);",
      "  }",
      "}",
    ].join("\n"),
    "utf8",
  );
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "feat: query org goods inside audit tx"]);

  let sawGitHistoryResult = false;
  const savedCards: Array<{ intent: string; title: string; payload: Record<string, unknown> }> = [];
  const savedReplies: string[] = [];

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
    const toolMsgs = (parsed.messages ?? []).filter((m) => m.role === "tool");
    if (toolMsgs.length === 0) {
      return sendStreamOrJsonToolCalls(res, Boolean(parsed.stream), [
        {
          id: "tc-hunt-slice",
          function: {
            name: "read_code_slice",
            arguments: JSON.stringify({
              repo: "supply-goods-ms",
              path: "src/AuditService.java",
              start_line: 1,
              end_line: 6,
            }),
          },
        },
        {
          id: "tc-hunt-log",
          function: {
            name: "git_recent_changes",
            arguments: JSON.stringify({
              repo: "supply-goods-ms",
              path: "src/AuditService.java",
              limit: 5,
            }),
          },
        },
      ]);
    }
    if (toolMsgs.some((m) => m.content.includes("query org goods inside audit tx"))) {
      sawGitHistoryResult = true;
    }

    const huntReply = [
      "## 1. 一句话根因结论",
      "根因是 `supply-goods-ms:src/AuditService.java:L3-L4` 在外层 `basedata` 事务中直接调用了属于 `order` 库的 `basOrgGoodsMapper.selectById`，因为事务已绑定默认库连接导致数据源未切换。",
      "",
      "## 2. 症状与证据链",
      "- `supply-goods-ms:src/AuditService.java:L2-L5` 直接触发跨库查询，与提交 `feat: query org goods inside audit tx` 吻合。",
      "",
      "## 3. 最小复现与验证命令",
      "- `mvn -Ptest test -Dtest=AuditServiceTest`",
      "",
      "## 4. 根因修复方案与影响范围",
      "- 改为通过 `asyncService.awaitAsyncRead` 异步读取 `bas_org_goods`。",
      "",
      "## 5. 未验证项与交接说明",
      "- 修复后需执行上述单测并核查同类调用。",
      '<!-- hunt-handoff: {"rootCause":"AuditService.submit 在 basedata 事务内直连 order 库表导致表不存在","fixPlan":"在 supply-goods-ms:src/AuditService.java 改用 asyncService.awaitAsyncRead 异步读","verifyCommand":"mvn -Ptest test -Dtest=AuditServiceTest"} -->',
    ].join("\n");
    return sendStreamOrJsonText(res, Boolean(parsed.stream), huntReply);
  });

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-hunt",
            slug: "req-hunt-bug",
            description: "排查跨库报错",
            requirement_id: null,
            repositories: [{ repository_id: "repo-1", branch: "production" }],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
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
    if (req.method === "GET" && url.startsWith("/api/chats/s-hunt")) {
      return json(200, { id: "s-hunt", title: "排查会话", messages: [] });
    }
    if (req.method === "POST" && url.startsWith("/api/chats/s-hunt/messages")) {
      const parsed = JSON.parse(body || "{}") as {
        role?: string;
        content_md?: string;
        action_cards?: Array<{ intent: string; title: string; payload: Record<string, unknown> }>;
      };
      if (parsed.role === "assistant") {
        savedReplies.push(parsed.content_md || "");
        for (const card of parsed.action_cards ?? []) savedCards.push(card);
      }
      return json(201, { id: "m-hunt", role: parsed.role || "assistant", content_md: "" });
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: { "claudecode-cli": "claude" },
      repositoryPaths: {},
      mounts: {
        "ws-hunt": { directory: wsDir, workspaceFile: "" },
      },
      ai: { baseUrl: llmServer.origin, model: "test-model", apiKey: "sk-test" },
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const res = await fetch(`${address}/local/agent/sessions/s-hunt/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "/hunt 提交新品审核报错 bas_org_goods doesn't exist",
        skill: { id: "hunt" },
        mentions: [{ type: "workspace", id: "ws-hunt", label: "req-hunt-bug" }],
      }),
    });
    assert.equal(res.status, 200);
    await res.text();

    assert.equal(sawGitHistoryResult, true, "应执行 git_recent_changes 查到近期回归提交");
    assert.equal(savedReplies.length, 1);
    assert.equal(
      savedReplies[0]!.includes("hunt-handoff:"),
      false,
      "正文应剥离内部 hunt-handoff 注释标记",
    );
    assert.match(savedReplies[0]!, /根因排查取证摘要/);
    assert.match(savedReplies[0]!, /坐标核验通过 1\/1 处/);

    assert.equal(savedCards.length, 1, "绑定本地 Workspace 时应生成 1 张修复交接卡片");
    const handoffCard = savedCards[0]!;
    assert.equal(handoffCard.intent, "open_workspace_tool");
    assert.equal(handoffCard.payload.workspace_id, "ws-hunt");
    assert.equal(handoffCard.payload.ide, "claudecode-cli");
    assert.equal(handoffCard.payload.write_handoff_brief, true);
    assert.match(String(handoffCard.payload.handoff_note || ""), /asyncService\.awaitAsyncRead/);
    assert.match(
      String(handoffCard.payload.handoff_note || ""),
      /mvn -Ptest test -Dtest=AuditServiceTest/,
    );
  } finally {
    await app.close();
    await llmServer.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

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
