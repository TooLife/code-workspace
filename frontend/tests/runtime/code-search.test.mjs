import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  EvidenceLedger,
  findContractsAcrossRepos,
  findFilesAcrossRepos,
  locateSearchableRepos,
  readCodeSlice,
  runAgentLoop,
  searchCodeAcrossRepos,
  serializeLoopToolOutput,
} from "../../client/runtime/index.ts";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createGitRepo(baseDir, name, files) {
  const dir = path.join(baseDir, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "production"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

test("searchCodeAcrossRepos supports Chinese/regex grep, ref lookup without checkout, and non-Git fallback", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-code-search-rt-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const goodsDir = createGitRepo(tmp, "supply-goods-ms", {
    "src/main/java/com/erp/PrepackController.java": [
      "package com.erp;",
      "// 预包装商品管理接口",
      "@RestController",
      '@RequestMapping("/api/prepack")',
      "public class PrepackController {",
      '  @PostMapping("/create")',
      "  public void createPrepack() {",
      '    rocketMQTemplate.syncSend("GOODS_PREPACK_SYNC", payload);',
      "  }",
      "}",
    ].join("\n"),
    "src/main/resources/mapper/PrepackMapper.xml": [
      "<mapper>",
      '  <insert id="save">INSERT INTO bas_goods_prepack (id, goods_type) VALUES (#{id}, 3)</insert>',
      "</mapper>",
    ].join("\n"),
  });

  // Switch to a feature branch and modify the file so HEAD differs from production
  git(goodsDir, ["checkout", "-b", "feat/v2"]);
  fs.writeFileSync(
    path.join(goodsDir, "src/main/java/com/erp/PrepackController.java"),
    [
      "package com.erp;",
      "// 预包装商品 v2 改造",
      '@PostMapping("/create-v2")',
      "public class PrepackController {",
      '  rocketMQTemplate.syncSend("GOODS_PREPACK_SYNC_V2", payload);',
      "}",
    ].join("\n"),
    "utf8",
  );
  git(goodsDir, ["add", "."]);
  git(goodsDir, ["commit", "-m", "v2 update"]);

  // Non-Git repository directory to verify pure Node fallback
  const nonGitDir = path.join(tmp, "erp-web");
  fs.mkdirSync(path.join(nonGitDir, "src/api"), { recursive: true });
  fs.mkdirSync(path.join(nonGitDir, "node_modules/pkg"), { recursive: true });
  fs.writeFileSync(
    path.join(nonGitDir, "src/api/prepack.ts"),
    'export const createPrepack = () => axios.post("/api/prepack/create");\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(nonGitDir, "node_modules/pkg/ignored.ts"),
    'export const ignoredPrepack = "prepack";\n',
    "utf8",
  );

  const located = await locateSearchableRepos({
    repositories: [
      { id: "r1", alias: "supply-goods-ms", commitCompareBranch: "production" },
      { id: "r2", alias: "erp-web", commitCompareBranch: "main" },
      { id: "r3", alias: "pos-ms", commitCompareBranch: "production" },
    ],
    repositoryPaths: { r1: goodsDir, r2: nonGitDir },
    localRoot: tmp,
  });

  assert.equal(located.readyRepos.length, 2);
  assert.equal(located.missingRepos.length, 1);
  assert.equal(located.missingRepos[0].alias, "pos-ms");

  // Search current working tree across both Git and non-Git repos
  const res = await searchCodeAcrossRepos(located.readyRepos, {
    query: "预包装|prepack",
    contextLines: 1,
  });
  assert.ok(res.matches.some((m) => m.repo === "supply-goods-ms" && m.text.includes("v2")));
  assert.ok(res.matches.some((m) => m.repo === "erp-web" && m.path === "src/api/prepack.ts"));
  assert.ok(
    !res.matches.some((m) => m.path.includes("node_modules")),
    "non-Git fallback must skip node_modules",
  );
  assert.deepEqual(res.fallbackRepos, ["erp-web"]);

  // Search production ref without changing current working tree branch
  const prodRes = await searchCodeAcrossRepos(located.readyRepos, {
    query: "GOODS_PREPACK_SYNC",
    repos: ["supply-goods-ms"],
    ref: "production",
  });
  assert.equal(prodRes.matches.length, 1);
  assert.match(prodRes.matches[0].text, /GOODS_PREPACK_SYNC"/);
  assert.equal(git(goodsDir, ["rev-parse", "--abbrev-ref", "HEAD"]), "feat/v2");

  // Contract extraction across repos (HTTP / MQ / DB)
  const contracts = await findContractsAcrossRepos(located.readyRepos, {
    query: "prepack",
    kind: "all",
  });
  assert.ok(contracts.items.some((c) => c.kind === "http" && c.direction === "provider"));
  assert.ok(contracts.items.some((c) => c.kind === "http" && c.direction === "consumer"));
  assert.ok(contracts.items.some((c) => c.kind === "mq" && c.direction === "provider"));
  assert.ok(contracts.items.some((c) => c.kind === "db" && c.target === "bas_goods_prepack"));

  // File discovery across repos
  const files = await findFilesAcrossRepos(located.readyRepos, {
    query: "prepack",
    extensions: [".java", ".ts"],
  });
  assert.equal(files.files.length, 2);
});

test("readCodeSlice enforces line slicing, ref reading, binary guard, and traversal protection", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-code-slice-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outsideFile = path.join(tmp, "secret.txt");
  fs.writeFileSync(outsideFile, "TOP_SECRET", "utf8");

  const repoDir = createGitRepo(tmp, "wms-ms", {
    "src/WmsService.java": Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"),
    "assets/logo.bin": "not-used",
  });
  fs.writeFileSync(path.join(repoDir, "assets/raw.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  fs.symlinkSync(outsideFile, path.join(repoDir, "src/escape.txt"));

  const { readyRepos } = await locateSearchableRepos({
    repositories: [{ id: "r-wms", alias: "wms-ms" }],
    repositoryPaths: { "r-wms": repoDir },
    localRoot: tmp,
  });
  const repo = readyRepos[0];

  const slice = await readCodeSlice(repo, {
    path: "src/WmsService.java",
    startLine: 5,
    endLine: 10,
  });
  assert.equal(slice.startLine, 5);
  assert.equal(slice.endLine, 10);
  assert.equal(slice.totalLines, 30);
  assert.equal(slice.hasMore, true);
  assert.match(slice.content, /^L5: line 5/m);
  assert.match(slice.content, /^L10: line 10/m);

  await assert.rejects(() => readCodeSlice(repo, { path: "../secret.txt" }), /上级目录跳转/);
  await assert.rejects(() => readCodeSlice(repo, { path: "src/escape.txt" }), /符号链接越界/);
  await assert.rejects(() => readCodeSlice(repo, { path: "assets/raw.dat" }), /二进制/);
});

test("EvidenceLedger merges sub-agent records and catches fabricated or unread citations", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-evidence-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = createGitRepo(tmp, "wms-ms", {
    "src/Consumer.java": "class Consumer {}\n",
    "src/Unread.java": "class Unread {}\n",
  });
  const { readyRepos } = await locateSearchableRepos({
    repositories: [{ id: "r1", alias: "wms-ms" }],
    repositoryPaths: { r1: repoDir },
    localRoot: tmp,
  });

  const mainLedger = new EvidenceLedger();
  const workerLedger = new EvidenceLedger();
  workerLedger.record({
    repo: "wms-ms",
    path: "src/Consumer.java",
    lineStart: 1,
    lineEnd: 1,
    source: "slice",
  });
  mainLedger.merge(workerLedger);

  const md = [
    "已读取 `wms-ms:src/Consumer.java:L1-L1`",
    "未读取但存在 `wms-ms:src/Unread.java:L1-L2`",
    "完全编造 `wms-ms:src/Ghost.java:L10-L20`",
  ].join("\n");

  const report = mainLedger.verifyMarkdownCitations(md, readyRepos);
  assert.equal(report.totalRefsChecked, 3);
  assert.equal(report.verifiedCount, 1);
  assert.equal(report.unverifiedRefs.length, 2);
  assert.ok(
    report.unverifiedRefs.some(
      (item) => item.path === "src/Unread.java" && /未实际读取/.test(item.reason),
    ),
  );
  assert.ok(
    report.unverifiedRefs.some(
      (item) => item.path === "src/Ghost.java" && /不存在/.test(item.reason),
    ),
  );
});

test("P-01: agent-loop wraps oversized tool outputs into valid JSON instead of slicing raw strings", async (t) => {
  const huge = { payload: "A".repeat(25_000) };
  const serialized = serializeLoopToolOutput(huge, 4_000);
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.truncated, true);
  assert.ok(parsed.original_chars > 25_000);
  assert.match(parsed.hint, /截断/);

  const capturedToolMessages = [];
  let callCount = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    callCount += 1;
    const reqBody = JSON.parse(String(init?.body || "{}"));
    for (const msg of reqBody.messages || []) {
      if (msg.role === "tool") capturedToolMessages.push(msg.content);
    }
    if (callCount === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [{ id: "tc-1", function: { name: "big_tool", arguments: "{}" } }],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "done" } }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });

  const outcome = await runAgentLoop({
    settings: { baseUrl: "https://llm.example.com/v1", model: "demo", apiKey: "sk-test" },
    system: "sys",
    user: "run",
    tools: [
      {
        name: "big_tool",
        description: "returns oversized output",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: "X".repeat(30_000) }),
      },
    ],
    budget: { tokens: 0, deadline: Date.now() + 30_000, toolRounds: 0 },
    trace: () => undefined,
  });

  assert.equal(outcome.content, "done");
  assert.equal(capturedToolMessages.length, 1);
  const toolPayload = JSON.parse(capturedToolMessages[0]);
  assert.equal(toolPayload.truncated, true);
  assert.ok(toolPayload.original_chars > 30_000);
});

