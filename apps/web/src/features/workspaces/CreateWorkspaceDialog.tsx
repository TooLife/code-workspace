import * as Dialog from "@radix-ui/react-dialog";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Repository, type Requirement } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { assistantAccount } from "../assistant/controller.ts";
import { OptionalRequirementField } from "../requirements/OptionalRequirementField.tsx";
import { draftsFromRequirement, workspaceDefaultsFrom } from "./workspace-draft.ts";
import {
  WorkspaceRepositoryPicker,
  WorkspaceSelectionPreview,
  type WorkspaceSelectionDraft,
} from "./WorkspaceRepositoryPicker.tsx";
export function CreateWorkspaceDialog({
  requirement,
  onCreated,
  materialize = false,
  sourceWorkspaceId,
  inline = false,
  onClose,
}: {
  requirement?: Requirement;
  onCreated: (jobId: string) => void;
  materialize?: boolean;
  sourceWorkspaceId?: string;
  inline?: boolean;
  onClose?: () => void;
}) {
  type Draft = WorkspaceSelectionDraft & { subpath?: string };
  const [open, setOpen] = useState(false);
  const repos = useApiQuery<Repository[]>(["repositories"], "/repositories");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [activeId, setActiveId] = useState("");
  const [search, setSearch] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [linked, setLinked] = useState<Requirement | null>(null);
  const draftKey = "cwm.workspace-draft." + assistantAccount() + "." + (requirement?.id || "new");
  useEffect(() => {
    if (open)
      sessionStorage.setItem(draftKey, JSON.stringify({ drafts, slug, description, linked }));
  }, [open, drafts, slug, description, linked, draftKey]);
  const mutation = useMutation({
    mutationFn: (body: unknown) =>
      api<{ jobId: string }>(
        requirement ? "/requirements/" + requirement.id + "/workspace" : "/workspaces",
        { method: "POST", body: JSON.stringify(body) },
      ),
    onSuccess: ({ jobId }) => {
      sessionStorage.removeItem(draftKey);
      onCreated(jobId);
      setOpen(false);
      onClose?.();
    },
  });
  const pick = useMutation({
    mutationFn: (id: string) => api<Requirement>("/requirements/" + id),
    onSuccess: (detail) => {
      setLinked(detail);
      const defaults = workspaceDefaultsFrom(detail);
      setSlug((value) => (value.trim() ? value : defaults.slug));
      setDescription((value) => (value.trim() ? value : defaults.description));
      setDrafts((items) =>
        items.length ? items : withDefaultFromRef(draftsFromRequirement(detail)),
      );
      setActiveId((current) => current || detail.repositories[0]?.repositoryId || "");
    },
  });
  const creating = mutation.isPending;
  const busy = creating;
  const expectedRepos = requirement || linked;
  const active = drafts.find((draft) => draft.repositoryId === activeId);
  const repository = repos.data?.find((repo) => repo.id === activeId);
  /** Whoever mounts a repository branches from the same base the commit list compares against. */
  function fromRefOf(repositoryId: string) {
    return repos.data?.find((repo) => repo.id === repositoryId)?.commitCompareBranch?.trim() || "";
  }
  function withDefaultFromRef(items: Draft[]) {
    let changed = false;
    const next = items.map((item) => {
      if (item.fromRef.trim()) return item;
      const fromRef = fromRefOf(item.repositoryId);
      if (!fromRef) return item;
      changed = true;
      return { ...item, fromRef };
    });
    return changed ? next : items;
  }
  // The repository list arrives after the dialog opens, so the default is applied once it does.
  useEffect(() => {
    if (repos.data) setDrafts((items) => withDefaultFromRef(items));
  }, [repos.data, open]);
  function reset(next: boolean) {
    if (creating) return;
    setOpen(next);
    if (!next) return;
    const initial = draftsFromRequirement(requirement);
    setDrafts(withDefaultFromRef(initial));
    setActiveId(initial[0]?.repositoryId || "");
    setSearch("");
    const defaults = requirement ? workspaceDefaultsFrom(requirement) : null;
    setSlug(defaults?.slug || "");
    setDescription(defaults?.description || "");
    setLinked(null);
    mutation.reset();
    pick.reset();
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey) || "null");
      if (saved) {
        setDrafts(saved.drafts);
        setSlug(saved.slug);
        setDescription(saved.description);
        setLinked(saved.linked);
      }
    } catch {
      sessionStorage.removeItem(draftKey);
    }
  }
  const inlineReady = useRef(false);
  useEffect(() => {
    if (!inline || inlineReady.current) return;
    inlineReady.current = true;
    reset(true);
  }, [inline, requirement?.id]);
  function update(changes: Partial<Draft>) {
    setDrafts((items) =>
      items.map((item) => (item.repositoryId === activeId ? { ...item, ...changes } : item)),
    );
  }
  function remove(id: string) {
    setDrafts((items) => items.filter((item) => item.repositoryId !== id));
    if (activeId === id)
      setActiveId(drafts.find((item) => item.repositoryId !== id)?.repositoryId || "");
  }
  function select(repo: Repository, checked: boolean) {
    if (!checked) {
      remove(repo.id);
      return;
    }
    const expected = expectedRepos?.repositories.find((item) => item.repositoryId === repo.id);
    setDrafts((items) => [
      ...items,
      {
        repositoryId: repo.id,
        branch: expected?.branch || "",
        fromRef: expected?.fromRef || repo.commitCompareBranch?.trim() || "",
        mode: expected?.mode || "worktree",
        subpath: repo.subpath || "",
      },
    ]);
    setActiveId(repo.id);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    mutation.mutate({
      ...(requirement
        ? { materialize, ...(materialize ? { sourceWorkspaceId } : {}) }
        : { requirementId: linked?.id }),
      slug: slug.trim(),
      description,
      repositories: drafts.map((draft) => ({
        repositoryId: draft.repositoryId,
        branch: draft.branch.trim(),
        fromRef: draft.fromRef.trim(),
        mode: draft.mode,
        subpath: (
          draft.subpath ??
          repos.data?.find((repo) => repo.id === draft.repositoryId)?.subpath ??
          ""
        ).trim(),
      })),
    });
  }
  const editor = (
    <>
      <header className="we-header">
        <div>
          <Dialog.Title>
            {materialize ? "加载虚拟 Workspace 到本地" : "创建 Workspace"}
          </Dialog.Title>
          <Dialog.Description>
            {materialize
              ? "确认仓库来源与分支，拉取远端后创建本地资源。保留需求关联及已有资源。"
              : "选择挂载仓库，再配置创建方式与分支。"}
          </Dialog.Description>
        </div>
      </header>
      <form onSubmit={submit}>
        {!requirement && !materialize && (
          <OptionalRequirementField
            busy={creating || pick.isPending}
            selected={linked}
            onPick={(id) => pick.mutate(id)}
            onClear={() => {
              setLinked(null);
              pick.reset();
            }}
          />
        )}
        <fieldset className="we-basics" disabled={busy}>
          <label>
            Workspace 名称
            <input
              name="slug"
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              pattern={"[A-Za-z0-9][A-Za-z0-9._\\-]{0,79}"}
              required
            />
            <small>支持字母、数字、点、下划线和短横线</small>
          </label>
          <label>
            描述
            <input
              name="description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
        </fieldset>
        <WorkspaceSelectionPreview
          drafts={drafts.map((draft) => ({
            ...draft,
            branch: draft.branch || (draft.mode === "checkout" ? draft.fromRef : ""),
            branchAction: draft.fromRef ? "create" : "existing",
          }))}
          repositories={repos.data || []}
          activeId={activeId}
          busy={busy}
          setActiveId={setActiveId}
          onRemove={remove}
        />
        <div className="we-body">
          <WorkspaceRepositoryPicker
            repositories={repos.data || []}
            loading={repos.isLoading}
            drafts={drafts}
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
                    <p title={repository.path}>
                      {repository.path ||
                        (repository.remoteUrl
                          ? "创建时从远程地址拉取到当前电脑"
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
                    <small>
                      {active.mode === "worktree"
                        ? "共享源仓库的 Git 数据；目标分支不能被其他 Worktree 占用。"
                        : "独立工作目录，不改变源仓库当前分支。"}
                    </small>
                  </label>
                  <label>
                    目标分支
                    <input
                      value={active.branch}
                      onChange={(event) => update({ branch: event.target.value })}
                      placeholder="例如 feature/order-detail"
                    />
                    <small>Worktree 需填写目标分支；Checkout 留空时使用 From Branch。</small>
                  </label>
                  <label>
                    From Branch
                    <input
                      value={active.fromRef}
                      onChange={(event) => update({ fromRef: event.target.value })}
                      placeholder="例如 origin/main"
                    />
                  </label>
                  <details className="we-advanced">
                    <summary>高级选项</summary>
                    <label>
                      Subpath
                      <input
                        value={active.subpath ?? repository.subpath ?? ""}
                        onChange={(event) => update({ subpath: event.target.value })}
                        placeholder="可选，相对目录"
                      />
                      <small>仅挂载仓库中的指定子目录。</small>
                    </label>
                  </details>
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
          {repos.error && <ErrorState error={repos.error} />}{" "}
          {pick.error && <ErrorState error={pick.error} />}{" "}
          {mutation.error && <p role="alert">{mutation.error.message}</p>}
        </div>
        <footer className="we-footer">
          <small>
            {materialize
              ? "未配置本地来源的仓库，请先到仓库管理中补全。"
              : requirement
                ? "创建后自动关联当前需求。该需求已有 Workspace 时会再增加一个。"
                : linked
                  ? "创建后将与 " + linked.key + " 关联，不改写该需求已有仓库映射。"
                  : "创建本地目录与 .code-workspace；不会自动关联需求，可稍后在详情中绑定。"}
          </small>
          <div>
            <Dialog.Close asChild>
              <button type="button" disabled={busy}>
                取消
              </button>
            </Dialog.Close>
            <button
              className="primary"
              disabled={!drafts.length || creating || repos.isLoading || Boolean(repos.error)}
            >
              {creating ? "提交中" : materialize ? "确认加载到本地" : "创建 Workspace"}
            </button>
          </div>
        </footer>
      </form>
    </>
  );
  if (inline) return editor;
  return (
    <Dialog.Root open={open} onOpenChange={reset}>
      <Dialog.Trigger asChild>
        <button className="primary">{materialize ? "加载到本地" : "创建 Workspace"}</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content workspace-editor workspace-creator">
          {editor}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
