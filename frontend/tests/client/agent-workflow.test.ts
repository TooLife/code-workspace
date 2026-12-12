import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { executeSingleAction } from "../../client/agent-action-executor.ts";
import { createChatAgentTools } from "../../client/agent-tools.ts";
import { buildClient } from "../../client/server.ts";
import { branchReviewSkillHandler } from "../../client/skills/builtin/branch-review/skill.ts";
import { loadSkillRegistry } from "../../client/skills/registry.ts";
import { resolveCodeSearchScope } from "../../client/skills/shared-tools/target-resolver.ts";
import { emptyState, readState, writeState } from "../../client/state.ts";

function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
) {
  return new Promise<{ origin: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("unexpected address");
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function initGitRepoWithFeature(repoDir: string, branchName: string) {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Coder",
        GIT_AUTHOR_EMAIL: "coder@example.com",
        GIT_COMMITTER_NAME: "Coder",
        GIT_COMMITTER_EMAIL: "coder@example.com",
      },
    }).trim();

  git(["init", "-b", "production"]);
  fs.writeFileSync(path.join(repoDir, "service.ts"), "export const version = 1;\n", "utf8");
  git(["add", "service.ts"]);
  git(["commit", "-m", "chore: initial production baseline"]);

  git(["checkout", "-b", branchName]);
  fs.writeFileSync(
    path.join(repoDir, "service.ts"),
    "export const version = 2;\nexport function batchQuery(codes: string[]) { return codes; }\n",
    "utf8",
  );
  git(["add", "service.ts"]);
  git(["commit", "-m", "feat: add batchQuery for goods mapping"]);
  const commit1 = git(["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(repoDir, "validator.ts"), "export const MAX_BATCH = 200;\n", "utf8");
  git(["add", "validator.ts"]);
  git(["commit", "-m", "feat: enforce batch size limit"]);
  const commit2 = git(["rev-parse", "HEAD"]);

  // 制造一处未提交的本地修改，校验 dirty 文件感知
  fs.writeFileSync(
    path.join(repoDir, "validator.ts"),
    "export const MAX_BATCH = 500;\n// local draft\n",
    "utf8",
  );

  return { commit1, commit2 };
}

test("get_workspace_git_status 与 list_workspace_sessions 支持按 Workspace 与需求穿透读取本机代码态与验收项", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-l3-git-home-"));
  const wsDir = path.join(home, "cw-requirement-d-030");
  const repoDir = path.join(wsDir, "supply-goods-ms");
  initGitRepoWithFeature(repoDir, "feat_d030_batch_query");

  writeState(
    {
      ...emptyState(),
      root: home,
      mounts: {
        "ws-30": {
          directory: wsDir,
          workspaceFile: path.join(wsDir, "requirement-d-030.code-workspace"),
        },
      },
    },
    home,
  );

  const backend = await startHttpServer((req, _body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-30",
            slug: "requirement-d-030",
            description: "商品映射批量查询优化",
            kind: "local",
            requirement_id: "req-30",
            repositories: [
              {
                repository_id: "repo-goods",
                branch: "feat_d030_batch_query",
                mode: "worktree",
              },
            ],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          {
            id: "req-30",
            key: "D-030",
            title: "商品映射批量查询支持 200 条限制",
            content_md: "支持按商品代码列表批量查询并限制上限。",
            cancelled_at: null,
            acceptance_items: [
              {
                id: "ac-1",
                content: "支持商品代码数组入参批量查询",
                checked_at: "2026-12-12T08:00:00Z",
              },
              { id: "ac-2", content: "单次最多查询 200 条", checked_at: null },
            ],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-goods",
            alias: "supply-goods-ms",
            remote_url: "git@example.com:team/supply-goods-ms.git",
            commit_compare_branch: "production",
            include_in_review: true,
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    return json(404, { message: `not found: ${url}` });
  });

  try {
    const tools = createChatAgentTools(backend.origin, () => readState(home));
    const gitStatusTool = tools.find((t) => t.name === "get_workspace_git_status");
    const sessionsTool = tools.find((t) => t.name === "list_workspace_sessions");
    assert.ok(gitStatusTool, "应注册 get_workspace_git_status");
    assert.ok(sessionsTool, "应注册 list_workspace_sessions");

    // 1. 按 Workspace slug 读取代码态
    const byWs = await gitStatusTool.execute({ workspace: "requirement-d-030" });
    const wsData = byWs.data as {
      workspaces: Array<{
        slug: string;
        mounted: boolean;
        requirement?: {
          key: string;
          acceptance_items: Array<{ content: string; checked: boolean }>;
        };
        repositories: Array<{
          alias: string;
          current_branch: string;
          working_tree: { dirty: boolean; total_dirty_files: number };
          commits_ahead_of_base: Array<{ sha: string; subject: string }>;
          diff_vs_base: { total_changed_files: number; files: Array<{ path: string }> } | null;
        }>;
      }>;
    };
    assert.equal(wsData.workspaces.length, 1);
    assert.equal(wsData.workspaces[0].mounted, true);
    assert.equal(wsData.workspaces[0].requirement?.key, "D-030");
    assert.equal(wsData.workspaces[0].requirement?.acceptance_items.length, 2);
    const repo = wsData.workspaces[0].repositories[0];
    assert.equal(repo.alias, "supply-goods-ms");
    assert.equal(repo.current_branch, "feat_d030_batch_query");
    assert.equal(repo.working_tree.dirty, true);
    assert.equal(repo.working_tree.total_dirty_files, 1);
    assert.equal(repo.commits_ahead_of_base.length, 2);
    assert.ok(repo.diff_vs_base?.files.some((f) => f.path === "service.ts"));

    // 2. 按需求编号穿透到关联 Workspace 读取代码态
    const byReq = await gitStatusTool.execute({ requirement: "D-030" });
    const reqData = byReq.data as typeof wsData;
    assert.equal(reqData.workspaces.length, 1);
    assert.equal(reqData.workspaces[0].slug, "requirement-d-030");
    assert.equal(reqData.workspaces[0].repositories[0].commits_ahead_of_base.length, 2);

    // 3. 按需求编号穿透读取 Agent 会话（本机临时目录无会话时应平稳返回空列表与 mounted: true）
    const sessionRes = await sessionsTool.execute({ requirement: "D-030" });
    const sessionData = sessionRes.data as {
      workspaces: Array<{ slug: string; mounted: boolean; sessions: unknown[] }>;
    };
    assert.equal(sessionData.workspaces.length, 1);
    assert.equal(sessionData.workspaces[0].mounted, true);
    assert.ok(Array.isArray(sessionData.workspaces[0].sessions));
  } finally {
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("/code-search 范围解析与 /branch-review 支持 @requirement 穿透到本机 Workspace 分支自审并过滤幻觉 SHA", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-l3-skill-home-"));
  const wsDir = path.join(home, "cw-requirement-d-031");
  const repoDir = path.join(wsDir, "supply-goods-ms");
  const { commit2 } = initGitRepoWithFeature(repoDir, "feat_d031_limit");

  writeState(
    {
      ...emptyState(),
      root: home,
      mounts: {
        "ws-31": {
          directory: wsDir,
          workspaceFile: path.join(wsDir, "requirement-d-031.code-workspace"),
        },
      },
    },
    home,
  );

  const backend = await startHttpServer((req, _body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-31",
            slug: "requirement-d-031",
            description: "批量上限校验",
            kind: "local",
            requirement_id: "req-31",
            repositories: [
              { repository_id: "repo-goods", branch: "feat_d031_limit", mode: "worktree" },
            ],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/requirements")) {
      return json(200, {
        items: [
          {
            id: "req-31",
            key: "D-031",
            title: "批量查询上限限制为 200",
            content_md: "要求单次最多 200 条，不能放宽到 500。",
            cancelled_at: null,
            acceptance_items: [{ id: "ac-1", content: "MAX_BATCH 保持 200", checked_at: null }],
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-goods",
            alias: "supply-goods-ms",
            remote_url: "git@example.com:team/supply-goods-ms.git",
            commit_compare_branch: "production",
            include_in_review: true,
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    if (url.startsWith("/api/releases")) {
      return json(200, { items: [], total: 0, page: 1, page_size: 100 });
    }
    return json(404, { message: `not found: ${url}` });
  });

  const llm = await startHttpServer((_req, _body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                summary: "已完成 D-031 关联分支自审，发现 1 项需确认的风险。",
                findings: [
                  {
                    severity: "medium",
                    repository: "supply-goods-ms",
                    branch: "feat_d031_limit",
                    kind: "mismatch",
                    message: "validator.ts 引入 MAX_BATCH 常量但缺少超限报错单测",
                    evidence: {
                      shas: [commit2],
                      files: ["validator.ts"],
                    },
                  },
                  {
                    severity: "high",
                    repository: "supply-goods-ms",
                    branch: "feat_d031_limit",
                    kind: "risk",
                    message: "这条引用了伪造 SHA，应被幻觉过滤器剔除",
                    evidence: {
                      shas: ["deadbeef0000"],
                      files: ["fake.ts"],
                    },
                  },
                ],
              }),
            },
          },
        ],
        usage: { total_tokens: 180 },
      }),
    );
  });

  try {
    // 1. 验证 /code-search 范围解析对 @requirement 的穿透
    const scope = await resolveCodeSearchScope({
      apiOrigin: backend.origin,
      home,
      loadState: () => readState(home),
      settings: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-mock" },
      userMessage: "查一下批量上限校验逻辑",
      mentions: [{ type: "requirement", id: "req-31", label: "D-031" }],
      params: {},
      emitStep: { start: () => {}, update: () => {}, done: () => {} },
      emitProposal: () => {},
    });
    assert.equal(scope.scopeMode, "workspace");
    assert.deepEqual(scope.requirementKeys, ["D-031"]);
    assert.equal(scope.workspaceMounts.length, 1);
    assert.equal(scope.workspaceMounts[0].alias, "supply-goods-ms");
    assert.equal(scope.workspaceMounts[0].directory, repoDir);

    // 2. 验证 /branch-review 对 @requirement 的单工作台/需求提测前自审
    const doc = loadSkillRegistry().get("branch-review");
    assert.ok(doc, "应加载内置 branch-review Skill");
    assert.equal(doc.manifest.targetEntity, "none");

    const output = await branchReviewSkillHandler.executeFromChat(
      {
        apiOrigin: backend.origin,
        home,
        loadState: () => readState(home),
        settings: { baseUrl: llm.origin, model: "mock-model", apiKey: "sk-mock" },
        userMessage: "帮我对照验收项自审这个需求分支",
        mentions: [{ type: "requirement", id: "req-31", label: "D-031" }],
        params: {},
        emitStep: {
          start: () => {},
          update: () => {},
          done: () => {},
        },
        emitProposal: () => {},
      },
      doc,
    );

    assert.match(output.markdown, /提测前分支自审结论：`WARN`/);
    assert.match(output.markdown, /本地工作区尚有未提交改动/);
    assert.match(output.markdown, new RegExp(commit2.slice(0, 7)));
    assert.doesNotMatch(output.markdown, /deadbeef/);
    assert.match(output.markdown, /\/requirements\/req-31/);
  } finally {
    await Promise.all([backend.close(), llm.close()]);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("四大关键动作工具提案（打开工具/归档版本/发送通知/仓库业务分组）与执行器全闭环", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-l3-actions-home-"));
  const wsDir = path.join(home, "cw-ws-1");
  fs.mkdirSync(wsDir, { recursive: true });
  writeState(
    {
      ...emptyState(),
      root: home,
      mounts: {
        "ws-1": {
          directory: wsDir,
          workspaceFile: path.join(wsDir, "price-refactor.code-workspace"),
        },
      },
    },
    home,
  );

  const calls: Array<{ method: string; url: string; body: string }> = [];
  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    calls.push({ method: req.method || "GET", url, body });
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.startsWith("/api/workspaces")) {
      return json(200, {
        items: [
          {
            id: "ws-1",
            slug: "price-refactor",
            description: "价格重构工作台",
            kind: "local",
            repositories: [],
          },
          {
            id: "ws-virtual",
            slug: "virtual-only",
            description: "纯虚拟工作台",
            kind: "virtual",
            repositories: [],
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repositories")) {
      return json(200, {
        items: [
          {
            id: "repo-1",
            alias: "ms-price",
            remote_url: "git@example.com:team/ms-price.git",
            commit_compare_branch: "production",
          },
          {
            id: "repo-2",
            alias: "erpPrice_PC",
            remote_url: "git@example.com:team/erpPrice_PC.git",
            commit_compare_branch: "production",
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
    }
    if (req.method === "GET" && url.startsWith("/api/repository-groups")) {
      return json(200, {
        items: [
          {
            id: "grp-1",
            name: "ERP价格模块",
            description: "价格核心仓库",
            members: [{ repository_id: "repo-1", alias: "ms-price", is_primary: true }],
          },
        ],
      });
    }
    if (req.method === "POST" && url === "/api/repository-groups") {
      const parsed = JSON.parse(body) as { name: string };
      return json(201, { id: "grp-new", name: parsed.name });
    }
    if (req.method === "PATCH" && url === "/api/repository-groups/grp-1") {
      const parsed = JSON.parse(body) as { name?: string };
      return json(200, { id: "grp-1", name: parsed.name || "ERP价格模块" });
    }
    if (req.method === "DELETE" && url === "/api/repository-groups/grp-1") {
      return json(200, { ok: true });
    }
    if (req.method === "GET" && url === "/api/releases/rel-1/archive-preview") {
      return json(200, {
        name: "V1.9.26",
        requirement_count: 2,
        workspace_count: 1,
        requirements: [{ key: "D-025", title: "价格核对", workspace_slug: "price-refactor" }],
      });
    }
    if (req.method === "GET" && url.startsWith("/api/releases/rel-1/plan-preview")) {
      return json(200, { summary: "归档后 V1.9.26 将标记为已发布，版本号永久冻结。" });
    }
    if (req.method === "POST" && url === "/api/releases/rel-1/archive") {
      return json(200, { id: "rel-1", name: "V1.9.26", archived_at: "2026-12-12T12:00:00Z" });
    }
    if (req.method === "GET" && url === "/api/releases/rel-1/push-plan/notification-preview") {
      return json(200, {
        channel: { platform: "wecom", purpose: "version_plan" },
        content: "【推送计划】V1.9.26 计划今晚发版",
        token: "tok-push-1",
        already_sent: false,
      });
    }
    if (req.method === "POST" && url === "/api/releases/rel-1/push-plan/notify") {
      return json(200, { ok: true, id: "notif-1" });
    }
    if (req.method === "GET" && url.startsWith("/api/releases")) {
      return json(200, {
        items: [
          {
            id: "rel-1",
            name: "V1.9.26",
            release_date: "2026-12-22",
            published_at: null,
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
      });
    }
    return json(404, { message: `not found: ${url}` });
  });

  let app: FastifyInstance | null = null;
  try {
    app = await buildClient({ apiOrigin: backend.origin, home });
    const tools = createChatAgentTools(backend.origin, () => readState(home), {
      previewReviewNotification: async () => ({
        channel: { platform: "feishu", purpose: "version_review" },
        content: "【审查报告】V1.9.26 存在 1 个提醒项",
        token: "tok-rev-1",
        already_sent: true,
        stale: true,
      }),
    });

    // 1. propose_open_workspace_tool：未挂载拦截 & 已挂载生成卡片
    const openTool = tools.find((t) => t.name === "propose_open_workspace_tool")!;
    await assert.rejects(
      () => openTool.execute({ workspace: "virtual-only", ide: "cursor-agent" }),
      /尚未在当前电脑挂载/,
    );
    const openRes = await openTool.execute({ workspace: "price-refactor", ide: "cursor-agent" });
    assert.equal(openRes.proposal?.intent, "open_workspace_tool");
    assert.equal(openRes.proposal?.payload.ide, "cursor-agent");

    // 2. propose_archive_release + executeSingleAction
    const archiveTool = tools.find((t) => t.name === "propose_archive_release")!;
    const archiveRes = await archiveTool.execute({ release: "V1.9.26" });
    assert.equal(archiveRes.proposal?.intent, "archive_release");
    assert.equal(archiveRes.proposal?.preview.requirement_count, 2);
    const archiveExec = await executeSingleAction(
      { app, apiOrigin: backend.origin, load: () => readState(home) },
      {
        intent: "archive_release",
        title: archiveRes.proposal!.title,
        payload: archiveRes.proposal!.payload,
        preview: archiveRes.proposal!.preview,
      },
    );
    assert.equal(archiveExec.status, "succeeded");
    assert.ok(calls.some((c) => c.method === "POST" && c.url === "/api/releases/rel-1/archive"));

    // 3. propose_send_notification（review 过期+重复门禁 & push_plan 执行）
    const notifyTool = tools.find((t) => t.name === "propose_send_notification")!;
    const reviewNotif = await notifyTool.execute({ release: "V1.9.26", kind: "review" });
    assert.equal(reviewNotif.proposal?.intent, "send_notification");
    assert.equal(reviewNotif.proposal?.preview.stale, true);
    assert.equal(reviewNotif.proposal?.preview.already_sent, true);
    assert.equal(reviewNotif.proposal?.payload.confirm_stale, false);
    assert.equal(reviewNotif.proposal?.payload.confirm_repeat, false);

    const pushNotif = await notifyTool.execute({ release: "V1.9.26", kind: "push_plan" });
    assert.equal(pushNotif.proposal?.preview.platform, "wecom");
    const pushExec = await executeSingleAction(
      { app, apiOrigin: backend.origin, load: () => readState(home) },
      {
        intent: "send_notification",
        title: pushNotif.proposal!.title,
        payload: pushNotif.proposal!.payload,
        preview: pushNotif.proposal!.preview,
      },
    );
    assert.equal(pushExec.status, "succeeded");
    assert.ok(
      calls.some((c) => c.method === "POST" && c.url === "/api/releases/rel-1/push-plan/notify"),
    );

    // 4. propose_manage_repository_group（create / update / delete 全闭环）
    const groupTool = tools.find((t) => t.name === "propose_manage_repository_group")!;
    const createGroup = await groupTool.execute({
      action: "create",
      name: "ERP商品模块",
      description: "商品核心仓库组",
      primary_repositories: ["ms-price"],
      secondary_repositories: ["erpPrice_PC"],
    });
    assert.equal(createGroup.proposal?.intent, "manage_repository_group");
    const createExec = await executeSingleAction(
      { app, apiOrigin: backend.origin, load: () => readState(home) },
      {
        intent: "manage_repository_group",
        title: createGroup.proposal!.title,
        payload: createGroup.proposal!.payload,
        preview: createGroup.proposal!.preview,
      },
    );
    assert.equal(createExec.status, "succeeded");

    const updateGroup = await groupTool.execute({
      action: "update",
      group: "ERP价格模块",
      primary_repositories: ["ms-price", "erpPrice_PC"],
    });
    assert.ok(Array.isArray(updateGroup.proposal?.preview.changes));
    const updateExec = await executeSingleAction(
      { app, apiOrigin: backend.origin, load: () => readState(home) },
      {
        intent: "manage_repository_group",
        title: updateGroup.proposal!.title,
        payload: updateGroup.proposal!.payload,
        preview: updateGroup.proposal!.preview,
      },
    );
    assert.equal(updateExec.status, "succeeded");

    const deleteGroup = await groupTool.execute({
      action: "delete",
      group: "ERP价格模块",
    });
    const deleteExec = await executeSingleAction(
      { app, apiOrigin: backend.origin, load: () => readState(home) },
      {
        intent: "manage_repository_group",
        title: deleteGroup.proposal!.title,
        payload: deleteGroup.proposal!.payload,
        preview: deleteGroup.proposal!.preview,
      },
    );
    assert.equal(deleteExec.status, "succeeded");
    assert.ok(calls.some((c) => c.method === "DELETE" && c.url === "/api/repository-groups/grp-1"));
  } finally {
    if (app) await app.close();
    await backend.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
