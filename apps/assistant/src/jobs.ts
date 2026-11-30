import type { LocalJob, LocalOperationIntent } from "@code-workspace/contracts";
import { createWorkspace } from "@code-workspace/runtime";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { signMessage } from "../../../packages/runtime/src/assistant/tokens.ts";
import { runGit } from "../../../packages/runtime/src/git/commands.ts";
import {
  fetchOriginBranchCommit,
  fromBranchName,
} from "../../../packages/runtime/src/git/commits.ts";
import { gitExecution } from "../../../packages/runtime/src/git/context.ts";
import type { WorkspaceInput } from "../../../packages/runtime/src/workspaces/create.ts";
import { editLocalWorkspace } from "../../../packages/runtime/src/workspaces/edit.ts";
import { checkedPath, inside } from "./paths.ts";
import { StateStore, scopeKey, type LocalActivity } from "./state.ts";

import { queueMountReceipt, syncMountReceipts } from "./mount-receipts.ts";
import { relocateMount } from "./mount-relocation.ts";
import { localWorkspace } from "./workspace-files.ts";

export class LocalJobs {
  private tail = Promise.resolve();
  private controllers = new Map<string, AbortController>();
  constructor(readonly store: StateStore) {}

  submit(intent: LocalOperationIntent) {
    const existing = this.store.state.jobs[intent.id];
    if (
      existing &&
      (existing.userId !== intent.userId ||
        existing.workbenchId !== intent.workbenchId ||
        JSON.stringify(existing.intent.definition) !== JSON.stringify(intent.definition))
    )
      throw new Error("同一任务不能更改定义");
    if (existing && ["queued", "running", "succeeded"].includes(existing.state)) return existing;
    const job: LocalJob = {
      id: intent.id,
      workbenchId: intent.workbenchId,
      userId: intent.userId,
      state: "queued",
      intent,
      input: { slug: intent.definition.slug, workspaceId: intent.definition.id },
      logs: existing?.logs || [],
      logOffset: existing?.logOffset || 0,
      pendingSync: false,
      updatedAt: new Date().toISOString(),
    };
    this.store.state.jobs[job.id] = job;
    this.store.save();
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    this.tail = this.tail.then(() => this.execute(job, controller)).catch(() => {});
    return job;
  }