test("agent-loop performs a tool-free final synthesis when maxTokens is reached after tool calls", async (t) => {
  const seenRequests = [];
  let step = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    step += 1;
    const reqBody = JSON.parse(String(init?.body || "{}"));
    seenRequests.push(reqBody);
    if (step === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [{ id: "tc-read", function: { name: "read_sample", arguments: "{}" } }],
              },
            },
          ],
          usage: { prompt_tokens: 900, completion_tokens: 200 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"summary":"基于真实源码收口成功"}' } }],
        usage: { prompt_tokens: 1100, completion_tokens: 50 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });

  const outcome = await runAgentLoop({
    settings: { baseUrl: "https://llm.example.com/v1", model: "demo", apiKey: "sk-test" },
    system: "sys",
    user: "analyze",
    tools: [
      {
        name: "read_sample",
        description: "read sample file",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ path: "src/Prepack.java", content: "L1: class Prepack {}" }),
      },
    ],
    budget: { tokens: 0, deadline: Date.now() + 30_000, toolRounds: 0, maxTokens: 1_000 },
    trace: () => undefined,
  });

  assert.equal(outcome.stop, "tokens");
  assert.match(outcome.content, /基于真实源码收口成功/);
  assert.equal(seenRequests.length, 2, "触达 maxTokens 后应给模型 1 次无工具收口机会");
  assert.equal(seenRequests[1].tools, undefined, "收口请求不得再携带 tools");
  assert.ok(
    seenRequests[1].messages.some(
      (m) => m.role === "tool" && String(m.content).includes("src/Prepack.java"),
    ),
    "收口请求必须保留已读到的真实工具结果历史",
  );
});

