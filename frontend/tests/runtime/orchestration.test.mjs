import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  handleOrchestrationMcpRequest,
  healStaleBatchOnLoad,
  isLoopbackAddress,
  loadAllDiskBatches,
  ManagedCliRunner,
  OrchestrationManager,
  saveBatchRecord,
  verifyCallbackToken,
} from "../../client/runtime/index.ts";

function writeFakeCliShim(dir, baseName, jsSource) {
  const mjsPath = path.join(dir, `${baseName}.mjs`);
  fs.writeFileSync(mjsPath, `#!/usr/bin/env node\n${jsSource}\n`, { mode: 0o755 });
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${mjsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  return mjsPath;
}

function initSimpleRepo(repoDir, fileName) {
  fs.mkdirSync(repoDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Tester",
    GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "Tester",
    GIT_COMMITTER_EMAIL: "tester@example.com",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, env });
  fs.writeFileSync(path.join(repoDir, fileName), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, env });
}

async function waitForBatch(manager, batchId, predicate, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const batch = manager.getBatch(batchId);
    if (batch && predicate(batch)) return batch;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(
    `等待编排批次 ${batchId} 状态超时，当前=${JSON.stringify(manager.getBatch(batchId)?.status)}`,
  );
}

test("编排 DAG 环检测、跨仓并行、上游简报注入下游与同仓写锁串行排队（plan 模式免锁）", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-orch-dag-"));
  const home = path.join(tmp, "home");
  const wsDir = path.join(tmp, "cw-orch");
  const repoA = path.join(wsDir, "repo-a");
  const repoB = path.join(wsDir, "repo-b");
  const logFile = path.join(tmp, "events.log");

  try {
    fs.mkdirSync(home, { recursive: true });
    initSimpleRepo(repoA, "a.ts");
    initSimpleRepo(repoB, "b.ts");

    const cliShim = writeFakeCliShim(
      tmp,
      "fake-worker",
      `
import fs from "node:fs";
import path from "node:path";
const dispatchId = process.env.CWM_DISPATCH_ID || "unknown";
const cwdName = path.basename(process.cwd());
const allArgs = process.argv.join(" ");
const logFile = ${JSON.stringify(logFile)};
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

fs.appendFileSync(logFile, JSON.stringify({ event: "start", dispatchId, cwdName, t: Date.now(), hasBriefArg: allArgs.includes(".cwm") }) + "\\n");
emit({ type: "system", subtype: "init", session_id: "sess-" + dispatchId, model: "fake-sonnet" });

await new Promise((r) => setTimeout(r, 220));
if (!process.argv.includes("plan")) {
  fs.appendFileSync(path.join(process.cwd(), cwdName === "repo-a" ? "a.ts" : "b.ts"), "// touched by " + dispatchId + "\\n");
}
fs.appendFileSync(logFile, JSON.stringify({ event: "end", dispatchId, cwdName, t: Date.now() }) + "\\n");
emit({ type: "result", subtype: "success", is_error: false, session_id: "sess-" + dispatchId, result: "任务 " + dispatchId + " 在 " + cwdName + " 完成" });
      `,
    );

    const cliRunner = new ManagedCliRunner();
    const manager = new OrchestrationManager({
      home,
      cliRunner,
      getLoopbackOrigin: () => "http://127.0.0.1:4317",
      maxConcurrentWorkers: 3,
    });

    // 1. Cycle DAG must be rejected immediately
    await assert.rejects(
      () =>
        manager.createAndStartBatch({
          workspaceId: "ws-1",
          workspaceDirectory: wsDir,
          title: "环形测试",
          repoTargets: [{ repositoryId: "ra", alias: "repo-a", folderPath: repoA }],
          workers: [
            {
              taskKey: "w1",
              title: "W1",
              prompt: "p1",
              executionCwd: repoA,
              tool: "claudecode-cli",
              dependsOn: ["w2"],
              configuredCommand: cliShim,
            },
            {
              taskKey: "w2",
              title: "W2",
              prompt: "p2",
              executionCwd: repoA,
              tool: "claudecode-cli",
              dependsOn: ["w1"],
              configuredCommand: cliShim,
            },
          ],
        }),
      /存在循环/,
    );

    // 2. Same-repo write lock (a1 & a2 in edit mode on repo-a) + read-only plan on repo-a + cross-repo b1 on repo-b + downstream b2 depends on a1
    const started = await manager.createAndStartBatch({
      workspaceId: "ws-1",
      workspaceSlug: "orch",
      workspaceDirectory: wsDir,
      title: "多仓并行与写锁验证",
      repoTargets: [
        { repositoryId: "ra", alias: "repo-a", folderPath: repoA },
        { repositoryId: "rb", alias: "repo-b", folderPath: repoB },
      ],
      workers: [
        {
          taskKey: "a1",
          role: "A写1",
          title: "修改 repo-a 第一步",
          prompt: "编辑 repo-a",
          repositoryId: "ra",
          repositoryAlias: "repo-a",
          executionCwd: repoA,
          tool: "claudecode-cli",
          permissionMode: "edit",
          configuredCommand: cliShim,
        },
        {
          taskKey: "a2",
          role: "A写2",
          title: "修改 repo-a 第二步",
          prompt: "等待同仓写锁后再改 repo-a",
          repositoryId: "ra",
          repositoryAlias: "repo-a",
          executionCwd: repoA,
          tool: "claudecode-cli",
          permissionMode: "edit",
          configuredCommand: cliShim,
        },
        {
          taskKey: "a_plan",
          role: "A只读",
          title: "只读分析 repo-a",
          prompt: "plan 只读不抢写锁",
          repositoryId: "ra",
          repositoryAlias: "repo-a",
          executionCwd: repoA,
          tool: "claudecode-cli",
          permissionMode: "plan",
          configuredCommand: cliShim,
        },
        {
          taskKey: "b1",
          role: "B并行",
          title: "并行修改 repo-b",
          prompt: "与 repo-a 并行修改",
          repositoryId: "rb",
          repositoryAlias: "repo-b",
          executionCwd: repoB,
          tool: "claudecode-cli",
          permissionMode: "edit",
          configuredCommand: cliShim,
        },
        {
          taskKey: "b2",
          role: "B下游",
          title: "依赖 a1 完工后接力",
          prompt: "基于 a1 产出联调",
          repositoryId: "rb",
          repositoryAlias: "repo-b",
          executionCwd: repoB,
          tool: "claudecode-cli",
          permissionMode: "edit",
          dependsOn: ["a1"],
          configuredCommand: cliShim,
        },
      ],
    });

    const finished = await waitForBatch(manager, started.batchId, (b) => b.status === "completed");
    assert.equal(finished.workers.length, 5);
    assert.ok(finished.workers.every((w) => w.status === "succeeded"));

    const events = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const idOf = (key) => finished.workers.find((w) => w.taskKey === key).dispatchId;
    const startOf = (key) => events.find((e) => e.event === "start" && e.dispatchId === idOf(key));
    const endOf = (key) => events.find((e) => e.event === "end" && e.dispatchId === idOf(key));

    // Same-repo write lock: a1 and a2 must NOT overlap!
    const a1End = endOf("a1").t;
    const a2Start = startOf("a2").t;
    const a2End = endOf("a2").t;
    const a1Start = startOf("a1").t;
    assert.ok(a2Start >= a1End - 5 || a1Start >= a2End - 5, "同仓写锁必须串行执行 a1 与 a2");

    // Cross-repo / plan concurrency: a_plan or b1 overlaps with a1
    assert.ok(startOf("a_plan").t < endOf("a1").t, "只读 plan 模式应在 repo-a 写锁期间并发运行");

    // DAG dependency: b2 must start AFTER a1 ends and receive upstream brief containing a1 output
    assert.ok(startOf("b2").t >= a1End - 5, "b2 必须在依赖 a1 完成后才启动");
    assert.equal(startOf("b2").hasBriefArg, true, "下游 b2 CLI 启动参数应传入 .cwm 任务简报路径");

    // Upstream brief persisted inside .cwm/dispatches/ and embeds upstream a1 summary
    const b2Worker = finished.workers.find((w) => w.taskKey === "b2");
    assert.ok(b2Worker?.briefPath && fs.existsSync(b2Worker.briefPath));
    const b2BriefText = fs.readFileSync(b2Worker.briefPath, "utf8");
    assert.match(b2BriefText, /上游前置任务产出|修改 repo-a 第一步/);
    const dispatchBriefDir = path.join(wsDir, ".cwm", "dispatches");
    assert.ok(fs.existsSync(dispatchBriefDir));
    assert.ok(fs.readdirSync(dispatchBriefDir).length >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("回环 MCP 对讲机协议、Decision Gate 阻塞挂起与唤醒、自动验收打回重跑上限及重启自愈", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-orch-mcp-"));
  const home = path.join(tmp, "home");
  const wsDir = path.join(tmp, "cw-mcp");
  const repoA = path.join(wsDir, "repo-a");

  try {
    fs.mkdirSync(home, { recursive: true });
    initSimpleRepo(repoA, "app.ts");

    // 1. Loopback & token verification helpers
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
    assert.equal(isLoopbackAddress("::1"), true);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackAddress("192.168.1.10"), false);
    assert.equal(verifyCallbackToken("tok-123", "Bearer tok-123"), true);
    assert.equal(verifyCallbackToken("tok-123", "Bearer wrong"), false);

    // 2. Auto-review changes_requested -> --resume retry capped at maxRetriesPerWorker=1 -> approved
    const cliShim = writeFakeCliShim(
      tmp,
      "fake-retry",
      `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const isResume = args.includes("--resume");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "system", subtype: "init", session_id: "retry-sess-1", model: "fake-sonnet" });
await new Promise((r) => setTimeout(r, 150));
fs.appendFileSync(path.join(process.cwd(), "app.ts"), isResume ? "// fixed retry\\n" : "// first try\\n");
emit({ type: "result", subtype: "success", is_error: false, session_id: "retry-sess-1", result: isResume ? "第二轮修补完成" : "第一轮完成" });
      `,
    );

    let reviewCalls = 0;
    const cliRunner = new ManagedCliRunner();
    const manager = new OrchestrationManager({
      home,
      cliRunner,
      getLoopbackOrigin: () => "http://127.0.0.1:4317",
      reviewWorker: async ({ worker }) => {
        reviewCalls += 1;
        if (worker.attempt === 1) {
          return {
            verdict: "changes_requested",
            feedback: "请补齐边界处理",
            missingItems: ["补齐空值校验"],
          };
        }
        return { verdict: "approved", feedback: "验收通过" };
      },
    });

    const batch = await manager.createAndStartBatch({
      workspaceId: "ws-2",
      workspaceSlug: "mcp",
      workspaceDirectory: wsDir,
      title: "自动验收与对讲机测试",
      autoReviewPolicy: { enabled: true, maxRetriesPerWorker: 1 },
      repoTargets: [{ repositoryId: "ra", alias: "repo-a", folderPath: repoA }],
      workers: [
        {
          taskKey: "w1",
          role: "主实现",
          title: "实现 app.ts 改造",
          prompt: "实现并自测",
          repositoryId: "ra",
          repositoryAlias: "repo-a",
          executionCwd: repoA,
          tool: "claudecode-cli",
          permissionMode: "edit",
          configuredCommand: cliShim,
        },
      ],
    });

    // Grab live worker callback token via disk batch record (public batch redacts token)
    assert.equal("callbackToken" in batch.workers[0], false, "公开视图不得泄露 callbackToken");
    const diskBatch = loadAllDiskBatches(home).find((b) => b.batchId === batch.batchId);
    assert.ok(diskBatch?.workers[0]?.callbackToken);
    const dispatchId = diskBatch.workers[0].dispatchId;
    const token = diskBatch.workers[0].callbackToken;
    const handlers = manager.resolveCallbackHandlers(dispatchId, `Bearer ${token}`);
    assert.ok(handlers);

    // Exercise MCP initialize + tools/list + cwm_report_plan + cwm_ask_supervisor + answerDecision + cwm_worker_done
    const initRes = await handleOrchestrationMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      handlers,
    );
    assert.equal(initRes.statusCode, 200);
    const listRes = await handleOrchestrationMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      handlers,
    );
    assert.equal(listRes.body.result.tools.length, 3);

    const planRes = await handleOrchestrationMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "cwm_report_plan",
          arguments: { title: "实时子计划", markdown: "# 子计划\n改 `repo-a:app.ts`" },
        },
      },
      handlers,
    );
    assert.equal(planRes.body.result.isError, false);

    // Trigger Decision Gate and answer asynchronously
    const askPromise = handleOrchestrationMcpRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "cwm_ask_supervisor",
          arguments: {
            question: "是否需要保留旧字段兼容？",
            options: ["保留兼容", "直接移除"],
            recommended_option: "保留兼容",
            wait_for_answer: true,
          },
        },
      },
      handlers,
    );
    const waitingBatch = await waitForBatch(manager, batch.batchId, (b) =>
      b.decisions.some((d) => d.status === "pending"),
    );
    const pendingDec = waitingBatch.decisions.find((d) => d.status === "pending");
    manager.answerDecision(pendingDec.decisionId, "保留兼容", "user");
    const askRes = await askPromise;
    assert.match(askRes.body.result.content[0].text, /保留兼容/);

    const doneRes = await handleOrchestrationMcpRequest(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "cwm_worker_done",
          arguments: {
            summary: "已完成 app.ts 改动",
            verification_command: "npm test",
            verification_passed: true,
          },
        },
      },
      handlers,
    );
    assert.equal(doneRes.body.result.isError, false);

    // Wait for auto-review + 1 retry + second review approval
    const finalBatch = await waitForBatch(manager, batch.batchId, (b) => b.status === "completed");
    assert.equal(reviewCalls, 2, "第一轮打回、第二轮验收通过，共 2 次评审");
    assert.equal(finalBatch.workers[0].attempt, 2);
    assert.equal(finalBatch.workers[0].reviewHistory.length, 2);
    assert.equal(finalBatch.workers[0].reviewHistory[0].verdict, "changes_requested");
    assert.equal(finalBatch.workers[0].reviewHistory[1].verdict, "approved");
    assert.equal(finalBatch.workers[0].reportedPlans.length, 1);

    // 3. Stale batch restart self-healing
    const staleRecord = {
      ...diskBatch,
      batchId: "batch-stale-crash",
      status: "running",
      workers: [
        {
          ...diskBatch.workers[0],
          status: "running",
        },
      ],
      decisions: [
        {
          decisionId: "dec-stale",
          batchId: "batch-stale-crash",
          dispatchId,
          workerRole: "主实现",
          workerTitle: "实现",
          tool: "claudecode-cli",
          question: "挂起中",
          status: "pending",
          createdAt: new Date().toISOString(),
        },
      ],
    };
    saveBatchRecord(home, staleRecord);
    const healed = healStaleBatchOnLoad(staleRecord, false);
    assert.equal(healed.mutated, true);
    assert.equal(healed.batch.status, "partial_failed");
    assert.equal(healed.batch.workers[0].status, "failed");
    assert.equal(healed.batch.decisions[0].status, "cancelled");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
