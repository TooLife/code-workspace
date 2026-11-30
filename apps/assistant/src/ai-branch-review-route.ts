import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { runGit } from "../../../packages/runtime/src/git/commands.ts";
import {
  MAX_DURATION_MS,
  runAgentLoop,
  type LoopBudget,
} from "../../../packages/runtime/src/ai/loop.ts";
import { createReviewTools } from "../../../packages/runtime/src/ai/review-tools.ts";
import { openTrace } from "../../../packages/runtime/src/ai/trace.ts";
import { remoteBranchNames } from "../../../packages/runtime/src/ai/branch-review.ts";
import { reviewCloneDirectory } from "../../../packages/runtime/src/reviews/audit.ts";
import {
  splitScriptChangesOutput,
  type ScriptChanges,
} from "../../../packages/runtime/src/reviews/script-changes.ts";
import { LocalJobs } from "./jobs.ts";
import { requestGrant } from "./routes.ts";
import { aiSettings } from "./ai-routes.ts";
import type { StateStore } from "./state.ts";

const RUN_ID = /^[a-zA-Z0-9-]{1,100}$/;

const SYSTEM_PROMPT = [
  "你是 Staging 内容审查助手。全程使用简体中文：思考、工具调用前后的说明、最终审查正文、脚本变更 reason 都用中文。分支名、路径、提交号、JSON 字段名保持原文。",
  "你必须用工具自行比对 Git 历史，不得依赖用户预先给出的覆盖结论。",
  "对每个仓库调用一次 compare_staging。包含关系和多出部分只采用该工具的结果，不要用提交号是否相同自行判断，也不要自行补充合并提交。",
  "工具 result：",
  "- 「已包含」输出（staging 已包含）",
  "- 「已包含（提交号不同）」原样输出（staging 已包含（提交号不同））",
  "- 「未包含」输出（staging 未包含）。messageDiffers 不改变未包含。",
  "extras 为空时不要输出「多出部分」。有 note 时写在说明后面，格式：7位sha：说明（note）。",
  "list_range_commits、show_commit_meta、diff_file_list 只在需要核对标题或文件时使用，不能推翻 compare_staging。",
  "每个仓库再调用一次 list_script_candidates。候选的 ranges 标明路径出现在哪条分支相对 production，或 production..staging。",
  "只对可能改表结构或字段类型的路径调用 show_file_diff，base 用 production，head 用对应分支名（staging 上的用 staging）。",
  "脚本变更只认表结构或字段类型：新增/删除表或列、改列类型或长度精度、实体字段与库列的类型或列映射增减。",
  "不算脚本变更：查询条件、聚合口径（如 SUM）、参数绑定、注释、import、格式化、只改 SQL 文案但不改列定义。",
  "不得编造候选列表或 diff 里没有出现的路径和分支。脚本变更不影响包含关系结论。",
  "repository 填 id 或 alias。远端分支不存在时工具会给出未包含。",
  "请只按下面格式输出纯文本，不要 markdown，不要解释：",
  "仓库别名:",
  "- 分支名（staging 已包含）或（staging 已包含（提交号不同））或（staging 未包含）",
  "- 多出部分",
  "    - 7位sha：提交说明",
  "不得编造工具结果里没有出现的分支、提交或说明。",
  "正文结束后单独一行写 ---script-changes---，下一行只输出一个 JSON 对象：",
  '{"status":"none"|"found","items":[{"repository":"别名","branch":"分支名","path":"相对路径","reason":"表或字段类型发生了什么"}]}',
  "branch 必须是该文件 diff 所用的版本内分支名；仅出现在 staging 时填 staging。无表结构或字段类型变更时 status 为 none 且 items 为空数组。",
].join("\n");

async function git(cwd: string, args: string[]) {
  return runGit(cwd, [
    "-c",
    "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    ...args,
  ]);
}

function agentUserPrompt(snapshot: {
  version?: { name?: string };
  production?: string;
  staging?: string;
  results?: Array<{
    repositoryId?: string;
    alias?: string;
    branches?: Array<{ name?: string }>;
  }>;
}) {
  return JSON.stringify(
    {
      versionName: String(snapshot.version?.name || ""),
      production: String(snapshot.production || ""),
      staging: String(snapshot.staging || ""),
      repositories: (snapshot.results || []).map((repo) => ({
        id: String(repo.repositoryId || ""),
        alias: String(repo.alias || ""),
        branches: (repo.branches || []).map((branch) => String(branch.name || "")).filter(Boolean),
      })),
    },
    null,
    2,
  );
}

