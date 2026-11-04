import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/client";
import { type Job, type Repository, type Requirement, type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { JOB_DONE, JobPanel } from "../jobs/JobPanel.tsx";
import { workspaceDefaultsFrom } from "../workspaces/workspace-draft.ts";
import {
  WorkspaceRepositoryPicker,
  WorkspaceSelectionPreview,
  type WorkspaceSelectionDraft,
} from "../workspaces/WorkspaceRepositoryPicker.tsx";
export function VirtualWorkspaceDialog({
  requirement,
  compact = false,
  createOnly = false,
  inline = false,
  onClose,
}: {
  requirement: Requirement;
  compact?: boolean;
  createOnly?: boolean;
  inline?: boolean;
  onClose?: () => void;
}) {
  type Draft = WorkspaceSelectionDraft;
  const client = useQueryClient();
  const virtualId =
    !createOnly && requirement.workspaceId && requirement.workspaceKind !== "local"
      ? requirement.workspaceId
      : "";
  const [open, setOpen] = useState(false);
  const visible = inline || open;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("");
  const [parseErrors, setParseErrors] = useState<string[]>([]);
  const [recognizeOpen, setRecognizeOpen] = useState(false);
  const [activeId, setActiveId] = useState("");
  const [jobId, setJobId] = useState("");
  const seeded = useRef(false);
  const repos = useQuery({
    queryKey: ["repositories"],
    queryFn: () => api<Repository[]>("/repositories"),
    enabled: visible,
  });
  const embedded = requirement.workspace?.kind === "virtual" ? requirement.workspace : undefined;
  const workspaceQuery = useQuery({
    queryKey: ["workspace", virtualId],
    queryFn: () => api<Workspace>("/workspaces/" + virtualId),
    enabled: visible && Boolean(virtualId) && !embedded,
  });
  const virtualWorkspace =
    embedded || (workspaceQuery.data?.kind === "virtual" ? workspaceQuery.data : undefined);
  const mutation = useMutation({
    mutationFn: () => {
      const repositories = drafts.map((draft) => ({
        repositoryId: draft.repositoryId,
        branch: draft.branch.trim(),
        mode: draft.mode,
        branchAction: "existing" as const,
        fromRef: "",
      }));
      if (virtualId)
        return api<{ jobId: string }>("/workspaces/" + virtualId + "/repositories", {
          method: "PUT",
          body: JSON.stringify({ slug: name.trim(), description, repositories }),
        });
      return api("/requirements/" + requirement.id + "/virtual-workspace", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), description, repositories }),
      }).then(() => ({ jobId: "" }));
    },
    onSuccess: async (result) => {
      if (result.jobId) setJobId(result.jobId);
      else {
        await client.invalidateQueries();
        setOpen(false);
        onClose?.();
      }
    },
  });
  const job = useQuery({
    queryKey: ["job", jobId],
    queryFn: () => api<Job>("/jobs/" + jobId),
    enabled: Boolean(jobId),
    refetchInterval: (query) => (JOB_DONE.has(String(query.state.data?.state)) ? false : 1000),
  });
  const busy = mutation.isPending || Boolean(jobId && !JOB_DONE.has(String(job.data?.state)));
  const waitingWorkspace = Boolean(
    virtualId && !virtualWorkspace && (workspaceQuery.isLoading || workspaceQuery.isFetching),
  );
  const active = drafts.find((draft) => draft.repositoryId === activeId);
  const repository = repos.data?.find((repo) => repo.id === activeId);
  useEffect(() => {
    if (!visible) {
      seeded.current = false;
      return;
    }
    if (virtualId && !virtualWorkspace) return;
    if (seeded.current) return;
    seeded.current = true;
    const initial = (virtualWorkspace?.repositories || []).flatMap((repo): Draft[] =>
      repo.repositoryId
        ? [
            {
              repositoryId: repo.repositoryId,
              branch: repo.branch || "",
              mode: repo.fromMode === "checkout" ? "checkout" : "worktree",
              fromRef: "",
              branchAction: "existing",
            },
          ]
        : [],
    );
    setDrafts(initial);
    setActiveId(initial[0]?.repositoryId || "");
    const defaults = workspaceDefaultsFrom(requirement);
    setName(virtualWorkspace?.slug || defaults.slug);
    setDescription(virtualWorkspace ? virtualWorkspace.description || "" : defaults.description);
    setSearch("");
    setSource("");
    setParseErrors([]);
    setRecognizeOpen(false);
    setJobId("");
    mutation.reset();
  }, [
    visible,
    virtualId,
    virtualWorkspace,
    requirement.key,
    requirement.title,
    requirement.workspaces,
    mutation,
  ]);
  function recognize() {
    const invalid: string[] = [];
    const matched: Array<{ repositoryId: string; branch: string }> = [];
    const branches = new Map<string, string>();
    source.split(/\r?\n/).forEach((line, index) => {
      const text = line.trim();
      if (!text) return;
      const match = text.match(
        /^([^\s():：（）]+)\s*(?:[（(]\s*([^()（）]+)\s*[)）]|[:：]\s*(.+))$/,
      );
      if (!match) {
        invalid.push("第 " + (index + 1) + " 行无法识别：" + text);
        return;
      }
      const alias = match[1].trim(),
        branch = (match[2] || match[3]).trim();
      const registered = repos.data?.find((repo) => repo.alias === alias);
      if (!registered) {
        invalid.push(alias + " 不是已登记仓库，请从左侧列表选择");
        return;
      }
      const previous = branches.get(registered.id);
      if (previous && previous !== branch) invalid.push(alias + " 出现多个分支，已使用 " + branch);
      branches.set(registered.id, branch);
      const at = matched.findIndex((item) => item.repositoryId === registered.id);
      if (at >= 0) matched[at] = { repositoryId: registered.id, branch };
      else matched.push({ repositoryId: registered.id, branch });
    });
    setParseErrors(invalid);
    if (!matched.length) return;
    setDrafts((items) => {
      const next = [...items];
      for (const row of matched) {
        const index = next.findIndex((item) => item.repositoryId === row.repositoryId);
        if (index >= 0) next[index] = { ...next[index], branch: row.branch };
        else {
          const current = virtualWorkspace?.repositories.find(
            (item) => item.repositoryId === row.repositoryId,
          );
          next.push({
            repositoryId: row.repositoryId,
            branch: row.branch,
            mode: current?.fromMode === "checkout" ? "checkout" : "worktree",
            fromRef: "",
            branchAction: "existing",
          });
        }
      }
      return next;
    });
    setActiveId(matched[0].repositoryId);
    if (!invalid.length) setRecognizeOpen(false);
  }
  function update(changes: Partial<Draft>) {
    setDrafts((items) =>
      items.map((item) => (item.repositoryId === activeId ? { ...item, ...changes } : item)),
    );
  }
  function select(repo: Repository, checked: boolean) {
    if (!checked) {
      setDrafts((items) => items.filter((item) => item.repositoryId !== repo.id));
      if (activeId === repo.id)
        setActiveId(drafts.find((item) => item.repositoryId !== repo.id)?.repositoryId || "");
      return;
    }
    const current = virtualWorkspace?.repositories.find((item) => item.repositoryId === repo.id);
    setDrafts((items) => [
      ...items,
      {
        repositoryId: repo.id,
        branch: current?.branch || "",
        mode: current?.fromMode === "checkout" ? "checkout" : "worktree",
        fromRef: "",
        branchAction: "existing",
      },
    ]);
    setActiveId(repo.id);
  }
  const editing = Boolean(virtualId);
  const editor = (
    <>
      <header className="we-header">
        <div>
          <Dialog.Title>{editing ? "编辑 Workspace" : "创建 Workspace"}</Dialog.Title>
          <Dialog.Description>
            选择已有仓库并填写分支。只记录虚拟 Workspace，不创建本地目录、不拉取代码。
          </Dialog.Description>
        </div>
        {editing && <span>{virtualWorkspace?.slug || requirement.workspaceSlug}</span>}
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          mutation.mutate();
        }}
      >
        <fieldset className="we-basics" disabled={busy}>
          <label>
            Workspace 名称
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={80}
              required
            />
            <small>仅保存名称，不创建本地目录</small>
          </label>
          <label>
            描述
            <input value={description} onChange={(event) => setDescription(event.target.value)} />
          </label>
        </fieldset>
        <WorkspaceSelectionPreview
          drafts={drafts}
          repositories={repos.data || []}
          mountedRepositories={virtualWorkspace?.repositories}
          activeId={activeId}
          busy={busy || waitingWorkspace}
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
            loading={repos.isLoading || waitingWorkspace}
            drafts={drafts}
            mountedRepositories={virtualWorkspace?.repositories}
            activeId={activeId}
            busy={busy}
            search={search}
            setSearch={setSearch}
            setActiveId={setActiveId}
            select={select}
            headingAction={
              <>
                <button
                  type="button"
                  className="we-recognize-toggle"
                  disabled={busy}
                  onClick={() => setRecognizeOpen(true)}
                >
                  粘贴识别
                </button>
                <Dialog.Root open={recognizeOpen} onOpenChange={setRecognizeOpen}>
                  <Dialog.Portal>
                    <Dialog.Overlay className="dialog-overlay we-recognize-overlay" />
                    <Dialog.Content className="dialog-content we-recognize-dialog">
                      <Dialog.Title>粘贴识别</Dialog.Title>
                      <Dialog.Description>
                        每行一个已登记仓库和分支。识别后填入当前 Workspace，不会按名称新建仓库。
                      </Dialog.Description>
                      <textarea
                        aria-label="仓库与分支"
                        rows={6}
                        value={source}
                        disabled={busy || repos.isLoading}
                        onChange={(event) => {
                          setSource(event.target.value);
                          setParseErrors([]);
                        }}
                        placeholder={
                          "supply-goods-ms(prod_zhh_20260909)\nms-price：feature/llc_prod_20260909"
                        }
                      />
                      {parseErrors.length > 0 && (
                        <div className="we-recognize-errors">
                          {parseErrors.map((error, index) => (
                            <div key={index}>{error}</div>
                          ))}
                        </div>
                      )}
                      <div className="dialog-actions">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setRecognizeOpen(false)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="primary"
                          disabled={busy || repos.isLoading || !source.trim()}
                          onClick={recognize}
                        >
                          识别并预览
                        </button>
                      </div>
                    </Dialog.Content>
                  </Dialog.Portal>
                </Dialog.Root>
              </>
            }
          />
          <section className="we-config">
            {active && repository ? (
              <>
                <div className="we-config-heading">
                  <Icon name="repo" />
                  <div>
                    <h3>{repository.alias}</h3>
                    <p>虚拟登记，保存无需本地仓库路径</p>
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
                    <small>仅记录挂载方式，不会创建本地目录或切换分支。</small>
                  </label>
                  <label>
                    目标分支
                    <input
                      value={active.branch}
                      onChange={(event) => update({ branch: event.target.value })}
                      placeholder="例如 feature/order-detail"
                      required
                    />
                  </label>
                </fieldset>
              </>
            ) : (
              <div className="we-empty">
                <Icon name="repo" />
                <h3>选择一个仓库</h3>
                <p>勾选左侧已有仓库，再填写分支。</p>
              </div>
            )}
          </section>
        </div>
        <div className="we-feedback">
          {repos.error && <ErrorState error={repos.error} />}{" "}
          {workspaceQuery.error && <ErrorState error={workspaceQuery.error} />}{" "}
          {mutation.error && <ErrorState error={mutation.error} />}{" "}
          {jobId && (
            <JobPanel
              jobId={jobId}
              onDone={() => {
                setOpen(false);
                onClose?.();
                void client.invalidateQueries();
              }}
            />
          )}
        </div>
        <footer className="we-footer">
          <small>只能选择仓库页中已登记的仓库，不会按名称新建仓库。</small>
          <div>
            <Dialog.Close asChild>
              <button type="button" disabled={busy}>
                取消
              </button>
            </Dialog.Close>
            <button
              className="primary"
              disabled={
                busy ||
                waitingWorkspace ||
                repos.isLoading ||
                Boolean(repos.error) ||
                !name.trim() ||
                !drafts.length ||
                drafts.some((draft) => !draft.branch.trim())
              }
            >
              {busy ? "保存中" : editing ? "保存修改" : "确认绑定"}
            </button>
          </div>
        </footer>
      </form>
    </>
  );
  if (inline) return editor;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!busy) {
          setOpen(next);
          if (!next) setRecognizeOpen(false);
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button
          type="button"
          className={
            compact
              ? "workspace-link-status binding-trigger " +
                (requirement.workspaceId ? "virtual" : "unlinked")
              : "quick-bind"
          }
          title={editing ? "编辑虚拟绑定" : "快速绑定仓库与分支"}
          aria-label={
            editing
              ? "虚拟关联，点击编辑绑定"
              : requirement.workspaces?.length
                ? "添加虚拟 Workspace"
                : "未关联，点击快速绑定"
          }
        >
          {compact
            ? virtualId
              ? "虚拟关联"
              : "未关联"
            : editing
              ? "编辑虚拟绑定"
              : requirement.workspaces?.length
                ? "添加虚拟 Workspace"
                : "快速绑定"}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content workspace-editor">{editor}</Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
