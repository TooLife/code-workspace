import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { runGit } from "../../../packages/runtime/src/git/commands.ts";
import { MAX_DURATION_MS, type LoopBudget } from "../../../packages/runtime/src/ai/loop.ts";
import {
  acceptRepoSummaryPrior,
  runRepoSummary,
} from "../../../packages/runtime/src/ai/repo-summary.ts";
import { openTrace } from "../../../packages/runtime/src/ai/trace.ts";
import { LocalJobs } from "./jobs.ts";
import { requestGrant } from "./routes.ts";
import { aiSettings } from "./ai-routes.ts";
import { StateStore, scopeKey } from "./state.ts";

const REPO_ID = /^[A-Za-z0-9._-]{1,80}$/;

function cloneable(value: string) {
  if (!value || /[\s\x00-\x1f\x7f]/.test(value)) return false;
  if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^/].+/.test(value) && !value.includes("::")) return true;
  try {
    const url = new URL(value);
    return (
      ["https:", "ssh:"].includes(url.protocol) &&
      Boolean(url.hostname) &&
      url.pathname.length > 1 &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "ssh:" || !url.username)
    );
  } catch {
    return false;
  }
}

async function ensureSummarySource(options: {
  store: StateStore;
  workbenchId: string;
  userId: string;
  repositoryId: string;
  remoteUrl: string;
  log: (line: string) => void;
}): Promise<{ root: string; kind: "registered" | "cache" }> {
  const registered =
    options.store.state.repositories[
      scopeKey(options.workbenchId, options.userId, options.repositoryId)
    ];
  if (registered && fs.existsSync(registered)) return { root: registered, kind: "registered" };
  const remote = options.remoteUrl.trim();
  if (!cloneable(remote)) throw new Error("请先登记本机仓库路径，或提供可用的 HTTPS/SSH 远程地址");
  const cache = path.join(
    options.store.directory,
    "summary-sources",
    options.workbenchId,
    options.userId,
    options.repositoryId,
  );
  if (fs.existsSync(path.join(cache, ".git"))) {
    const origin = await runGit(cache, ["config", "--get", "remote.origin.url"]).catch(() => "");
    if (origin.replace(/(https?:\/\/)[^/@\s]+@/g, "$1") !== remote)
      throw new Error("本机摘要缓存与远程地址不一致，请清理后重试");
    options.log("拉取远程源码缓存");
    await runGit(cache, ["fetch", "origin", "--prune"], { timeoutMs: 600_000 });
    return { root: cache, kind: "cache" };
  }
  if (fs.existsSync(cache)) throw new Error("摘要缓存目录已存在且不是 Git 仓库");
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  const temporary = cache + ".clone-" + randomUUID();
  options.log("克隆远程源码以生成摘要");
  try {
    await runGit(path.dirname(cache), ["clone", "--", remote, temporary], {
      onLog: options.log,
      timeoutMs: 600_000,
    });
  } catch (error) {
    fs.rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
  fs.renameSync(temporary, cache);
  return { root: cache, kind: "cache" };
}

export function registerRepoSummaryRoute(app: FastifyInstance, store: StateStore, jobs: LocalJobs) {
  app.post("/v1/ai/repo-summary", async (request) => {
    const grant = requestGrant(request);
    const body = (request.body ?? {}) as {
      repositoryId?: unknown;
      alias?: unknown;
      remoteUrl?: unknown;
      subpath?: unknown;
      force?: unknown;
      knownHead?: unknown;
      prior?: unknown;
    };
    const repositoryId = String(body.repositoryId || "");
    const alias = String(body.alias || "").trim() || repositoryId;
    const remoteUrl = String(body.remoteUrl || "").trim();
    const subpath = String(body.subpath || "").trim();
    const force = Boolean(body.force);
    const knownHead = String(body.knownHead || "").trim();
    const prior = acceptRepoSummaryPrior(body.prior);
    if (!REPO_ID.test(repositoryId)) throw new Error("仓库无效");
    if (
      subpath &&
      (path.isAbsolute(subpath) || subpath.split(/[\\/]/).includes("..") || subpath.includes("\0"))
    )
      throw new Error("子目录无效");
    const settings = aiSettings(store);
    if (!settings.baseUrl || !settings.model || !settings.apiKey)
      throw new Error("请先配置 AI 模型");
    const id = "ai-summary-" + randomUUID();
    jobs.activity(
      {
        id,
        workbenchId: grant.workbenchId,
        userId: grant.userId,
        state: "queued",
        input: { repositoryId, alias, force },
        logs: [],
      },
      async (log) => {
        const started = Date.now();
        const source = await ensureSummarySource({
          store,
          workbenchId: grant.workbenchId,
          userId: grant.userId,
          repositoryId,
          remoteUrl,
          log,
        });
        const headSha = (await runGit(source.root, ["rev-parse", "HEAD"]).catch(() => "")).trim();
        if (!force && knownHead && headSha && knownHead === headSha) {
          log("源码未变化，跳过摘要");
          return { skipped: true, headSha };
        }
        const scanRoot = subpath ? path.join(source.root, subpath) : source.root;
        if (subpath && !fs.existsSync(scanRoot)) throw new Error("子目录不存在：" + subpath);
        const traceDir = path.join(store.directory, "summary-traces", repositoryId);
        fs.mkdirSync(traceDir, { recursive: true });
        const trace = openTrace(path.join(traceDir, id + ".jsonl"), [store.directory, source.root]);
        const budget: LoopBudget = {
          tokens: 0,
          deadline: started + MAX_DURATION_MS,
          toolRounds: 0,
        };
        log("开始生成仓库摘要：" + alias);
        const payload = await runRepoSummary({
          settings,
          root: source.root,
          alias,
          subpath,
          sourceKind: source.kind,
          headSha,
          prior,
          budget,
          trace: trace.write,
        });
        log(
          payload.status === "complete"
            ? "仓库摘要完成"
            : "仓库摘要未完成：" + (payload.error || payload.status),
        );
        return {
          skipped: false,
          headSha,
          status: payload.status,
          summary: payload,
          ...(payload.error ? { error: payload.error } : {}),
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
}