test("agent-loop never returns tool-call preamble as final output on timeout/reserve and runs synthesis", async (t) => {
  const seenRequests = [];
  let step = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    step += 1;
    const reqBody = JSON.parse(String(init?.body || "{}"));
    seenRequests.push(reqBody);
    if (step === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "发起第一波分析，稍后汇总：",
                tool_calls: [{ id: "tc-1", function: { name: "analyze_batch", arguments: "{}" } }],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 30 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "### 1. 建品入口\n已基于全部四仓证据合成最终报告。" } }],
        usage: { prompt_tokens: 200, completion_tokens: 40 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });

  const largeBatchResult = {
    results: Array.from({ length: 4 }, (_, i) => ({
      repo: `repo-${i + 1}`,
      summary: "S".repeat(3_500),
    })),
  };

  const outcome = await runAgentLoop({
    settings: { baseUrl: "https://llm.example.com/v1", model: "demo", apiKey: "sk-test" },
    system: "sys",
    user: "analyze",
    tools: [
      {
        name: "analyze_batch",
        description: "batch",
        parameters: { type: "object", properties: {} },
        maxOutputChars: 28_000,
        execute: async () => largeBatchResult,
      },
    ],
    // Set reserveMs larger than remaining deadline so round 2 enters graceful timeout synthesis
    budget: {
      tokens: 0,
      deadline: Date.now() + 10_000,
      reserveMs: 15_000,
      toolRounds: 0,
    },
    trace: () => undefined,
  });

  assert.equal(outcome.stop, "timeout");
  assert.match(outcome.content, /已基于全部四仓证据合成最终报告/);
  assert.equal(
    outcome.content.includes("发起第一波分析"),
    false,
    "不得把 tool_call 过场话当成最终输出",
  );
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[1].tools, undefined);
  const toolMsg = seenRequests[1].messages.find((m) => m.role === "tool");
  const parsedTool = JSON.parse(toolMsg.content);
  assert.equal(parsedTool.truncated, undefined, "高上限聚合工具结果(14KB)不应被 10KB 默认上限截断");
  assert.equal(parsedTool.results.length, 4);
});

