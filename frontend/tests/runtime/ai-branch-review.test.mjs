import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acceptFindings,
  parseBranchReview,
  runBranchReview,
  stagingCoverage,
  stagingCoverageText,
} from "../../client/skills/builtin/branch-review/skill.ts";
import {
  MAX_TOOL_FAILURES,
  MAX_TOOL_ROUNDS,
  runAgentLoop,
} from "../../client/runtime/ai/agent-loop.ts";
import { createReviewTools } from "../../client/skills/shared-tools/review-tools.ts";
import { openTrace } from "../../client/runtime/ai/trace.ts";
import {
  isScriptCandidatePath,
  MAX_SCRIPT_DIFF_CHARS,
  mergeScriptCandidates,
  scriptChangesText,
  splitScriptChangesOutput,
} from "../../client/runtime/reviews/script-changes.ts";

const settings = { baseUrl: "https://gateway.example.com/v1", model: "demo", apiKey: "sk-test" };

function jsonResponse(message) {
  return new Response(
    JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

test("a finding that cites an unknown sha is dropped", () => {
  const findings = acceptFindings(
    {
      findings: [
        {
          repository: "app",
          branch: "topic",
          kind: "risk",
          severity: "high",
          message: "编造",
          evidence: { shas: ["deadbee"] },
        },
        {
          repository: "app",
          branch: "topic",
          kind: "risk",
          severity: "low",
          message: "真实",
          evidence: { shas: ["abc1234"] },
        },
      ],
    },
    new Set(["abc1234"]),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0].message, "真实");
});

test("a non-JSON model response keeps the failure text and a short excerpt", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => jsonResponse({ content: "这不是 JSON 结果" }));
  const result = await runBranchReview({
    settings,
    input: {
      versionName: "V1",
      production: "production",
      staging: "staging",
      repositories: [{ id: "repo", alias: "app", branches: [], nonVersionEntries: [] }],
    },
    tools: [],
    allowed: new Set(),
    traceFile: path.join(dir, "ai-trace.jsonl"),
    secretPaths: [],
  });
  assert.equal(result.status, "failed");
  assert.match(result.error, /不是 JSON/);
  assert.match(result.error, /这不是 JSON 结果/);
});

test("review tools accept an alias and list production..branch commits", async () => {
  const seen = [];
  const tools = createReviewTools({
    git: async (_cwd, args) => {
      seen.push(args.join(" "));
      if (args[0] === "rev-list") return "abc1234\n";
      return "";
    },
    cloneDir: (id) => {
      if (id !== "repo-id") throw new Error("repository 不在本次审查中");
      return "/tmp/review";
    },
    branches: (id) => (id === "repo-id" ? ["production", "staging", "main"] : []),
    aliases: { "ms-dayhandle": "repo-id" },
  });
  const list = tools.find((tool) => tool.name === "list_range_commits");
  const listed = await list.execute({
    repository: "ms-dayhandle",
    base: "origin/production",
    head: "main",
  });
  assert.equal(Array.isArray(listed), true);
  assert.match(seen[0], /refs\/remotes\/origin\/production\.\.refs\/remotes\/origin\/main/);
});

test("review tools reject repository, branch, and sha outside the snapshot", async () => {
  const tools = createReviewTools({
    git: async () => {
      throw new Error("git should not be reached for an invalid sha");
    },
    cloneDir: (id) => {
      if (id !== "repo") throw new Error("repository 不在本次审查中");
      return "/tmp/review";
    },
    branches: (id) => (id === "repo" ? ["main"] : []),
  });
  const list = tools.find((tool) => tool.name === "list_range_commits");
  const show = tools.find((tool) => tool.name === "show_commit_meta");
  await assert.rejects(
    () => list.execute({ repository: "other", base: "main", head: "main" }),
    /repository 不在本次审查中/,
  );
  await assert.rejects(
    () => list.execute({ repository: "repo", base: "elsewhere", head: "main" }),
    /branch/,
  );
  await assert.rejects(() => show.execute({ repository: "repo", sha: "../HEAD" }), /sha 无效/);
  await assert.rejects(
    () => show.execute({ repository: "repo", sha: "abc1234" }),
    /sha 不在本次审查的仓库中/,
  );
});

