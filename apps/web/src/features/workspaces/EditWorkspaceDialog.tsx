import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Job, type Repository, type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { JobPanel } from "../jobs/JobPanel.tsx";
import {
  WorkspaceRepositoryPicker,
  WorkspaceSelectionPreview,
} from "./WorkspaceRepositoryPicker.tsx";
export function EditWorkspaceDialog({ workspace }: { workspace: Workspace }) {
  const virtual = workspace.kind === "virtual";
  type Draft = {
    repositoryId: string;
    branch: string;
    mode: string;
    fromRef: string;
    branchAction: "existing" | "create";
  };
  const [open, setOpen] = useState(false);
  const [jobId, setJobId] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [search, setSearch] = useState("");
  const [activeId, setActiveId] = useState("");
  const repos = useApiQuery<Repository[]>(["repositories"], "/repositories");
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: (body: { repositories: Draft[]; slug: string; description: string }) =>
      api<{ jobId: string }>("/workspaces/" + workspace.id + "/repositories", {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: (job) => setJobId(job.jobId),
  });
  const job = useQuery({
    queryKey: ["job", jobId],
    queryFn: () => api<Job>("/jobs/" + jobId),
    enabled: Boolean(jobId),
    refetchInterval: (query) =>
      ["succeeded", "failed", "cancelled", "interrupted"].includes(query.state.data?.state || "")
        ? false
        : 1000,
  });
  const busy =
    mutation.isPending ||
    Boolean(
      jobId && !["succeeded", "failed", "cancelled", "interrupted"].includes(job.data?.state || ""),
    );
  const active = drafts.find((draft) => draft.repositoryId === activeId);
  const repository = repos.data?.find((repo) => repo.id === activeId);
  const mounted = workspace.repositories.find((repo) => repo.repositoryId === activeId);
  const removed = workspace.repositories.filter(
    (repo) => !drafts.some((draft) => draft.repositoryId === repo.repositoryId),
  );
  function update(changes: Partial<Draft>) {
    setDrafts((items) =>
      items.map((item) => (item.repositoryId === activeId ? { ...item, ...changes } : item)),
    );
  }
  function select(repo: Repository, checked: boolean) {
    if (checked) {
      const mount = workspace.repositories.find((item) => item.repositoryId === repo.id);
      setDrafts((items) => [
        ...items,
        {
          repositoryId: repo.id,
          branch: mount?.branch || "",
          mode: mount?.fromMode === "worktree" ? "worktree" : "checkout",
          fromRef: "",
          branchAction: "existing",
        },
      ]);
      setActiveId(repo.id);
    } else {
      setDrafts((items) => items.filter((item) => item.repositoryId !== repo.id));
      if (activeId === repo.id)
        setActiveId(drafts.find((item) => item.repositoryId !== repo.id)?.repositoryId || "");
    }
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (busy) return;
        setOpen(value);
        if (value) {
          const initial = workspace.repositories.flatMap((repo): Draft[] =>
            repo.repositoryId
              ? [
                  {
                    repositoryId: repo.repositoryId,
                    branch: repo.branch,
                    mode: repo.fromMode === "worktree" ? "worktree" : "checkout",
                    fromRef: "",
                    branchAction: "existing",
                  },
                ]
              : [],
          );
          setDrafts(initial);
          setActiveId(initial[0]?.repositoryId || "");
          setSearch("");
          setJobId("");
          mutation.reset();
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button type="button">编辑 Workspace</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content workspace-editor">
          <header className="we-header">
            <div>
              <Dialog.Title>编辑 Workspace</Dialog.Title>
              <Dialog.Description>选择挂载仓库，再配置创建方式与分支。</Dialog.Description>
            </div>
            <span>{workspace.slug}</span>
          </header>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              mutation.mutate({
                repositories: drafts,
                slug: String(form.get("slug") || "").trim(),
                description: String(form.get("description") || ""),
              });
            }}
          >
            <fieldset className="we-basics" disabled={busy}>
              <label>
                Workspace 名称
                <input
                  name="slug"
                  defaultValue={workspace.slug}
                  pattern={virtual ? undefined : "[A-Za-z0-9][A-Za-z0-9._\\-]{0,79}"}
                  maxLength={80}
                  required
                />
                <small>
                  {virtual
                    ? "仅保存名称，不创建本地目录"
                    : "支持字母、数字、点、下划线和短横线；不更改本地路径"}
                </small>
              </label>
              <label>
                描述
                <input name="description" defaultValue={workspace.description} />
              </label>
            </fieldset>
            <WorkspaceSelectionPreview
              drafts={drafts}
              repositories={repos.data || []}
              mountedRepositories={workspace.repositories}
              activeId={activeId}
              busy={busy}
              setActiveId={setActiveId}
              onRemove={(id) => {
                setDrafts((items) => items.filter((item) => item.repositoryId !== id));
                if (activeId === id)
                  setActiveId(drafts.find((item) => item.repositoryId !== id)?.repositoryId || "");
              }}
            />
            <div className="we-body">
              <WorkspaceRepositoryPicker
                repositories={repos.data || []}
                loading={repos.isLoading}
                drafts={drafts}
                mountedRepositories={workspace.repositories}
                activeId={activeId}
                busy={busy}
                search={search}
                setSearch={setSearch}
                setActiveId={setActiveId}
                select={select}
              />
              <section className="we-config">
                {active && repository ? (
                  <>
                    <div className="we-config-heading">
                      <Icon name="repo" />
                      <div>
                        <h3>{repository.alias}</h3>
                        <p title={mounted?.folderPath || repository.path}>
                          {virtual
                            ? "虚拟登记，保存无需本地仓库路径"
                            : mounted?.folderPath ||
                              repository.path ||
                              (repository.remoteUrl
                                ? "保存时从远程地址拉取"
                                : "请先到仓库管理中配置本地来源")}
                        </p>
                      </div>
                    </div>
                    <fieldset disabled={busy} className="we-fields">
                      <label>
                        挂载方式
                        <select
                          aria-label="挂载方式"
                          value={active.mode}
                          onChange={(event) => update({ mode: event.target.value })}
                        >
                          <option value="checkout">Checkout · 独立仓库副本</option>
                          <option value="worktree">Worktree · 共享 Git 对象</option>
                        </select>
                        {!virtual && mounted && active.mode !== mounted.fromMode && (
                          <small className="we-mode-warning">
                            将创建新的挂载目录并替换引用，原目录保留。目标分支不能被其他 Worktree
                            占用。
                          </small>
                        )}
                        <small>
                          {active.mode === "worktree"
                            ? "共享源仓库的 Git 数据；目标分支不能被其他 Worktree 占用。"
                            : "独立工作目录，不改变源仓库当前分支。"}
                        </small>
                      </label>
                      {mounted && (
                        <div className="we-current">
                          <span>当前分支</span>
                          <code>{mounted.branch || "未记录"}</code>
                          <span>Commit 对比分支</span>
                          <code>{mounted.commitCompareBranch || "production"}</code>
                        </div>
                      )}
                      {!virtual && (
                        <label>
                          分支操作
                          <select
                            value={active.branchAction}
                            onChange={(event) =>
                              update({
                                branchAction: event.target.value as Draft["branchAction"],
                                branch: "",
                                fromRef: "",
                              })
                            }
                          >
                            <option value="existing">使用已有分支</option>
                            <option value="create">创建新分支</option>
                          </select>
                        </label>
                      )}
                      <label>
                        {active.branchAction === "create" ? "新分支名称" : "目标分支"}
                        <input
                          value={active.branch}
                          onChange={(event) => update({ branch: event.target.value })}
                          placeholder="例如 feature/order-detail"
                          required
                        />
                      </label>
                      {active.branchAction === "create" && (
                        <label>
                          From Branch <span className="we-required">必填</span>
                          <input
                            value={active.fromRef}
                            onChange={(event) => update({ fromRef: event.target.value })}
                            placeholder="例如 origin/production"
                            required
                          />
                          <small>新分支从这个分支或提交创建，不使用隐含的默认起点。</small>
                        </label>
                      )}
                    </fieldset>
                  </>
                ) : (
                  <div className="we-empty">
                    <Icon name="repo" />
                    <h3>选择一个仓库</h3>
                    <p>勾选左侧仓库，配置它的挂载方式与分支。</p>
                  </div>
                )}
              </section>
            </div>
            <div className="we-feedback">
              {removed.length > 0 && (
                <p>将移除挂载：{removed.map((repo) => repo.alias).join("、")}。本地目录保留。</p>
              )}
              {repos.error && <ErrorState error={repos.error} />}{" "}
              {mutation.error && <ErrorState error={mutation.error} />}{" "}
              {jobId && (
                <JobPanel
                  jobId={jobId}
                  onDone={() => {
                    setOpen(false);
                    void client.invalidateQueries();
                  }}
                />
              )}
            </div>
            <footer className="we-footer">
              <small>
                {virtual
                  ? "仅更新虚拟登记信息，不创建本地资源或切换分支。"
                  : "保留自定义配置；有未提交改动时停止切换分支。"}
              </small>
              <div>
                <Dialog.Close asChild>
                  <button type="button" disabled={busy}>
                    关闭
                  </button>
                </Dialog.Close>
                <button
                  className="primary"
                  disabled={
                    busy ||
                    repos.isLoading ||
                    Boolean(repos.error) ||
                    drafts.some(
                      (draft) =>
                        !draft.branch.trim() ||
                        (draft.branchAction === "create" && !draft.fromRef.trim()),
                    )
                  }
                >
                  {busy ? "正在更新" : "保存修改"}
                </button>
              </div>
            </footer>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