test("EvidenceLedger distinguishes abbreviated paths of observed files from fabricated files", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-evidence-abbr-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = createGitRepo(tmp, "supply-goods-ms", {
    "ms-service/src/main/java/com/pagoda/sgoods/controller/BasGoodsController.java":
      "public class BasGoodsController {}\n",
  });
  const { readyRepos } = await locateSearchableRepos({
    repositories: [{ id: "r1", alias: "supply-goods-ms" }],
    repositoryPaths: { r1: repoDir },
    localRoot: tmp,
  });

  const ledger = new EvidenceLedger();
  ledger.record({
    repo: "supply-goods-ms",
    path: "ms-service/src/main/java/com/pagoda/sgoods/controller/BasGoodsController.java",
    lineStart: 1,
    lineEnd: 1,
    source: "slice",
  });

  const md = [
    "缩写实读坐标：`supply-goods-ms:ms-service/.../controller/BasGoodsController.java:L1-L1`",
    "缩写未读假坐标：`supply-goods-ms:ms-service/.../NotExist.java:L1`",
    "完整假坐标：`supply-goods-ms:ms-service/src/Fake.java:L1`",
  ].join("\n");

  const report = ledger.verifyMarkdownCitations(md, readyRepos);
  assert.equal(report.abbreviatedRefs?.length, 1, "已实读文件的缩写路径应归入 abbreviatedRefs");
  assert.equal(
    report.abbreviatedRefs?.[0]?.resolvedPath,
    "ms-service/src/main/java/com/pagoda/sgoods/controller/BasGoodsController.java",
  );
  assert.equal(
    report.unverifiedRefs.length,
    2,
    "未匹配到实读文件的缩写和假路径应归入 unverifiedRefs",
  );
});

test("agent-loop marks reserveMs synthesis as graceful and streams onContentDelta without leaking preamble", async (t) => {
  const deltas = [];
  let callIndex = 0;
  t.mock.method(globalThis, "fetch", async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "发起第一波检索：",
                tool_calls: [{ id: "tc-1", function: { name: "noop_tool", arguments: "{}" } }],
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    const encoder = new TextEncoder();
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "## 1. 全链路总览\n" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "流式正文内容" } }], usage: { prompt_tokens: 80, completion_tokens: 20 } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  });

  const outcome = await runAgentLoop({
    settings: { baseUrl: "https://llm.example.com/v1", model: "demo", apiKey: "sk-test" },
    system: "sys",
    user: "analyze",
    tools: [
      {
        name: "noop_tool",
        description: "noop",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ ok: true }),
      },
    ],
    budget: {
      tokens: 0,
      deadline: Date.now() + 10_000,
      reserveMs: 15_000,
      toolRounds: 0,
    },
    trace: () => undefined,
    onContentDelta: (delta) => deltas.push(delta),
  });

  assert.equal(outcome.stop, "timeout");
  assert.equal(outcome.graceful, true, "reserveMs 主动收口成功应标记 graceful=true");
  assert.equal(deltas.join(""), "## 1. 全链路总览\n流式正文内容");
  assert.equal(deltas.join("").includes("发起第一波"), false);
});

