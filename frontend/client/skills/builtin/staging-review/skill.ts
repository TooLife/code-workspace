import fs from "node:fs";
import path from "node:path";
import {
  MAX_DURATION_MS,
  openTrace,
  reviewCloneDirectory,
  runAgentLoop,
  runGit,
  splitScriptChangesOutput,
  type AgentLoopStepEvent,
  type AiSettings,
  type ChatAgentStep,
  type FlightRecorder,
  type LoopBudget,
  type ScriptChanges,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { createReviewTools } from "../../shared-tools/review-tools.ts";
import { resolveTargetRelease } from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";
import { remoteBranchNames } from "../branch-review/skill.ts";

export type StagingResult = {
  summary: string;
  scriptChanges: ScriptChanges;
  model: string;
  finishedAt: string;
  rounds: number;
  status: "complete" | "incomplete" | "failed";
  error?: string;
  tokensUsed?: number;
  trace: { steps: number; tools: string[]; durationMs: number; model: string };
};

export async function reviewSnapshot(options: {
  home: string;
  releaseId: string;
  runId: string;
  settings: AiSettings;
  systemPrompt?: string;
  recorder?: FlightRecorder;
  parentAgentId?: string;
  reusedAudit?: boolean;
  onStep?: (event: AgentLoopStepEvent) => void;
  signal?: AbortSignal;
}) {
  const systemPrompt = options.systemPrompt || getBuiltinSkillDocument("staging-review").prompt;
  const started = Date.now();
  const root = path.join(options.home, "reviews", options.releaseId, options.runId);
  const snapshot = JSON.parse(fs.readFileSync(path.join(root, "snapshot.json"), "utf8"));
  if ((snapshot.formatVersion || 1) < 5) throw new Error("旧审查口径，请重新审查");
  const agentId = "skill:staging-review";
  options.recorder?.emit({
    agentId,
    ...(options.parentAgentId ? { parentAgentId: options.parentAgentId } : {}),
    kind: "context_assembled",
    title: `staging-review 快照装载完成（版本 ${String(snapshot.version?.name || "")} · ${(snapshot.results || []).length} 仓）`,
    source: {
      file: "frontend/client/skills/builtin/staging-review/skill.ts",
      fn: "reviewSnapshot",
    },
    data: {
      releaseId: options.releaseId,
      auditRunId: options.runId,
      reusedAudit: Boolean(options.reusedAudit),
      formatVersion: snapshot.formatVersion,
      production: snapshot.production,
      staging: snapshot.staging,
      repositoriesCount: (snapshot.results || []).length,
      snapshotPath: path.join(root, "snapshot.json"),
    },
  });
  const names = remoteBranchNames(snapshot);
  const trace = openTrace(path.join(root, "ai-trace.jsonl"), [
    options.home,
    root,
    ...(snapshot.input?.mounts || []).map((mount: { canonical_path?: string }) =>
      String(mount.canonical_path || ""),
    ),
  ]);
  const budget: LoopBudget = { tokens: 0, deadline: started + MAX_DURATION_MS, toolRounds: 0 };
  const tools = createReviewTools({
    git,
    cloneDir: (repositoryId) => {
      if (!names.has(repositoryId)) throw new Error("repository 不在本次审查中");
      return reviewCloneDirectory(root, repositoryId);
    },
    branches: (repositoryId) => names.get(repositoryId) || [],
    ranges: (repositoryId) => {
      const repo = (snapshot.results || []).find(
        (item: { repositoryId?: string }) => item.repositoryId === repositoryId,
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
  let status: StagingResult["status"] = "complete";
  let error = "";
  let output = "";
  let scriptChanges: ScriptChanges = { status: "incomplete", items: [] };
  try {
    const outcome = await runAgentLoop({
      settings: options.settings,
      system: systemPrompt,
      user: agentUserPrompt(snapshot),
      tools,
      budget,
      trace: trace.write,
      recorder: options.recorder,
      agentMeta: {
        agentId,
        ...(options.parentAgentId ? { parentAgentId: options.parentAgentId } : {}),
      },
      onStep: options.onStep,
      signal: options.signal,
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
    status = message.includes("请先配置") || message.includes("模型网关") ? "failed" : "incomplete";
    error = message;
    trace.write({ type: "error", message: message.slice(0, 500) });
  }
  if (output) {
    const rawOutput = output;
    const split = splitScriptChangesOutput(rawOutput);
    output = split.summary;
    scriptChanges = split.scriptChanges;
    options.recorder?.emit({
      agentId,
      kind: "guardrail_event",
      title:
        scriptChanges.status === "incomplete"
          ? "Staging 输出缺失或无法解析 ---script-changes---，已降级为 incomplete"
          : `Staging 分段解析完成（脚本变更状态：${scriptChanges.status}，${scriptChanges.items.length} 条）`,
      source: {
        file: "frontend/client/skills/builtin/staging-review/skill.ts",
        fn: "splitScriptChangesOutput",
      },
      data: {
        rule: "P-08_staging_script_changes_split",
        rawOutput,
        parsedSummary: output,
        scriptChanges,
      },
    });
  }
  if (status !== "complete" && scriptChanges.status !== "incomplete") {
    scriptChanges = { status: "incomplete", items: scriptChanges.items };
  }
  return {
    summary: output,
    scriptChanges,
    model: options.settings.model,
    finishedAt: new Date().toISOString(),
    rounds: budget.toolRounds,
    status,
    tokensUsed: budget.tokens,
    ...(error ? { error: error.slice(0, 500) } : {}),
    trace: {
      steps: trace.steps(),
      tools: trace.tools(),
      durationMs: Date.now() - started,
      model: options.settings.model,
    },
  } satisfies StagingResult;
}

export function recordStagingResult(
  home: string,
  releaseId: string,
  runId: string,
  result: StagingResult,
) {
  const file = snapshotPath(home, releaseId, runId);
  const snapshot = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  snapshot.scriptChanges = result.scriptChanges;
  snapshot.semanticReview = {
    summary: result.summary,
    model: result.model,
    finishedAt: result.finishedAt,
    rounds: result.rounds,
    status: result.status,
    ...(result.error ? { error: result.error } : {}),
    trace: result.trace,
  };
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
}

function snapshotPath(home: string, releaseId: string, runId: string) {
  return path.join(home, "reviews", releaseId, runId, "snapshot.json");
}

function agentUserPrompt(snapshot: {
  version?: { name?: string };
  production?: string;
  staging?: string;
  results?: Array<{ repositoryId?: string; alias?: string; branches?: Array<{ name?: string }> }>;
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

async function git(cwd: string, args: string[]) {
  return runGit(cwd, [
    "-c",
    "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    ...args,
  ]);
}

const TOOL_LABELS: Record<string, string> = {
  compare_staging: "比对分支与 staging 覆盖关系",
  list_script_candidates: "扫描脚本/实体变更候选路径",
  show_file_diff: "核对脚本候选文件 diff",
  list_range_commits: "列出分支区间提交记录",
  diff_file_list: "列出分支改动文件清单",
  show_commit_meta: "查看单条提交详情",
};

export const stagingReviewSkillHandler: RegisteredSkillHandler = {
  id: "staging-review",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const { release, candidates } = await resolveTargetRelease(ctx);
    if (!release) {
      const list = candidates.length
        ? candidates
            .slice(0, 8)
            .map((item) => `- **${item.name}**（${item.release_date || "待定"}）`)
            .join("\n")
        : "当前暂无未归档的发布版本。";
      return {
        markdown: `请指定需要做 Staging 内容审查的版本（可输入 \`@\` 选择版本）。当前活跃版本：\n\n${list}`,
        proposals: [],
      };
    }

    if (!ctx.ensureReleaseAudit) {
      throw new Error("当前运行环境未注入本机快照构建器");
    }

    const prepStep: ChatAgentStep = {
      id: "skill-staging-prep",
      kind: "tool",
      title: `拉取版本 ${release.name} 本机审查快照`,
      subtitle: "Skill · staging-review",
      tool_name: "audit_local_version",
      duration_ms: 0,
      status: "running",
      summary: "检查快照并从远端同步最新分支状态…",
      detail: "",
    };
    const t0 = Date.now();
    ctx.emitStep.start(prepStep);
    const audit = await ctx.ensureReleaseAudit(release.id);
    ctx.emitStep.done({
      ...prepStep,
      duration_ms: Math.max(1, Date.now() - t0),
      status: "completed",
      summary: audit.reused
        ? `复用有效本机快照（${audit.runId.slice(0, 8)}）`
        : `已生成最新本机快照（${audit.result}）`,
      detail: audit.summary || "",
    });

    let stepSeq = 0;
    const pendingTools = new Map<string, ChatAgentStep>();
    const result = await reviewSnapshot({
      home: ctx.home,
      releaseId: release.id,
      runId: audit.runId,
      settings: ctx.settings,
      systemPrompt: doc.prompt,
      recorder: ctx.recorder,
      parentAgentId: ctx.parentAgentId,
      reusedAudit: audit.reused,
      signal: ctx.signal,
      onStep: (event) => {
        if (event.kind === "tool_start") {
          stepSeq += 1;
          const step: ChatAgentStep = {
            id: `skill-staging-step-${stepSeq}`,
            kind: "tool",
            title: TOOL_LABELS[event.name] || event.name,
            subtitle: "Skill · staging-review",
            tool_name: event.name,
            duration_ms: 0,
            status: "running",
            summary: JSON.stringify(event.args),
            detail: "",
          };
          pendingTools.set(`${event.name}:${JSON.stringify(event.args)}`, step);
          ctx.emitStep.start(step);
        } else if (event.kind === "tool_done") {
          const key = `${event.name}:${JSON.stringify(event.args)}`;
          const prev = pendingTools.get(key);
          if (prev) {
            ctx.emitStep.done({
              ...prev,
              duration_ms: event.durationMs,
              status: event.error ? "error" : "completed",
              summary: event.error || event.summary,
              detail: JSON.stringify({ args: event.args, result: event.result }, null, 2).slice(
                0,
                3000,
              ),
            });
            pendingTools.delete(key);
          }
        }
      },
    });

    recordStagingResult(ctx.home, release.id, audit.runId, result);

    const lines = [
      `### 版本 **${release.name}** Staging 内容审查完成（已同步写回版本快照）`,
      "",
      "```text",
      result.summary || "（无分支覆盖输出）",
      "```",
      "",
    ];

    if (result.scriptChanges.items.length > 0) {
      lines.push(
        "#### 检测到表结构 / 字段类型脚本变更",
        "",
        "| 仓库 | 分支 | 路径 | 变更说明 |",
        "| :--- | :--- | :--- | :--- |",
      );
      for (const item of result.scriptChanges.items) {
        lines.push(
          `| \`${item.repository}\` | \`${item.branch}\` | \`${item.path}\` | ${item.reason.replaceAll("|", "\\|")} |`,
        );
      }
    } else if (result.scriptChanges.status === "none") {
      lines.push("**脚本变更**：未检测到表结构或字段类型变更。");
    } else {
      lines.push("**脚本变更**：本次检查未完整覆盖，请在版本详情页核对处理轨迹。");
    }

    if (result.error) {
      lines.push("", `> 注意：${result.error}`);
    }
    lines.push(
      "",
      `共执行 ${result.rounds} 次工具调用 · 耗时 ${(result.trace.durationMs / 1000).toFixed(1)}s · [查看版本详情与完整处理轨迹](/versions/${release.id})`,
    );

    return {
      markdown: lines.join("\n"),
      proposals: [],
      usageTokens: result.tokensUsed,
      data: { runId: audit.runId, result },
    };
  },
};