export function registerBranchReviewRoute(
  app: FastifyInstance,
  store: StateStore,
  jobs: LocalJobs,
) {
  app.post("/v1/ai/branch-review", async (request) => {
    const grant = requestGrant(request);
    const body = (request.body ?? {}) as { runId?: unknown };
    const runId = String(body.runId || "");
    if (!RUN_ID.test(runId)) throw new Error("审查任务无效");
    const root = path.join(store.directory, "reviews", runId);
    if (!fs.existsSync(path.join(root, "snapshot.json"))) throw new Error("请先完成本机审查");
    const settings = aiSettings(store);
    if (!settings.baseUrl || !settings.model || !settings.apiKey)
      throw new Error("请先配置 AI 模型");
    const id = "ai-" + randomUUID();
    jobs.activity(
      {
        id,
        workbenchId: grant.workbenchId,
        userId: grant.userId,
        state: "queued",
        input: { runId },
        logs: [],
      },
      async (log) => {
        const started = Date.now();
        const snapshot = JSON.parse(fs.readFileSync(path.join(root, "snapshot.json"), "utf8"));
        if ((snapshot.formatVersion || 1) < 5) throw new Error("旧审查口径，请重新审查");
        const names = remoteBranchNames(snapshot);
        const user = agentUserPrompt(snapshot);
        log("开始 Staging 内容审查：" + String(snapshot.version?.name || ""));
        const trace = openTrace(path.join(root, "ai-trace.jsonl"), [
          store.directory,
          root,
          ...(snapshot.input?.mounts || []).map((mount: { canonical_path?: string }) =>
            String(mount.canonical_path || ""),
          ),
        ]);
        const budget: LoopBudget = {
          tokens: 0,
          deadline: started + MAX_DURATION_MS,
          toolRounds: 0,
        };
        const tools = createReviewTools({
          git,
          cloneDir: (repositoryId) => {
            if (!names.has(repositoryId)) throw new Error("repository 不在本次审查中");
            return reviewCloneDirectory(root, repositoryId);
          },
          branches: (repositoryId) => names.get(repositoryId) || [],
          ranges: (repositoryId) => {
            const repo = (snapshot.results || []).find(
              (item: { repositoryId?: string; branches?: Array<{ name?: string }> }) =>
                item.repositoryId === repositoryId,
            );
            if (!repo) return undefined;
            return {
              production: String(snapshot.production || ""),
              staging: String(snapshot.staging || ""),
              branches: (repo.branches || [])
                .map((branch: { name?: string }) => String(branch.name || ""))
                .filter(Boolean),
            };
          },
          aliases: Object.fromEntries(
            (snapshot.results || [])
              .filter(
                (item: { alias?: string; repositoryId?: string }) =>
                  item.alias && item.alias !== item.repositoryId,
              )
              .map((item: { alias?: string; repositoryId?: string }) => [
                String(item.alias),
                String(item.repositoryId || ""),
              ]),
          ),
        });
        let status: "complete" | "incomplete" | "failed" = "complete";
        let error = "";
        let output = "";
        let scriptChanges: ScriptChanges = { status: "incomplete", items: [] };
        try {
          const outcome = await runAgentLoop({
            settings,
            system: SYSTEM_PROMPT,
            user,
            tools,
            budget,
            trace: trace.write,
          });
          if (outcome.stop) {
            status = "incomplete";
            error =
              outcome.stop === "rounds"
                ? "已达调用上限（" + budget.toolRounds + " 轮）"
                : outcome.stop === "tokens"
                  ? "已达 token 上限"
                  : "AI 审查超时";
            output = outcome.content.trim();
          } else if (!outcome.content.trim()) {
            status = "failed";
            error = "模型未返回审查结果";
          } else {
            output = outcome.content.trim();
          }
        } catch (failure) {
          const message = failure instanceof Error ? failure.message : "Staging 内容审查失败";
          status =
            message.includes("请先配置") || message.includes("模型网关") ? "failed" : "incomplete";
          error = message;
          trace.write({ type: "error", message: message.slice(0, 500) });
        }
        if (output) {
          const split = splitScriptChangesOutput(output);
          output = split.summary;
          scriptChanges = split.scriptChanges;
        }
        if (status !== "complete" && scriptChanges.status !== "incomplete")
          scriptChanges = { status: "incomplete", items: scriptChanges.items };
        log(status === "complete" ? "Staging 内容审查完成" : "Staging 内容审查未完成");
        return {
          findings: [],
          summary: output,
          scriptChanges,
          model: settings.model,
          finishedAt: new Date().toISOString(),
          rounds: budget.toolRounds,
          status,
          ...(error ? { error: error.slice(0, 500) } : {}),
          trace: {
            steps: trace.steps(),
            tools: trace.tools(),
            durationMs: Date.now() - started,
            model: settings.model,
          },
        };
      },
    );
    return { jobId: "local:" + id };
  });

  app.get("/v1/reviews/:runId/ai-trace", async (request, reply) => {
    requestGrant(request);
    const runId = (request.params as { runId: string }).runId;
    if (!RUN_ID.test(runId)) return reply.code(400).send({ error: "审查任务无效" });
    const file = path.join(store.directory, "reviews", runId, "ai-trace.jsonl");
    // Integrity review never writes this file; the dialog opens before the AI job starts.
    if (!fs.existsSync(file)) return { steps: [] };
    const steps = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { steps };
  });
}