test("the agent loop stops once 20 tool rounds have run", async (t) => {
  let executions = 0;
  t.mock.method(globalThis, "fetch", async () =>
    jsonResponse({
      content: "",
      tool_calls: [
        {
          id: "call-" + executions,
          type: "function",
          function: { name: "list_commits", arguments: "{}" },
        },
      ],
    }),
  );
  const outcome = await runAgentLoop({
    settings,
    system: "只输出 JSON",
    user: "审查",
    tools: [
      {
        name: "list_commits",
        description: "列出提交",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          executions += 1;
          return [];
        },
      },
    ],
    budget: { tokens: 0, deadline: Date.now() + 300_000, toolRounds: 0 },
    trace: () => {},
  });
  assert.equal(outcome.stop, "rounds");
  assert.equal(executions, MAX_TOOL_ROUNDS);
});

test("a new trace replaces the previous review", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-trace-"));
  const file = path.join(dir, "ai-trace.jsonl");
  const first = openTrace(file, []);
  first.write({ type: "error", message: "上一轮" });
  first.write({ type: "error", message: "同一轮" });
  const next = openTrace(file, []);
  next.write({ type: "error", message: "最新一轮" });
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /最新一轮/);
  assert.equal(JSON.parse(lines[0]).seq, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("trace files redact local directories", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-trace-"));
  const secret = path.join(dir, "state");
  const file = path.join(dir, "ai-trace.jsonl");
  const trace = openTrace(file, [secret]);
  trace.write({
    type: "error",
    message: "失败于 " + secret + "/reviews",
  });
  const text = fs.readFileSync(file, "utf8");
  assert.equal(text.includes(secret), false);
  assert.match(text, /\[本机目录\]/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("staging coverage reports included branches and extra commits", () => {
  const rows = stagingCoverage({
    results: [
      {
        alias: "ms-dayhandle",
        branches: [
          { name: "prod_a", expectedCommits: ["aaa"], missingCommits: [] },
          { name: "prod_b", expectedCommits: ["bbb"], missingCommits: ["bbb"] },
          { name: "prod_c", unresolved: "远端分支不存在" },
        ],
        nonVersionEntries: [
          {
            sha: "d1ba1b0f0d799fd0dbb5a1cb5bb70b7d625c6637",
            commitDetails: [
              {
                sha: "d1ba1b0f0d799fd0dbb5a1cb5bb70b7d625c6637",
                shortSha: "d1ba1b0",
                subject: "统一小票创建与修复接口的失败状态码",
              },
            ],
          },
        ],
      },
    ],
  });
  const text = stagingCoverageText(rows);
  assert.match(text, /ms-dayhandle:/);
  assert.match(text, /- prod_a（staging 已包含）/);
  assert.match(text, /- prod_b（staging 未包含）/);
  assert.match(text, /d1ba1b0：统一小票创建与修复接口的失败状态码/);
  const empty = stagingCoverageText([
    { repository: "erp-intfc-api", branches: [{ name: "feat", included: false }], extras: [] },
  ]);
  assert.equal(empty.includes("多出部分"), false);
  const picked = stagingCoverageText(
    stagingCoverage({
      results: [
        {
          alias: "supply-goods-ms",
          branches: [
            {
              name: "tzj_prod_deforggoods_skipauth",
              expectedCommits: ["2b91e05c8bcf4f1f6bf90389a25ac037a0f56a06"],
              missingCommits: [],
              equivalentCommits: [
                {
                  sha: "2b91e05c8bcf4f1f6bf90389a25ac037a0f56a06",
                  stagingSha: "ab12be478e41031cce6a6e6764732ffaab680e6e",
                },
              ],
            },
          ],
          nonVersionEntries: [
            {
              sha: "ccccccc0ccccccc0ccccccc0ccccccc0ccccccc0",
              reason: "补丁相同、说明不同（2b91e05）",
              commitDetails: [
                {
                  sha: "ccccccc0ccccccc0ccccccc0ccccccc0ccccccc0",
                  shortSha: "ccccccc",
                  subject: "other",
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  assert.match(picked, /tzj_prod_deforggoods_skipauth（staging 已包含（提交号不同））/);
  assert.match(picked, /ccccccc：other（补丁相同、说明不同）/);
});

test("parseBranchReview rejects prose without an object", () => {
  assert.throws(() => parseBranchReview("没有 JSON", new Set()), /不是 JSON/);
});

test("rejected tool calls do not consume the success budget", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(String(init.body));
    calls += 1;
    if (!body.tools) return jsonResponse({ content: '{"findings":[],"summary":"ok"}' });
    return jsonResponse({
      content: "",
      tool_calls: [
        {
          id: "bad-" + calls,
          type: "function",
          function: { name: "list_commits", arguments: "{}" },
        },
        {
          id: "dup-" + calls,
          type: "function",
          function: { name: "list_commits", arguments: "{}" },
        },
      ],
    });
  });
  let executions = 0;
  const budget = { tokens: 0, deadline: Date.now() + 300_000, toolRounds: 0 };
  const outcome = await runAgentLoop({
    settings,
    system: "只输出 JSON",
    user: "审查",
    tools: [
      {
        name: "list_commits",
        description: "列出提交",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          executions += 1;
          throw new Error("branch 不在本次审查的远端引用中");
        },
      },
    ],
    budget,
    trace: () => {},
  });
  assert.equal(outcome.stop, undefined);
  assert.match(outcome.content, /findings/);
  assert.equal(executions, MAX_TOOL_FAILURES);
  assert.equal(budget.toolRounds, 0);
});

test("script candidate paths cover sql mapper and entity java only", () => {
  assert.equal(isScriptCandidatePath("db/V1__init.sql"), true);
  assert.equal(isScriptCandidatePath("mapper/OrderMapper.xml"), true);
  assert.equal(isScriptCandidatePath("src/main/resources/mapper/foo.xml"), true);
  assert.equal(isScriptCandidatePath("src/main/java/com/x/entity/Order.java"), true);
  assert.equal(isScriptCandidatePath("src/main/java/com/x/domain/Order.java"), true);
  assert.equal(isScriptCandidatePath("src/main/java/com/x/service/OrderService.java"), false);
  assert.equal(isScriptCandidatePath("../secret.sql"), false);
  assert.equal(isScriptCandidatePath("/abs/path.sql"), false);
});

test("mergeScriptCandidates dedupes paths and keeps ranges", () => {
  const merged = mergeScriptCandidates([
    { path: "a.sql", status: "A", range: "production..staging" },
    { path: "a.sql", status: "A", range: "production..feat" },
    { path: "src/service/X.java", status: "M", range: "production..staging" },
    { path: "../evil.sql", status: "M", range: "production..staging" },
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].ranges, ["production..staging", "production..feat"]);
});

test("splitScriptChangesOutput parses marker json and marks missing marker incomplete", () => {
  const found = splitScriptChangesOutput(
    [
      "app:",
      "- feat（staging 已包含）",
      "---script-changes---",
      '{"status":"found","items":[{"repository":"app","branch":"feat","path":"db/a.sql","reason":"新增表"}]}',
    ].join("\n"),
  );
  assert.match(found.summary, /staging 已包含/);
  assert.equal(found.scriptChanges.status, "found");
  assert.equal(found.scriptChanges.items[0].path, "db/a.sql");
  assert.equal(found.scriptChanges.items[0].branch, "feat");
  const missing = splitScriptChangesOutput("app:\n- feat（staging 已包含）");
  assert.equal(missing.scriptChanges.status, "incomplete");
  const dropped = splitScriptChangesOutput(
    '---script-changes---\n{"status":"found","items":[{"repository":"app","path":"db/a.sql","reason":"新增表"}]}',
  );
  assert.equal(dropped.scriptChanges.items.length, 0);
  assert.equal(scriptChangesText({ status: "none", items: [] }), "脚本变更：无");
  assert.match(
    scriptChangesText({
      status: "found",
      items: [{ repository: "app", branch: "feat", path: "db/a.sql", reason: "新增表" }],
    }),
    /app（分支feat）：db\/a\.sql（新增表）/,
  );
});

test("list_script_candidates and show_file_diff enforce path and truncation", async () => {
  const longDiff = "x".repeat(MAX_SCRIPT_DIFF_CHARS + 20);
  const tools = createReviewTools({
    git: async (_cwd, args) => {
      if (args.includes("--name-status"))
        return ["A\tdb/init.sql", "M\tsrc/main/java/com/x/service/S.java"].join("\n");
      if (args[0] === "diff") return longDiff;
      throw new Error("unexpected " + args.join(" "));
    },
    cloneDir: () => "/tmp/review",
    branches: () => ["production", "staging", "feat"],
    ranges: () => ({ production: "production", staging: "staging", branches: ["feat"] }),
  });
  const candidates = await tools
    .find((tool) => tool.name === "list_script_candidates")
    .execute({ repository: "repo" });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].path, "db/init.sql");
  const show = tools.find((tool) => tool.name === "show_file_diff");
  await assert.rejects(
    () => show.execute({ repository: "repo", path: "../secret.sql" }),
    /path 无效/,
  );
  const diff = await show.execute({ repository: "repo", path: "db/init.sql" });
  assert.equal(diff.truncated, true);
  assert.equal(diff.diff.length, MAX_SCRIPT_DIFF_CHARS);
});

test("agent can conclude script changes after reading a sql diff", async (t) => {
  let round = 0;
  t.mock.method(globalThis, "fetch", async () => {
    round += 1;
    if (round === 1)
      return jsonResponse({
        content: "",
        tool_calls: [
          {
            id: "cand-1",
            type: "function",
            function: {
              name: "list_script_candidates",
              arguments: '{"repository":"app"}',
            },
          },
        ],
      });
    if (round === 2)
      return jsonResponse({
        content: "",
        tool_calls: [
          {
            id: "diff-1",
            type: "function",
            function: {
              name: "show_file_diff",
              arguments: '{"repository":"app","path":"db/a.sql"}',
            },
          },
        ],
      });
    return jsonResponse({
      content: [
        "app:",
        "- feat（staging 已包含）",
        "---script-changes---",
        '{"status":"found","items":[{"repository":"app","branch":"feat","path":"db/a.sql","reason":"新增表"}]}',
      ].join("\n"),
    });
  });
  const tools = createReviewTools({
    git: async (_cwd, args) => {
      if (args.includes("--name-status")) return "A\tdb/a.sql\n";
      if (args[0] === "diff") return "+CREATE TABLE t (id int);\n";
      throw new Error("unexpected");
    },
    cloneDir: () => "/tmp/review",
    branches: () => ["production", "staging", "feat"],
    ranges: () => ({ production: "production", staging: "staging", branches: ["feat"] }),
    aliases: { app: "repo" },
  });
  const outcome = await runAgentLoop({
    settings,
    system: "审查",
    user: "审查",
    tools,
    budget: { tokens: 0, deadline: Date.now() + 300_000, toolRounds: 0 },
    trace: () => {},
  });
  const parsed = splitScriptChangesOutput(outcome.content);
  assert.equal(parsed.scriptChanges.status, "found");
  assert.equal(parsed.scriptChanges.items[0].path, "db/a.sql");
});
