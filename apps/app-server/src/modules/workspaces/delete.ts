import { localWorkspaceMounted, workspaceLocalFile } from "@code-workspace/runtime";
import type { FastifyInstance } from "fastify";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { viewerParent } from "../accounts/service.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const inside = (root: string, target: string) => target.startsWith(root + path.sep);

export function registerWorkspaceDeletion(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.delete("/api/workspaces/:id", (request, reply) => {
    const context = contexts.forWrite();
    const { db } = context;
    const { id } = request.params as { id: string };
    const row = db.prepare("SELECT * FROM workspaces WHERE id=?").get(id) as
      { slug: string; workspace_file: string; kind: string } | undefined;
    if (!row) return reply.code(404).send({ error: "Workspace 不存在" });
    if ((request.body as { confirmation?: string } | null)?.confirmation !== row.slug)
      return reply.code(400).send({ error: "请输入完整 Workspace 名称确认删除" });
    const discardChanges = (request.body as { discardChanges?: unknown }).discardChanges === true;
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get())
      return reply.code(409).send({ error: "请等待后台任务结束后再删除" });
    const viewRoot = viewerParent(db, (request as { userId?: string }).userId, context.parent);
    const localFile = workspaceLocalFile(viewRoot, row.workspace_file, row.slug);
    if (!localFile && localWorkspaceMounted(row.workspace_file))
      return reply.code(409).send({ error: "这个 Workspace 不在当前账号的工作台根目录里" });
    try {
      if (localFile) {
        const parent = fs.realpathSync(viewRoot);
        const file = path.resolve(localFile);
        const root = path.dirname(file);
        // Only dedicated, directly managed workspace directories may be removed.
        if (
          path.dirname(root) !== parent ||
          !/^(cw-|requirements-).+/.test(path.basename(root)) ||
          fs.realpathSync(root) !== root ||
          fs.lstatSync(file).isSymbolicLink()
        )
          throw new Error(
            "仅支持清理工作台父目录内独立的 Workspace 目录；外部目录或符号链接请手动处理",
          );
        const mounts = db
          .prepare("SELECT folder_path FROM workspace_repositories WHERE workspace_id=?")
          .all(id) as { folder_path: string }[];
        const repositories = new Set<string>();
        for (const mount of mounts) {
          const declared = path.resolve(mount.folder_path);
          if (!inside(root, declared)) continue;
          const real = fs.realpathSync(declared);
          if (real !== declared) throw new Error("Workspace 内有符号链接挂载，请先移除链接");
          const top = fs.realpathSync(git(real, "rev-parse", "--show-toplevel"));
          if (!inside(root, top)) throw new Error("挂载目录并非独立仓库，拒绝清理");
          repositories.add(top);
        }
        const repos = [...repositories];
        const metadata: string[] = [];
        const extraFiles: string[] = [];
        const warnings: string[] = [];
        const isFinderMetadata = (p: string) =>
          path.basename(p) === ".DS_Store" && fs.lstatSync(p).isFile();
        const otherMounts = db
          .prepare("SELECT folder_path FROM workspace_repositories WHERE workspace_id<>?")
          .all(id) as { folder_path: string }[];
        if (
          otherMounts.some((m) => {
            try {
              const p = fs.realpathSync(m.folder_path);
              return p === root || inside(root, p);
            } catch {
              return false;
            }
          })
        )
          throw new Error("目录仍被其他 Workspace 挂载，请先解除引用");
        // No unknown files (including ignored files) are silently discarded.
        const inspect = (directory: string) => {
          for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const p = path.join(directory, entry.name);
            if (p === file || repos.includes(p)) continue;
            if (isFinderMetadata(p)) {
              metadata.push(p);
              continue;
            }
            if (entry.isFile()) {
              extraFiles.push(p);
              warnings.push(`Workspace 包含额外文件，继续删除将丢弃：${p}`);
              continue;
            }
            if (entry.isDirectory() && repos.some((r) => inside(p, r))) inspect(p);
            else throw new Error(`目录包含额外文件，请先处理：${p}`);
          }
        };
        inspect(root);
        const plans = repos.map((repo) => {
          let changedFiles = 0;
          for (const entry of git(
            repo,
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=all",
            "--ignored",
          )
            .split("\0")
            .filter(Boolean)) {
            const p = path.resolve(repo, entry.slice(3));
            if (
              (entry.startsWith("?? ") || entry.startsWith("!! ")) &&
              inside(repo, p) &&
              isFinderMetadata(p)
            )
              metadata.push(p);
            else changedFiles += 1;
          }
          if (changedFiles)
            warnings.push(`${repo} 存在未提交、未跟踪或忽略文件，继续删除将丢弃这些本地内容。`);
          const common = fs.realpathSync(
            git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
          );
          if (repos.some((r) => r !== repo && inside(r, repo)))
            throw new Error("不支持嵌套仓库清理");
          if (inside(root, common) && common !== path.join(repo, ".git"))
            throw new Error("Git 公共目录位于其他待删除目录内，请手动处理");
          const linked = common !== path.join(repo, ".git");
          // Linked worktrees share refs/stashes with their source repository; these survive removal.
          if (
            git(
              repo,
              "rev-list",
              "--max-count=1",
              "HEAD",
              ...(!linked ? ["--branches", "--tags"] : []),
              "--not",
              "--remotes",
            )
          )
            warnings.push(
              `${repo} 存在未推送提交或无法确认远端备份。继续删除会清理工作目录，Git 提交将保留在源仓库或本地 Git 备份中。`,
            );
          if (!linked && git(repo, "stash", "list"))
            warnings.push(`${repo} 存在 stash，将随 Git 数据备份保留，工作目录仍会删除。`);
          if (
            !linked &&
            git(repo, "worktree", "list", "--porcelain")
              .split("\n")
              .filter((l) => l.startsWith("worktree ")).length > 1
          )
            throw new Error("仓库仍有其他 worktree，不能删除其主仓库");
          if (git(repo, "worktree", "list", "--porcelain").includes("\nlocked"))
            throw new Error("仓库有锁定的 worktree，请先解锁");
          return { repo, common, linked };
        });
        if (warnings.length && !discardChanges) return { requiresConfirmation: true, warnings };
        // Pin detached HEADs before removing linked worktrees so local commits stay reachable.
        for (const plan of plans.filter((p) => p.linked)) {
          if (!git(plan.repo, "branch", "--show-current")) {
            const head = git(plan.repo, "rev-parse", "HEAD");
            git(plan.repo, "update-ref", `refs/workbench-deleted/${id}/${head}`, head);
          }
        }
        // Preserve independent clones' Git history and branch refs before removing working files.
        for (const plan of plans.filter((p) => !p.linked)) {
          const backup = path.join(
            context.dataDirectory,
            "deleted-workspace-git",
            id,
            String(Date.now()),
            path.relative(root, plan.repo),
          );
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.cpSync(plan.common, backup, { recursive: true, errorOnExist: true, force: false });
        }
        // Only remove recognized metadata once every repository has passed validation.
        for (const p of metadata) {
          if (!isFinderMetadata(p)) throw new Error(`文件类型已变化，取消清理：${p}`);
          fs.unlinkSync(p);
        }
        for (const p of extraFiles) {
          if (!fs.lstatSync(p).isFile()) throw new Error(`文件类型已变化，取消清理：${p}`);
          fs.unlinkSync(p);
        }
        for (const plan of plans) {
          if (plan.linked)
            git(
              parent,
              "--git-dir=" + plan.common,
              "worktree",
              "remove",
              ...(discardChanges ? ["--force"] : []),
              plan.repo,
            );
          else fs.rmSync(plan.repo, { recursive: true });
        }
        // rmdir, not recursive rm: concurrent or unexpected new files are preserved.
        fs.unlinkSync(file);
        const removeEmpty = (directory: string) => {
          for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (entry.isDirectory()) removeEmpty(path.join(directory, entry.name));
          }
          fs.rmdirSync(directory);
        };
        removeEmpty(root);
      }
      db.prepare("DELETE FROM workspaces WHERE id=?").run(id);
      return { deleted: true };
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : "清理失败，请检查目录后重试" });
    }
  });
}