  cancel(id: string) {
    this.controllers.get(id)?.abort();
  }
  busy() {
    return this.controllers.size > 0;
  }
  async idle() {
    await this.tail;
  }
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const key = randomUUID();
    this.controllers.set(key, new AbortController());
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => {},
      () => {},
    );
    try {
      return await result;
    } finally {
      this.controllers.delete(key);
    }
  }
  activity(
    job: LocalActivity,
    fn: (log: (line: string) => void) => Promise<Record<string, unknown>>,
  ) {
    const previous = this.store.state.activities[job.id];
    if (previous) {
      if (
        previous.userId !== job.userId ||
        previous.workbenchId !== job.workbenchId ||
        JSON.stringify(previous.input) !== JSON.stringify(job.input)
      )
        throw new Error("任务身份冲突");
      return previous;
    }
    this.store.state.activities[job.id] = job;
    this.store.save();
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const log = (line: string) => {
      job.logs.push(line.replace(/(https?:\/\/)[^/@\s]+@/g, "$1"));
      this.store.save();
    };
    this.tail = this.tail
      .then(async () => {
        try {
          controller.signal.throwIfAborted();
          job.state = "running";
          this.store.save();
          job.result = await gitExecution.run(
            { executable: this.store.state.git, signal: controller.signal },
            () => fn(log),
          );
          job.state = "succeeded";
        } catch (error) {
          job.error = (error as Error).message;
          job.state = controller.signal.aborted ? "cancelled" : "failed";
        } finally {
          this.controllers.delete(job.id);
          this.store.save();
        }
      })
      .catch(() => {});
    return job;
  }

  private async execute(job: LocalJob, controller: AbortController) {
    const { state } = this.store;
    const log = (line: string) => {
      job.logs.push(line.replace(/(https?:\/\/)[^/@\s]+@/g, "$1"));
      if (job.logs.length > 500) {
        job.logOffset = (job.logOffset || 0) + job.logs.length - 500;
        job.logs = job.logs.slice(-500);
      }
      job.updatedAt = new Date().toISOString();
      this.store.save();
    };
    try {
      controller.signal.throwIfAborted();
      job.state = "running";
      this.store.save();
      await gitExecution.run({ executable: state.git, signal: controller.signal }, async () => {
        const root = fs.realpathSync(state.root);
        const definition = job.intent.definition;
        const mountKey = scopeKey(job.workbenchId, job.userId, definition.id);
        const recorded = state.mounts[mountKey];
        // Only a copy inside the working directory is one the page shows as local. One left at an
        // earlier root is moved here rather than reused, or mounting would report success with
        // nothing under the current directory.
        const existingMount =
          recorded && inside(root, recorded.directory)
            ? recorded
            : recorded && fs.existsSync(recorded.directory)
              ? await relocateMount({ root, mount: recorded, log })
              : undefined;
        if (existingMount !== recorded && existingMount) {
          state.mounts[mountKey] = existingMount;
          this.store.save();
        }
        if (existingMount && definition.revision < existingMount.revision)
          throw new Error("任务定义已过期，请使用当前共享定义重新同步");
        const namespace = path.join(root, ".cwm", job.workbenchId, job.userId);
        checkedPath(root, namespace, false);
        fs.mkdirSync(namespace, { recursive: true });
        const prepared: WorkspaceInput["repositories"] = [];
        for (const repo of definition.repositories) {
          controller.signal.throwIfAborted();
          let source = state.repositories[scopeKey(job.workbenchId, job.userId, repo.repositoryId)];
          if (!source) {
            if (!/^(https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(repo.remoteUrl))
              throw new Error(`${repo.alias} 缺少 HTTPS 或 SSH 远程地址，请先登记本机仓库`);
            source = path.join(namespace, repo.repositoryId);
            checkedPath(root, source, false);
            if (!fs.existsSync(source)) {
              const temporary = source + ".clone-" + randomUUID();
              log("克隆仓库：" + repo.alias);
              // Partial clones remain task-owned; never remove an existing user directory.
              try {
                await runGit(namespace, ["clone", "--", repo.remoteUrl, temporary], {
                  onLog: log,
                  timeoutMs: 600_000,
                });
              } catch (error) {
                // A failed clone still leaves a half-checked-out tree behind. It is ours to remove,
                // and leaving it would strand the retry with a stale directory and wasted space.
                fs.rmSync(temporary, { recursive: true, force: true });
                throw error;
              }
              fs.renameSync(temporary, source);
            }
            if ((await runGit(source, ["config", "--get", "remote.origin.url"])) !== repo.remoteUrl)
              throw new Error("仓库缓存与远程地址不一致");
            state.repositories[scopeKey(job.workbenchId, job.userId, repo.repositoryId)] = source;
            this.store.save();
          }
          if (!fs.existsSync(source)) throw new Error("已登记的本机仓库不存在");
          if (repo.remoteUrl) {
            const configured = (
              await runGit(source, ["config", "--get", "remote.origin.url"])
            ).replace(/(https?:\/\/)[^/@\s]+@/g, "$1");
            if (configured !== repo.remoteUrl)
              throw new Error(repo.alias + " 的本机仓库与共享远程地址不一致，请重新登记本机仓库");
          }
          // Source registration is an explicit separate authorization, not a center-supplied path.
          let fromRef = repo.fromRef;
          if (fromRef) {
            const remoteName = fromBranchName(fromRef);
            const hasOrigin = (await runGit(source, ["remote"])).split("\n").includes("origin");
            if (hasOrigin && remoteName) {
              try {
                await fetchOriginBranchCommit(source, remoteName);
              } catch {
                throw new Error(repo.alias + " 无法同步远端 From Branch：" + fromRef);
              }
              fromRef = "origin/" + remoteName;
            } else {
              const candidates = [fromRef];
              if (!fromRef.startsWith("origin/") && !fromRef.startsWith("refs/"))
                candidates.push("origin/" + fromRef);
              let resolved = "";
              for (const candidate of candidates) {
                try {
                  await runGit(source, [
                    "rev-parse",
                    "--verify",
                    "--end-of-options",
                    candidate + "^{commit}",
                  ]);
                  resolved = candidate;
                  break;
                } catch {
                  /* Try the remote-tracking form. */
                }
              }
              if (!resolved) throw new Error(repo.alias + " 的 From Branch 不存在：" + fromRef);
              fromRef = resolved;
            }
          }
          prepared.push({
            alias: repo.alias,
            sourcePath: source,
            branch: repo.branch,
            fromBranch: fromRef,
            mode: repo.mode,
            subpath: repo.subpath,
          });
        }
        const destination = existingMount?.directory || path.join(root, "cw-" + definition.slug);
        checkedPath(
          existingMount ? path.dirname(existingMount.directory) : root,
          destination,
          false,
        );
        const key = scopeKey(job.workbenchId, job.userId, definition.id);
        const marker = path.join(destination, ".cwm-owner.json");
        if (fs.existsSync(destination)) {
          if (
            (!existingMount && !fs.existsSync(marker)) ||
            (fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, "utf8")).key !== key)
          )
            throw new Error("目录已存在且不属于本任务，请先导入或更换名称");
        } else {
          fs.mkdirSync(destination);
          fs.writeFileSync(marker, JSON.stringify({ key }), { flag: "wx", mode: 0o600 });
        }
        const result = existingMount
          ? await (async () => {
              localWorkspace(
                this.store,
                { workbenchId: job.workbenchId, userId: job.userId },
                definition.id,
              );
              checkedPath(existingMount.directory, existingMount.workspaceFile);
              await editLocalWorkspace({
                id: definition.id,
                parent: path.dirname(existingMount.directory),
                file: existingMount.workspaceFile,
                definition,
                sources: Object.fromEntries(
                  definition.repositories.map((repo, index) => [
                    repo.repositoryId,
                    prepared[index].sourcePath,
                  ]),
                ),
                log,
              });
              return { workspace: existingMount.workspaceFile, path: existingMount.directory };
            })()
          : await createWorkspace(
              {
                parent: root,
                slug: definition.slug,
                description: definition.description,
                repositories: prepared,
              },
              log,
            );
        for (const repo of prepared) {
          const document = JSON.parse(fs.readFileSync(result.workspace, "utf8"));
          const folder = document.folders.find(
            (folder: { name: string }) => folder.name === repo.alias,
          );
          const directory = existingMount
            ? localWorkspace(
                this.store,
                { workbenchId: job.workbenchId, userId: job.userId },
                definition.id,
              ).folders.find((item) => item.name === repo.alias)!.path
            : checkedPath(destination, path.resolve(destination, folder.path));
          const branch = await runGit(directory, ["branch", "--show-current"]);
          if (branch !== repo.branch) throw new Error("本机分支核验失败");
          await runGit(directory, ["rev-parse", "--verify", "HEAD"]);
        }
        state.mounts[key] = {
          workspaceId: definition.id,
          userId: job.userId,
          workbenchId: job.workbenchId,
          revision: definition.revision,
          managedRoot: existingMount ? existingMount.managedRoot : root,
          workspaceFile: result.workspace,
          directory: result.path,
          aliases: definition.repositories.map((repo) => repo.alias),
          verifiedAt: new Date().toISOString(),
        };
        queueMountReceipt(this.store, state.mounts[key], "ready");
        job.result = { workspaceId: definition.id, deviceId: state.identity.id };
        job.state = "succeeded";
        log("本机 Workspace 已核验完成");
      });
    } catch (error) {
      job.state = controller.signal.aborted ? "cancelled" : "failed";
      job.error = (error as Error).message;
      log(job.error);
    } finally {
      this.controllers.delete(job.id);
      job.pendingSync = true;
      this.store.save();
      await this.sync(job);
      await syncMountReceipts(this.store);
    }
  }

  async sync(job: LocalJob) {
    if (!job.pendingSync) return;
    const origin = Object.entries(this.store.state.workbenches).find(
      ([, item]) => item.id === job.workbenchId,
    )?.[0];
    if (!origin) return;
    try {
      const receipt = signMessage(
        {
          operationId: job.id,
          deviceId: this.store.state.identity.id,
          state: job.state,
          revision: job.intent.definition.revision,
        },
        this.store.state.identity.privateKey,
      );
      const response = await fetch(
        origin + "/api/local-operations/" + encodeURIComponent(job.id) + "/receipts",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ receipt }),
          signal: AbortSignal.timeout(5000),
        },
      );
      if (response.ok) {
        job.pendingSync = false;
        this.store.save();
      }
    } catch {
      /* The durable receipt is retried without replaying Git. */
    }
  }
}
