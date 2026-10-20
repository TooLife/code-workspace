import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { branchScope, frozenRefs, scopeStatus } from "./branch-scope.ts";
import { readableReport } from "./report-format.ts";

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "credential.interactive=false", "-C", cwd, ...args],
      {
        timeout: 120000,
        maxBuffer: 12 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Release Review",
          GIT_AUTHOR_EMAIL: "review@localhost",
          GIT_COMMITTER_NAME: "Release Review",
          GIT_COMMITTER_EMAIL: "review@localhost",
          GIT_MERGE_AUTOEDIT: "no",
        },
      },
      (error, stdout) => {
        if (error)
          reject(
            Object.assign(
              new Error("Git 操作失败：" + args[0] + "（请检查权限、远端分支或 Git 版本）"),
              { code: error.code, output: stdout },
            ),
          );
        else resolve(stdout.trim());
      },
    ),
  );
}
export function releaseSnapshot(db: WorkbenchDatabase, id: string) {
  const version = db
    .prepare("SELECT id,name,release_date,archived_at FROM versions WHERE id=?")
    .get(id) as
    | { id: string; name: string; release_date: string | null; archived_at: string | null }
    | undefined;
  const requirements = db
    .prepare(
      "SELECT r.id,r.key,r.title FROM requirements r JOIN version_requirements vr ON vr.requirement_id=r.id WHERE vr.version_id=? ORDER BY r.id",
    )
    .all(id);
  const mounts = db
    .prepare(
      "SELECT er.requirement_id, er.repository_id, er.branch, r.alias, r.canonical_path, r.remote_url, r.review_enabled FROM effective_requirement_repositories er JOIN repositories r ON r.id=er.repository_id JOIN version_requirements vr ON vr.requirement_id=er.requirement_id WHERE vr.version_id=? ORDER BY er.repository_id,er.requirement_id,er.branch",
    )
    .all(id) as Array<{
    requirement_id: string;
    repository_id: string;
    branch: string;
    alias: string;
    canonical_path: string;
    remote_url: string | null;
    review_enabled: number;
  }>;
  return { version, requirements, mounts };
}
export const snapshotHash = (snapshot: any) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        snapshot?.version && snapshot?.mounts
          ? {
              ...snapshot,
              version: { id: snapshot.version.id, archived_at: snapshot.version.archived_at },
            }
          : snapshot,
      ),
    )
    .digest("hex");