test("locateSearchableRepos 自动刷新源仓 origin/<compareBranch> 并默认直读最新远端基线，Workspace 挂载仍读本地工作树", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-origin-baseline-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. 建一个本地 bare 远端 origin，先推初始提交
  const remoteBare = path.join(tmp, "remote.git");
  fs.mkdirSync(remoteBare, { recursive: true });
  git(remoteBare, ["init", "--bare", "-b", "production"]);

  const seedDir = createGitRepo(tmp, "seed", {
    "src/LegacyService.java": "public class LegacyService {}\n",
  });
  git(seedDir, ["remote", "add", "origin", remoteBare]);
  git(seedDir, ["push", "-u", "origin", "production"]);

  // 2. 克隆出源仓目录（模拟 CWM .cwm 缓存源仓停在旧 HEAD）
  const sourceClone = path.join(tmp, "source-clone");
  git(tmp, ["clone", remoteBare, sourceClone]);
  const oldHead = git(sourceClone, ["rev-parse", "--short=7", "HEAD"]);

  // 3. 远端 production 新增新功能文件（源仓工作树未 pull，仍停在 oldHead）
  fs.mkdirSync(path.join(seedDir, "src/audit"), { recursive: true });
  fs.writeFileSync(
    path.join(seedDir, "src/audit/SaleGoodsRequestAuditService.java"),
    [
      "package com.erp.audit;",
      "@RestController",
      '@RequestMapping("/api/sale-request")',
      "public class SaleGoodsRequestAuditService {",
      '  @PostMapping("/approve")',
      "  public void approve() {}",
      "}",
    ].join("\n"),
    "utf8",
  );
  git(seedDir, ["add", "."]);
  git(seedDir, ["commit", "-m", "feat: 新增销售品新品准入审核"]);
  git(seedDir, ["push", "origin", "production"]);
  const newOriginSha = git(seedDir, ["rev-parse", "--short=7", "HEAD"]);
  assert.notEqual(oldHead, newOriginSha);

  // 4. 源仓模式：自动 fetch 并以 origin/production 为 defaultRef，无需改动源仓工作树
  const locatedSource = await locateSearchableRepos({
    repositories: [{ id: "repo-sg", alias: "supply-goods-ms", commitCompareBranch: "production" }],
    repositoryPaths: { "repo-sg": sourceClone },
    localRoot: tmp,
    refreshOrigin: true,
  });
  assert.equal(locatedSource.readyRepos.length, 1);
  const repo = locatedSource.readyRepos[0];
  assert.equal(repo.source, "repository");
  assert.equal(repo.defaultRef, "origin/production");
  assert.equal(repo.branch, "origin/production");
  assert.equal(repo.headSha, newOriginSha);
  assert.equal(
    git(sourceClone, ["rev-parse", "--short=7", "HEAD"]),
    oldHead,
    "只读检索不得修改源仓本地工作树 HEAD",
  );

  // findFiles / searchCode / findContracts / readCodeSlice 全都能读到仅存在于 origin/production 的新文件
  const files = await findFilesAcrossRepos(locatedSource.readyRepos, {
    query: "SaleGoodsRequest",
  });
  assert.deepEqual(files.files, [
    { repo: "supply-goods-ms", path: "src/audit/SaleGoodsRequestAuditService.java" },
  ]);

  const grepRes = await searchCodeAcrossRepos(locatedSource.readyRepos, {
    query: "/api/sale-request",
  });
  assert.equal(grepRes.matches.length, 1);
  assert.equal(grepRes.matches[0].path, "src/audit/SaleGoodsRequestAuditService.java");

  const contractRes = await findContractsAcrossRepos(locatedSource.readyRepos, {
    query: "/api/sale-request",
    kind: "http",
  });
  assert.ok(contractRes.items.some((item) => item.target.includes("/api/sale-request")));

  const sliceRes = await readCodeSlice(repo, {
    path: "src/audit/SaleGoodsRequestAuditService.java",
    startLine: 1,
    endLine: 6,
  });
  assert.equal(sliceRes.ref, "origin/production");
  assert.match(sliceRes.content, /SaleGoodsRequestAuditService/);

  // EvidenceLedger 对仅存在于 origin/production 的未读文件应提示「未实际读取」而非「不存在」
  const emptyLedger = new EvidenceLedger();
  const verify = emptyLedger.verifyMarkdownCitations(
    "`supply-goods-ms:src/audit/SaleGoodsRequestAuditService.java:L1-L4`",
    locatedSource.readyRepos,
  );
  assert.equal(verify.unverifiedRefs.length, 1);
  assert.match(verify.unverifiedRefs[0].reason, /本次检索未实际读取/);

  // 5. Workspace 挂载模式：仍读取本地分支工作树，不切回 origin/production
  const wsDir = path.join(tmp, "ws-mount");
  git(tmp, ["clone", remoteBare, wsDir]);
  fs.writeFileSync(
    path.join(wsDir, "src/LegacyService.java"),
    "public class LegacyService { /* WORKTREE_LOCAL_EDIT */ }\n",
    "utf8",
  );
  const locatedWs = await locateSearchableRepos({
    repositories: [{ id: "repo-sg", alias: "supply-goods-ms", commitCompareBranch: "production" }],
    repositoryPaths: { "repo-sg": sourceClone },
    localRoot: tmp,
    workspaceMounts: [
      { repositoryId: "repo-sg", alias: "supply-goods-ms", directory: wsDir, branch: "feat/local" },
    ],
    refreshOrigin: true,
  });
  assert.equal(locatedWs.readyRepos[0].source, "workspace");
  assert.equal(locatedWs.readyRepos[0].defaultRef, undefined);
  const wsGrep = await searchCodeAcrossRepos(locatedWs.readyRepos, {
    query: "WORKTREE_LOCAL_EDIT",
  });
  assert.equal(wsGrep.matches.length, 1);
});
