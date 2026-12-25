import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  collectWorkspaceArtifacts,
  collectWorkspaceGitSummary,
  pinPlanToWorkspaceCwm,
  readWorkspaceArtifactContent,
  readWorkspaceFileDiff,
  reconcilePlanAgainstDiffs,
  resolveWhitelistedArtifactPath,
  revealInFileManagerInvocation,
} from "../../client/runtime/index.ts";

function gitIn(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    },
  });
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  gitIn(repoDir, ["init", "-b", "production"]);
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "order.ts"), "export const total = 1;\n");
  fs.writeFileSync(path.join(repoDir, "package.json"), '{"name":"trade-api","version":"1.0.0"}\n');
  gitIn(repoDir, ["add", "."]);
  gitIn(repoDir, ["commit", "-m", "initial baseline"]);
  gitIn(repoDir, ["checkout", "-b", "feat/artifacts-hub"]);
}

test("多仓只读 Git Diff（working_tree / vs_base）、中文文件名与风险标签分类", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-art-git-"));
  const wsDir = path.join(tmp, "cw-demo");
  const apiRepo = path.join(wsDir, "trade-api");
  try {
    initGitRepo(apiRepo);

    // Commit one change ahead of production baseline (for vs_base)
    fs.writeFileSync(
      path.join(apiRepo, "src", "order.ts"),
      "export const total = 2;\nexport const currency = 'CNY';\n",
    );
    fs.mkdirSync(path.join(apiRepo, "sql"), { recursive: true });
    fs.writeFileSync(
      path.join(apiRepo, "sql", "20261225_add_col.sql"),
      "ALTER TABLE orders ADD COLUMN memo VARCHAR(128) NOT NULL DEFAULT '';\n",
    );
    gitIn(apiRepo, ["add", "."]);
    gitIn(apiRepo, ["commit", "-m", "feat: add currency and ddl"]);

    // Working-tree modifications + untracked Chinese file + dependency + test file
    fs.writeFileSync(
      path.join(apiRepo, "package.json"),
      '{"name":"trade-api","version":"1.1.0"}\n',
    );
    fs.mkdirSync(path.join(apiRepo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(apiRepo, "docs", "中文说明.md"), "# 订单变更说明\n新增字段\n");
    fs.mkdirSync(path.join(apiRepo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(apiRepo, "tests", "order.test.ts"), "export const ok = true;\n");

    const working = await collectWorkspaceGitSummary(
      [
        {
          repositoryId: "r-api",
          alias: "trade-api",
          folderPath: apiRepo,
          compareBranch: "production",
        },
      ],
      "working_tree",
    );
    assert.equal(working.scope, "working_tree");
    assert.equal(working.repos.length, 1);
    const workingPaths = working.repos[0].files.map((f) => f.path);
    assert.ok(workingPaths.includes("docs/中文说明.md"), `中文路径不应转义: ${workingPaths}`);
    assert.ok(workingPaths.includes("package.json"));
    assert.ok(workingPaths.includes("tests/order.test.ts"));

    const cnFile = working.repos[0].files.find((f) => f.path === "docs/中文说明.md");
    assert.equal(cnFile?.isNewFile, true);
    const pkgFile = working.repos[0].files.find((f) => f.path === "package.json");
    assert.ok(pkgFile?.riskTags.includes("dependency"));
    const testFile = working.repos[0].files.find((f) => f.path === "tests/order.test.ts");
    assert.ok(testFile?.riskTags.includes("test"));

    const vsBase = await collectWorkspaceGitSummary(
      [
        {
          repositoryId: "r-api",
          alias: "trade-api",
          folderPath: apiRepo,
          compareBranch: "production",
        },
      ],
      "vs_base",
    );
    assert.equal(vsBase.repos[0].aheadCommits.length, 1);
    const sqlFile = vsBase.repos[0].files.find((f) => f.path === "sql/20261225_add_col.sql");
    assert.ok(sqlFile, "vs_base 应包含相对基线的新增 SQL 文件");
    assert.ok(sqlFile.riskTags.includes("ddl_or_script"));
    assert.equal(sqlFile.isNewFile, true);

    const diffRes = await readWorkspaceFileDiff(apiRepo, "docs/中文说明.md", {
      scope: "working_tree",
      compareBranch: "production",
    });
    assert.equal(diffRes.binary, false);
    assert.match(diffRes.patch, /\+# 订单变更说明/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("5 类统一产出物聚合：6 大 Agent 原生 Plan/截图/验证、写操作归因、Plan-vs-Diff 对账与 .cwm 隔离", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-art-hub-"));
  const fakeHome = path.join(tmp, "home");
  const wsDir = path.join(tmp, "cw-order");
  const apiRepo = path.join(wsDir, "trade-api");
  const wsFile = path.join(wsDir, "cw-order.code-workspace");

  try {
    fs.mkdirSync(fakeHome, { recursive: true });
    initGitRepo(apiRepo);
    fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: "trade-api" }] }));

    // Edit src/order.ts & add src/extra.ts
    fs.writeFileSync(path.join(apiRepo, "src", "order.ts"), "export const total = 42;\n");
    fs.writeFileSync(path.join(apiRepo, "src", "extra.ts"), "export const extra = true;\n");
    // Unrelated file only READ by Claude (should NOT be attributed as written)
    fs.writeFileSync(path.join(apiRepo, "src", "readonly.ts"), "export const ro = 1;\n");

    // 1. Seed Antigravity brain plan + screenshot PNG
    const agyRoot = path.join(fakeHome, ".gemini", "antigravity");
    fs.mkdirSync(agyRoot, { recursive: true });
    const db = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT '',
        preview text NOT NULL DEFAULT '',
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT false,
        killed numeric NOT NULL DEFAULT false
      );
    `);
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "agy-1",
      "订单聚合方案",
      "设计 5 类产出",
      8,
      "2026-12-25 02:00:00.000000+00:00",
      JSON.stringify([pathToFileURL(wsDir).href]),
      "CASCADE_RUN_STATUS_IDLE",
      "",
      0,
      0,
    );
    db.close();

    const agyBrainDir = path.join(agyRoot, "brain", "agy-1");
    fs.mkdirSync(agyBrainDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyBrainDir, "implementation_plan.md"),
      [
        "# 订单改造计划",
        "- 修改 `trade-api:src/order.ts` 计算逻辑",
        "- 新增 `trade-api:src/untouched.ts` 辅助函数",
      ].join("\n"),
    );
    // Minimal 1x1 PNG header bytes
    fs.writeFileSync(
      path.join(agyBrainDir, "ui-preview.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    // 2. Seed Claude transcript (Read vs Edit/Write attribution + ExitPlanMode + TodoWrite + Bash test)
    const encodedProject = wsDir.replace(/[^a-zA-Z0-9]/g, "-");
    const claudeProjDir = path.join(fakeHome, ".claude", "projects", encodedProject);
    fs.mkdirSync(claudeProjDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProjDir, "11111111-2222-4333-8444-555555555555.jsonl"),
      [
        JSON.stringify({
          type: "user",
          cwd: wsDir,
          timestamp: "2026-12-25T02:10:00.000Z",
          message: { role: "user", content: "修改 order.ts 并跑测试" },
        }),
        JSON.stringify({
          type: "assistant",
          cwd: wsDir,
          timestamp: "2026-12-25T02:10:05.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "t-read",
                name: "Read",
                input: { file_path: path.join(apiRepo, "src", "readonly.ts") },
              },
              {
                type: "tool_use",
                id: "t-edit",
                name: "Edit",
                input: { file_path: path.join(apiRepo, "src", "order.ts") },
              },
              {
                type: "tool_use",
                id: "t-plan",
                name: "ExitPlanMode",
                input: { plan: "# Claude 计划\n改动 `trade-api:src/order.ts`" },
              },
              {
                type: "tool_use",
                id: "t-todo",
                name: "TodoWrite",
                input: {
                  todos: [
                    { content: "更新 order.ts", status: "completed" },
                    { content: "补充集成测试", status: "pending" },
                  ],
                },
              },
              {
                type: "tool_use",
                id: "t-bash",
                name: "Bash",
                input: { command: "npm test" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          cwd: wsDir,
          timestamp: "2026-12-25T02:10:15.000Z",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "t-bash", content: "12 passed", is_error: false },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    // 3. Seed Cursor workspace plan
    fs.mkdirSync(path.join(wsDir, ".cursor", "plans"), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, ".cursor", "plans", "ui-plan.md"),
      "# Cursor UI 方案\n- 调整 `trade-api:src/order.ts`\n",
    );

    // 4. Seed Codex session with update_plan
    const codexDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "25");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "rollout-codex-1.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "codex-1", cwd: apiRepo } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-25T02:15:00.000Z",
          payload: {
            type: "function_call",
            name: "update_plan",
            arguments: JSON.stringify({
              explanation: "Codex 执行步骤",
              plan: [
                { step: "核对 order.ts", status: "completed" },
                { step: "补齐回归验证", status: "in_progress" },
              ],
            }),
          },
        }),
      ].join("\n") + "\n",
    );

    // 5. Collect unified snapshot
    const snapshot = await collectWorkspaceArtifacts({
      workspaceId: "ws-order",
      workspaceDirectory: wsDir,
      workspaceFile: wsFile,
      scope: "working_tree",
      repoTargets: [
        {
          repositoryId: "r-api",
          alias: "trade-api",
          folderPath: apiRepo,
          compareBranch: "production",
        },
      ],
      userHome: fakeHome,
    });

    // Plans from Antigravity, Claude, Cursor, Codex
    const sources = new Set(snapshot.plans.map((p) => p.source));
    assert.ok(sources.has("antigravity"), "应采集 Antigravity brain plan");
    assert.ok(sources.has("claude"), "应采集 Claude ExitPlanMode/TodoWrite plan");
    assert.ok(sources.has("cursor"), "应采集 Cursor .cursor/plans/*.md");
    assert.ok(sources.has("codex"), "应采集 Codex update_plan");

    // Plan-vs-Diff reconciliation on Antigravity plan
    const agyPlan = snapshot.plans.find((p) => p.source === "antigravity");
    assert.ok(agyPlan?.reconciliation);
    assert.ok(agyPlan.reconciliation.matchedChanged.some((f) => f.includes("src/order.ts")));
    assert.ok(agyPlan.reconciliation.untouchedPlanned.some((f) => f.includes("src/untouched.ts")));
    assert.ok(agyPlan.reconciliation.unplannedChanged.some((f) => f.includes("src/extra.ts")));

    // Attribution: order.ts was written by Claude; readonly.ts must NOT be attributed
    const orderDiff = snapshot.diffs.find((d) => d.path === "src/order.ts");
    assert.equal(orderDiff?.attributedTo?.tool, "claude");
    const readonlyDiff = snapshot.diffs.find((d) => d.path === "src/readonly.ts");
    assert.equal(readonlyDiff?.attributedTo, undefined);

    // Verification evidence from Claude Bash npm test
    assert.ok(
      snapshot.verifications.some((v) => v.command === "npm test" && v.status === "passed"),
    );
    assert.equal(snapshot.summary.latestVerificationStatus, "passed");

    // Antigravity PNG captured in containerFiles as image
    assert.ok(
      snapshot.containerFiles.some((f) => f.kind === "image" && f.name === "ui-preview.png"),
      "应收录 Antigravity 截图附件",
    );

    // Read plan content via contentKey
    const planContent = await readWorkspaceArtifactContent({
      workspaceId: "ws-order",
      workspaceDirectory: wsDir,
      workspaceFile: wsFile,
      scope: "working_tree",
      repoTargets: [
        {
          repositoryId: "r-api",
          alias: "trade-api",
          folderPath: apiRepo,
          compareBranch: "production",
        },
      ],
      userHome: fakeHome,
      contentKey: agyPlan.contentKey,
    });
    assert.match(planContent.content, /订单改造计划/);

    // Pin plan to cw-order/.cwm/plans/ and verify sub-repo git status is untouched!
    const gitBefore = gitIn(apiRepo, ["status", "--porcelain"]);
    const pinned = pinPlanToWorkspaceCwm({
      workspaceDir: wsDir,
      mountedRepoDirs: [apiRepo],
      title: "订单改造最终方案",
      markdown: "# 最终方案\n改动 `trade-api:src/order.ts`",
      source: "antigravity",
      adopt: true,
    });
    assert.ok(fs.existsSync(pinned.absPath));
    assert.match(pinned.entry.relPath, /^\.cwm\/plans\//);
    assert.equal(pinned.manifest.adoptedPlanId, pinned.entry.id);
    const gitAfter = gitIn(apiRepo, ["status", "--porcelain"]);
    assert.equal(gitAfter, gitBefore, ".cwm/ 沉淀绝不能污染子仓库 git status");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("白名单路径安全守卫：拦截越权路径与符号链接逃逸，且验证 macOS/Windows 文件管理器命令", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-art-sec-"));
  const wsDir = path.join(tmp, "cw-sec");
  const outsideFile = path.join(tmp, "secret.txt");
  const insideFile = path.join(wsDir, "notes.md");
  const symlinkEscape = path.join(wsDir, "escape.md");

  try {
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(outsideFile, "top-secret");
    fs.writeFileSync(insideFile, "# allowed");
    try {
      fs.symlinkSync(outsideFile, symlinkEscape);
    } catch {
      // On restricted Windows environments without symlink privileges, skip symlink creation
    }

    assert.equal(
      resolveWhitelistedArtifactPath(insideFile, [wsDir], []),
      fs.realpathSync(insideFile),
    );
    assert.throws(() => resolveWhitelistedArtifactPath(outsideFile, [wsDir], []), /白名单/);
    assert.throws(
      () => resolveWhitelistedArtifactPath(path.join(wsDir, "..", "secret.txt"), [wsDir], []),
      /白名单/,
    );
    if (fs.existsSync(symlinkEscape)) {
      assert.throws(() => resolveWhitelistedArtifactPath(symlinkEscape, [wsDir], []), /符号链接/);
    }

    // Cross-platform reveal command contract
    const macInv = revealInFileManagerInvocation("/Users/dev/cw-demo/notes.md", "darwin");
    assert.equal(macInv.command, "/usr/bin/open");
    assert.deepEqual(macInv.args, ["-R", "/Users/dev/cw-demo/notes.md"]);

    const winInv = revealInFileManagerInvocation("C:\\work\\cw-demo\\notes.md", "win32");
    assert.equal(winInv.command, "explorer.exe");
    assert.equal(winInv.args.length, 1);
    assert.match(winInv.args[0], /^\/select,/);
    assert.match(winInv.args[0], /notes\.md$/);

    // Direct reconciliation helper check
    const rec = reconcilePlanAgainstDiffs(
      "修改 `repo-a:src/a.ts` 和 `repo-a:src/missing.ts`",
      ["repo-a"],
      [
        {
          id: "d1",
          repoAlias: "repo-a",
          path: "src/a.ts",
          status: "M",
          insertions: 3,
          deletions: 1,
          binary: false,
          isNewFile: false,
          riskTags: [],
          contentKey: "diff:repo-a:src/a.ts",
        },
      ],
    );
    assert.deepEqual(rec?.matchedChanged, ["repo-a:src/a.ts"]);
    assert.deepEqual(rec?.untouchedPlanned, ["repo-a:src/missing.ts"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("非代码产物反查 Agent 归属与友好标题、时间线补齐 toolLabel、并折叠重复 Plan", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-art-attr-"));
  const fakeHome = path.join(tmp, "home");
  const wsDir = path.join(tmp, "cw-attr");
  const apiRepo = path.join(wsDir, "trade-api");
  const wsFile = path.join(wsDir, "cw-attr.code-workspace");

  try {
    fs.mkdirSync(path.join(wsDir, ".cwm", "dispatches"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, ".cwm", "plans"), { recursive: true });
    fs.mkdirSync(apiRepo, { recursive: true });
    fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: "trade-api" }] }));
    gitIn(apiRepo, ["init", "-b", "main"]);
    gitIn(apiRepo, ["config", "user.email", "dev@example.com"]);
    gitIn(apiRepo, ["config", "user.name", "Dev"]);
    fs.writeFileSync(path.join(apiRepo, "README.md"), "# api\n");
    gitIn(apiRepo, ["add", "."]);
    gitIn(apiRepo, ["commit", "-m", "init"]);

    // 1. Orchestration worker brief & reported plan in .cwm/
    const dispatchId = "dsp-attr-001";
    const briefPath = path.join(wsDir, ".cwm", "dispatches", `${dispatchId}-brief.md`);
    const reportedPlanPath = path.join(wsDir, ".cwm", "plans", "bff-plan-001.md");
    fs.writeFileSync(briefPath, "# 简报\n完成 BFF 调研");
    fs.writeFileSync(reportedPlanPath, "# BFF 架构调研方案\n详细内容");

    // 2. Native Claude session with duplicate file-plan & inline-plan overlapping the worker time window
    const encodedProject = wsDir.replace(/[^a-zA-Z0-9]/g, "-");
    const claudeProjDir = path.join(fakeHome, ".claude", "projects", encodedProject);
    const claudePlansDir = path.join(fakeHome, ".claude", "plans");
    fs.mkdirSync(claudeProjDir, { recursive: true });
    fs.mkdirSync(claudePlansDir, { recursive: true });
    const nativePlanFile = path.join(claudePlansDir, "dup-plan.md");
    fs.writeFileSync(nativePlanFile, "# BFF 架构调研方案\n原生副本");
    fs.utimesSync(
      nativePlanFile,
      new Date("2026-12-25T13:01:58.000Z"),
      new Date("2026-12-25T13:01:58.000Z"),
    );
    fs.writeFileSync(
      path.join(claudeProjDir, "aaaa1111-2222-4333-8444-555555555555.jsonl"),
      [
        JSON.stringify({
          type: "user",
          cwd: wsDir,
          timestamp: "2026-12-25T13:01:50.000Z",
          message: { role: "user", content: "调研 BFF" },
        }),
        JSON.stringify({
          type: "assistant",
          cwd: wsDir,
          timestamp: "2026-12-25T13:01:58.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "p1",
                name: "ExitPlanMode",
                input: { plan: "# BFF 架构调研方案\n内联副本" },
              },
            ],
          },
        }),
      ].join("\n"),
    );

    const snapshot = await collectWorkspaceArtifacts({
      workspaceId: "ws-attr",
      workspaceDirectory: wsDir,
      workspaceFile: wsFile,
      scope: "working_tree",
      repoTargets: [
        {
          repositoryId: "r-api",
          alias: "trade-api",
          folderPath: apiRepo,
          compareBranch: "main",
        },
      ],
      userHome: fakeHome,
      orchestrations: [
        {
          batchId: "orch-1",
          workspaceId: "ws-attr",
          workspaceSlug: "attr",
          title: "BFF 调研",
          goal: "调研",
          status: "completed",
          autoReviewPolicy: { enabled: false, maxRetriesPerWorker: 0 },
          createdAt: "2026-12-25T13:01:00.000Z",
          updatedAt: "2026-12-25T13:02:10.000Z",
          decisions: [],
          workers: [
            {
              dispatchId,
              batchId: "orch-1",
              workspaceId: "ws-attr",
              taskKey: "bff",
              role: "Serverless BFF 调研",
              title: "BFF 架构调研方案",
              prompt: "调研 BFF",
              repositoryId: "r-api",
              repositoryAlias: "trade-api",
              targetScope: "repository",
              isolationMode: "workspace",
              executionCwd: apiRepo,
              tool: "claudecode-cli",
              agentId: "claude",
              permissionMode: "plan",
              dependsOn: [],
              status: "succeeded",
              attempt: 1,
              maxRetries: 0,
              cliRunIds: [],
              reportedPlans: [
                {
                  id: "rp-1",
                  title: "BFF 架构调研方案",
                  relPath: ".cwm/plans/bff-plan-001.md",
                  absPath: reportedPlanPath,
                  reportedAt: "2026-12-25T13:02:05.000Z",
                },
              ],
              reviewHistory: [],
              startedAt: "2026-12-25T13:01:00.000Z",
              finishedAt: "2026-12-25T13:02:05.000Z",
              updatedAt: "2026-12-25T13:02:05.000Z",
            },
          ],
        },
      ],
    });

    // Duplicate native claude inline/file plans overlapping worker window are folded into 1 orch-plan
    assert.equal(snapshot.plans.length, 1);
    assert.equal(snapshot.plans[0].agentTool, "claude");
    assert.equal(snapshot.plans[0].role, "Serverless BFF 调研");
    assert.equal(snapshot.plans[0].repositoryAlias, "trade-api");

    // Container brief & plan files carry human-readable titles and attribution
    const briefFile = snapshot.containerFiles.find((f) =>
      f.relPath.endsWith(`${dispatchId}-brief.md`),
    );
    assert.ok(briefFile);
    assert.equal(briefFile.displayTitle, "Serverless BFF 调研 · 任务简报");
    assert.equal(briefFile.attributedTo?.tool, "claude");
    assert.equal(briefFile.repositoryAlias, "trade-api");

    const planFile = snapshot.containerFiles.find(
      (f) => f.relPath === ".cwm/plans/bff-plan-001.md",
    );
    assert.ok(planFile);
    assert.equal(planFile.displayTitle, "BFF 架构调研方案");
    assert.equal(planFile.attributedTo?.tool, "claude");

    // Timeline entries always carry structured toolLabel
    assert.ok(snapshot.timeline.length >= 2);
    for (const ev of snapshot.timeline) {
      assert.ok(ev.toolLabel, `missing toolLabel on ${ev.id}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