export function registerReleaseIntegrity(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/versions/:id/audit-progress", async (request) => {
    const { db, queue } = contexts.current();
    const { id } = request.params as { id: string };
    const latest = db
      .prepare(
        "SELECT id FROM jobs WHERE kind='version.audit' AND json_extract(input_json,'$.versionId')=? AND json_extract(input_json,'$.runId') IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      )
      .get(id) as { id: string } | undefined;
    if (!latest) return null;
    const job = queue.get(latest.id)!;
    const input = job.input as { runId: string };
    const logs = job.logs as string[];
    const run = db
      .prepare("SELECT result,snapshot_json FROM audit_runs WHERE id=?")
      .get(input.runId) as { result: string; snapshot_json: string } | undefined;
    const snapshot = run ? JSON.parse(run.snapshot_json) : null;
    const hasDeliveries = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='notification_deliveries'",
      )
      .get();
    const delivery = hasDeliveries
      ? db
          .prepare(
            "SELECT state,message FROM notification_deliveries WHERE report_id=? ORDER BY created_at DESC LIMIT 1",
          )
          .get(input.runId)
      : null;
    return {
      jobId: latest.id,
      runId: input.runId,
      state: job.state,
      error: job.error,
      logs,
      result: run?.result || null,
      total:
        snapshot?.results.length ||
        Number(logs.find((line) => line.startsWith("审查仓库总数："))?.split("：")[1] || 0),
      fetched: logs.filter((line) => line.startsWith("仓库快照已获取：")).length,
      reviewing: logs.some((line) => line.startsWith("开始完整性检查：")),
      delivery,
      workspaceFile: snapshot?.workspaceFile || null,
    };
  });
  app.post("/api/versions/:id/audits", async (request, reply) => {
    const context = contexts.forWrite(),
      { db, queue } = context;
    const { id } = request.params as { id: string };
    const initial = releaseSnapshot(db, id);
    if (!initial.version || initial.version.archived_at)
      return reply.code(409).send({ error: "请选择未归档版本" });
    if (!initial.requirements.length || !initial.mounts.length)
      return reply.code(400).send({ error: "版本尚无可审查的需求仓库" });
    if (
      db
        .prepare(
          "SELECT id FROM jobs WHERE state IN ('pending','running') AND json_extract(input_json,'$.versionId')=?",
        )
        .get(id)
    )
      return reply.code(409).send({ error: "该版本已有运行中的任务" });
    const includedMounts = initial.mounts.filter((mount) => mount.review_enabled !== 0);
    const excludedRepositories = [
      ...new Map(
        initial.mounts
          .filter((mount) => mount.review_enabled === 0)
          .map((mount) => [
            mount.repository_id,
            {
              repositoryId: mount.repository_id,
              alias: mount.alias,
              reason: "配置项目（已关闭参与版本审查）",
            },
          ]),
      ).values(),
    ];
    if (!includedMounts.length)
      return reply.code(400).send({ error: "所有关联仓库均已排除，无可审查的业务仓库" });
    const body = (request.body || {}) as { production?: string; staging?: string };
    const production = body.production || "production",
      staging = body.staging || "staging";
    const valid = (value: unknown) =>
      typeof value === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
      !value.includes("..") &&
      !value.endsWith("/");
    if (!valid(production) || !valid(staging) || production === staging)
      return reply.code(400).send({ error: "请填写不同的有效生产、UAT 分支名" });
    const runId = randomUUID(),
      createdAt = new Date().toISOString();
    const jobId = queue.create("version.audit", { versionId: id, runId }, async (log) => {
      const root = path.join(context.dataDirectory, "version-reviews", id, "runs", runId);
      fs.mkdirSync(root, { recursive: true });
      const results: any[] = [],
        folders: Array<{ name: string; path: string }> = [];
      const groups = [...new Set(includedMounts.map((mount) => mount.repository_id))];
      log("审查仓库总数：" + groups.length);
      excludedRepositories.forEach((repo) =>
        log("已排除：" + repo.alias + "（" + repo.reason + "）"),
      );
      for (const repositoryId of groups) {
        const entries = includedMounts.filter((entry) => entry.repository_id === repositoryId),
          repo = entries[0];
        const directory = path.join(root, repositoryId.replace(/[^a-zA-Z0-9_-]/g, "_"));
        const result: any = {
          repositoryId,
          alias: repo.alias,
          status: "ERROR",
          branches: [],
          extraCommits: [],
          manualChecks: [],
          refs: {},
        };
        results.push(result);
        try {
          log("获取远端仓库：" + repo.alias);
          let remote = repo.remote_url?.trim() || "";
          if (!remote) {
            if (!repo.canonical_path || !fs.existsSync(repo.canonical_path))
              throw new Error("请配置远程仓库地址或有效本地来源");
            remote = await git(repo.canonical_path, ["config", "--get", "remote.origin.url"]);
          }
          if (!remote || remote.startsWith("-") || remote.includes("::"))
            throw new Error("远端地址无效");
          await git(root, ["clone", "--no-checkout", "--no-local", "--", remote, directory]);
          folders.push({ name: repo.alias, path: directory });
          result.remoteRefs = await frozenRefs(git, directory);
          log("仓库快照已获取：" + repo.alias);
          const resolveBranch = async (branch: string) => {
            if (!valid(branch)) throw new Error("需求分支名无效或缺失");
            const clean = branch
              .replace(/^refs\/remotes\/origin\//, "")
              .replace(/^origin\//, "")
              .replace(/^refs\/heads\//, "");
            const ref = result.remoteRefs.find(
              (item: { name: string; sha: string }) => item.name === clean,
            );
            if (!ref) throw new Error(repo.alias + "：远端分支不存在：" + clean);
            return ref.sha as string;
          };
          const p = await resolveBranch(production),
            s = await resolveBranch(staging);
          result.refs = { production: p, staging: s };
          for (const branch of [...new Set(entries.map((entry) => entry.branch))])
            result.branches.push({
              name: branch,
              sha: await resolveBranch(branch),
              requirementIds: entries
                .filter((entry) => entry.branch === branch)
                .map((entry) => entry.requirement_id),
            });
          log("开始完整性检查：" + repo.alias);
          let mergeConflict = false;
          try {
            await git(directory, ["merge-tree", "--write-tree", p, s]);
          } catch (error) {
            const failure = error as { code?: number; output?: string };
            if (failure.code !== 1) throw error;
            mergeConflict = true;
            result.conflicts = failure.output || "存在合并冲突";
            log(repo.alias + "：staging 合入 production 冲突");
          }
          await git(directory, ["checkout", "--detach", s]);
          Object.assign(
            result,
            await branchScope(
              git,
              directory,
              p,
              s,
              result.remoteRefs,
              result.branches,
              production,
              staging,
            ),
          );
          result.status = scopeStatus(mergeConflict, result.branches, result.nonVersionEntries);
          log(repo.alias + "：" + result.status);
        } catch (error) {
          result.error = error instanceof Error ? error.message : "仓库检查失败";
          log(repo.alias + "：检查失败");
        }
      }
      const uncoveredRequirements = (
        initial.requirements as Array<{ id: string; key: string }>
      ).filter(
        (requirement) => !initial.mounts.some((mount) => mount.requirement_id === requirement.id),
      );
      const stale = snapshotHash(initial) !== snapshotHash(releaseSnapshot(db, id));
      const result = stale
        ? "STALE"
        : results.some((repo) => ["ERROR", "CONFLICT"].includes(repo.status))
          ? "BLOCKED"
          : uncoveredRequirements.length || results.some((repo) => repo.status === "WARN")
            ? "WARN"
            : "PASS";
      const workspaceFile = path.join(
        root,
        "version-" + initial.version!.name.replace(/[^A-Za-z0-9._-]/g, "-") + ".code-workspace",
      );
      fs.writeFileSync(
        workspaceFile,
        JSON.stringify(
          { folders, settings: { "codeWorkspace.description": "隔离审查快照；请勿用于发布推送" } },
          null,
          2,
        ),
      );
      const snapshot = {
        type: "release-integrity",
        formatVersion: 4,
        version: initial.version,
        input: initial,
        inputHash: snapshotHash(initial),
        production,
        staging,
        results,
        excludedRepositories,
        uncoveredRequirements,
        workspaceFile,
        stale,
      };
      const report = readableReport(snapshot, result, createdAt, runId);
      fs.writeFileSync(path.join(root, "report.md"), report, { mode: 0o600 });
      fs.writeFileSync(path.join(root, "snapshot.json"), JSON.stringify(snapshot, null, 2), {
        mode: 0o600,
      });
      db.prepare(
        "INSERT INTO audit_runs(id,version_id,result,report_md,snapshot_json,created_at) VALUES (?,?,?,?,?,?)",
      ).run(runId, id, result, report, JSON.stringify(snapshot), createdAt);
      log("完整性检查完成：" + result + "；报告已保存");
      return { runId, result, report, workspaceFile };
    });
    return reply.code(202).send({ jobId });
  });
  app.get("/api/versions/:id/integrity-reports", async (request) => {
    const { db } = contexts.current(),
      { id } = request.params as { id: string };
    return (
      db
        .prepare(
          "SELECT id,result,report_md,created_at,snapshot_json FROM audit_runs WHERE version_id=? AND json_extract(snapshot_json,'$.type')='release-integrity' ORDER BY created_at DESC",
        )
        .all(id) as any[]
    ).map((run) => {
      const snapshot = JSON.parse(run.snapshot_json);
      return {
        id: run.id,
        result: run.result,
        reportMd: run.report_md,
        createdAt: run.created_at,
        workspaceFile: snapshot.workspaceFile,
        analysis: {
          results: snapshot.results,
          excludedRepositories: snapshot.excludedRepositories || [],
          requirements: snapshot.input?.requirements || [],
          uncoveredRequirements: snapshot.uncoveredRequirements || [],
          formatVersion: snapshot.formatVersion || 1,
        },
        stale: snapshotHash(snapshot.input) !== snapshotHash(releaseSnapshot(db, id)),
      };
    });
  });
}
