import { FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import {
  useCreateWorkspace,
  useRepositories,
  useRequirements,
  useUpdateWorkspace,
  useWorkspaces,
} from "../../api/hooks.ts";
import {
  useLocalSettings,
  useMaterializeLog,
  useMaterializeWorkspace,
  useSelectDirectory,
} from "../../api/local.ts";
import type { Repository, Requirement, WorkspaceDefinition } from "../../api/types.ts";
import { ErrorState, ModalPortal } from "../../components/Ui.tsx";
import {
  WorkspaceEditorHeader,
  WorkspaceFooterStatus,
  WorkspaceRepositoryPicker,
  WorkspaceSelectedReposTable,
  workspaceDefaultsFrom,
  type WorkspaceRepoDraft,
} from "../workbench/WorkspaceEditorParts.tsx";

export function recognizeRepositoryLines(
  source: string,
  repositories: Array<{ id: string; alias: string }>,
) {
  const errors: string[] = [];
  const matched: Array<{ repository_id: string; branch: string }> = [];
  const branches = new Map<string, string>();
  source.split(/\r?\n/).forEach((line, index) => {
    const text = line.trim();
    if (!text) return;
    const match = text.match(/^([^\s():：（）]+)\s*(?:[（(]\s*([^()（）]+)\s*[)）]|[:：]\s*(.+))$/);
    if (!match) {
      errors.push("第 " + (index + 1) + " 行无法识别：" + text);
      return;
    }
    const alias = match[1].trim();
    const branch = (match[2] || match[3]).trim();
    const registered = repositories.find((repository) => repository.alias === alias);
    if (!registered) {
      errors.push(alias + " 不是已登记仓库，请从左侧列表选择");
      return;
    }
    const previous = branches.get(registered.id);
    if (previous && previous !== branch) errors.push(alias + " 出现多个分支，已使用 " + branch);
    branches.set(registered.id, branch);
    const at = matched.findIndex((item) => item.repository_id === registered.id);
    if (at >= 0) matched[at] = { repository_id: registered.id, branch };
    else matched.push({ repository_id: registered.id, branch });
  });
  return { matched, errors };
}

export function VirtualWorkspaceDialog({
  requirementId,
  requirement,
  workspace,
  compact = false,
  embedded = false,
  local = false,
  onDone,
  onLocalCreated,
}: {
  requirementId: string;
  requirement?: Requirement;
  workspace?: WorkspaceDefinition;
  compact?: boolean;
  embedded?: boolean;
  local?: boolean;
  onDone?: () => void;
  onLocalCreated?: (workspace: { id: string; slug: string }) => void;
}) {
  const repositories = useRepositories(100);
  const requirements = useRequirements(100);
  const workspaces = useWorkspaces(100);
  const settings = useLocalSettings();
  const selectDirectory = useSelectDirectory();
  const create = useCreateWorkspace();
  const update = useUpdateWorkspace();
  const materialize = useMaterializeWorkspace();
  const [materializingId, setMaterializingId] = useState("");
  const [logsOpen, setLogsOpen] = useState(false);
  const materializeProgress = useMaterializeLog(materializingId, materialize.isPending);
  const materializeLogs = Array.isArray(materializeProgress.data?.logs)
    ? materializeProgress.data.logs
    : [];
  const editing = Boolean(workspace);
  const [open, setOpen] = useState(false);
  const visible = embedded || open;
  const [recognizing, setRecognizing] = useState(false);
  const [source, setSource] = useState("");
  const [parseErrors, setParseErrors] = useState<string[]>([]);
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [repoSearch, setRepoSearch] = useState("");
  const [batchBranch, setBatchBranch] = useState("");
  const [drafts, setDrafts] = useState<WorkspaceRepoDraft[]>([]);
  const [activeId, setActiveId] = useState("");
  const seeded = useRef(false);
  const defaultsSeeded = useRef(false);

  const repos = repositories.data?.items ?? [];
  const resolvedRequirement =
    requirement ?? requirements.data?.items.find((item) => item.id === requirementId);
  const pending = create.isPending || update.isPending || materialize.isPending;
  const isDraftIncomplete = (draft: WorkspaceRepoDraft) =>
    !(draft.branch.trim() || (local && draft.mode === "checkout" && draft.fromRef.trim()));
  const missingCount = drafts.filter(isDraftIncomplete).length;
  const ready = Boolean(slug.trim()) && drafts.length > 0 && missingCount === 0;
  const error = create.error || update.error;

  useEffect(() => {
    if (!visible) {
      seeded.current = false;
      defaultsSeeded.current = false;
      return;
    }
    if (!seeded.current) {
      seeded.current = true;
      const initial: WorkspaceRepoDraft[] = (workspace?.repositories ?? []).map((item) => ({
        repositoryId: item.repository_id,
        branch: item.branch || "",
        fromRef: item.from_ref || "",
        subpath: item.subpath || "",
        mode: item.mode === "checkout" ? "checkout" : "worktree",
      }));
      setDrafts(initial);
      setActiveId(initial[0]?.repositoryId || "");
      setSlug(workspace?.slug || "");
      setDescription(workspace?.description || "");
      setRepoSearch("");
      setBatchBranch("");
      setSource("");
      setParseErrors([]);
      setRecognizing(false);
      setMaterializingId("");
      setLogsOpen(false);
      create.reset();
      update.reset();
    }
    if (!editing && !defaultsSeeded.current && resolvedRequirement) {
      defaultsSeeded.current = true;
      const defaults = workspaceDefaultsFrom(
        resolvedRequirement,
        (workspaces.data?.items ?? []).map((item) => item.slug),
      );
      setSlug((current) => (current.trim() ? current : defaults.slug));
      setDescription((current) => (current.trim() ? current : defaults.description));
    }
  }, [visible, editing, workspace, resolvedRequirement, workspaces.data, create, update]);

  function close() {
    if (pending) return;
    setOpen(false);
    setRecognizing(false);
    onDone?.();
  }

  function updateDraft(repositoryId: string, changes: Partial<WorkspaceRepoDraft>) {
    setDrafts((items) =>
      items.map((item) => (item.repositoryId === repositoryId ? { ...item, ...changes } : item)),
    );
  }

  function remove(id: string) {
    setDrafts((items) => {
      const next = items.filter((item) => item.repositoryId !== id);
      if (activeId === id) setActiveId(next[0]?.repositoryId || "");
      return next;
    });
  }

  function select(repo: Repository, checked: boolean) {
    if (!checked) {
      remove(repo.id);
      return;
    }
    const current = workspace?.repositories?.find((item) => item.repository_id === repo.id);
    setDrafts((items) => [
      ...items,
      {
        repositoryId: repo.id,
        branch: current?.branch || batchBranch.trim(),
        fromRef: current?.from_ref || (local ? repo.commit_compare_branch || "" : ""),
        subpath: current?.subpath || (local ? repo.subpath || "" : ""),
        mode: current?.mode === "checkout" ? "checkout" : "worktree",
      },
    ]);
    setActiveId(repo.id);
  }

  function applyBatchBranch() {
    const branch = batchBranch.trim();
    if (!branch) return;
    setDrafts((items) => items.map((item) => ({ ...item, branch })));
  }

  function applyRecognized() {
    const result = recognizeRepositoryLines(
      source,
      repos.map((item) => ({ id: item.id, alias: item.alias })),
    );
    setParseErrors(result.errors);
    if (!result.matched.length) return;
    setDrafts((current) => {
      const next = [...current];
      for (const row of result.matched) {
        const index = next.findIndex((item) => item.repositoryId === row.repository_id);
        if (index >= 0) {
          next[index] = { ...next[index], branch: row.branch };
        } else {
          const existing = workspace?.repositories?.find(
            (item) => item.repository_id === row.repository_id,
          );
          const repo = repos.find((item) => item.id === row.repository_id);
          next.push({
            repositoryId: row.repository_id,
            branch: row.branch,
            fromRef: local ? repo?.commit_compare_branch || "" : "",
            subpath: local ? repo?.subpath || "" : "",
            mode: existing?.mode === "checkout" ? "checkout" : "worktree",
          });
        }
      }
      return next;
    });
    setActiveId(result.matched[0].repository_id);
    if (!result.errors.length) setRecognizing(false);
  }

  if (!visible) {
    return (
      <button
        type="button"
        className={
          compact
            ? "workspace-link-status binding-trigger " + (editing ? "virtual" : "unlinked")
            : "quick-bind"
        }
        title={editing ? "编辑虚拟绑定" : "快速绑定仓库与分支"}
        aria-label={
          compact ? (editing ? "虚拟关联，点击编辑绑定" : "未关联，点击快速绑定") : undefined
        }
        onClick={() => setOpen(true)}
      >
        {compact ? (editing ? "虚拟关联" : "未关联") : editing ? "编辑虚拟绑定" : "快速绑定"}
      </button>
    );
  }

  const editor = (
    <>
      <WorkspaceEditorHeader
        title={editing ? "编辑 Workspace" : "创建 Workspace"}
        modeLabel={local ? "本地挂载" : "虚拟登记"}
        modeTone={local ? "local" : "virtual"}
        onClose={embedded ? undefined : close}
        pending={pending}
        context={
          local ? (
            <div className="we-ctx-dir" title={settings.data?.root || "未选择工作目录"}>
              <FolderOpen size={12} />
              <code className="we-ctx-dir-path">{settings.data?.root || "未选择工作目录"}</code>
              <button
                type="button"
                className="we-meta-pill-btn"
                disabled={pending}
                onClick={() => selectDirectory.mutate()}
              >
                选择工作目录
              </button>
            </div>
          ) : undefined
        }
      />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const body = {
            slug: slug.trim(),
            description,
            repositories: drafts.map((draft) => ({
              repository_id: draft.repositoryId,
              branch:
                draft.branch.trim() || (draft.mode === "checkout" ? draft.fromRef.trim() : ""),
              from_ref: draft.fromRef.trim(),
              subpath: draft.subpath.trim(),
              mode: draft.mode,
            })),
          };
          const finish = () => {
            setOpen(false);
            setRecognizing(false);
            onDone?.();
          };
          if (workspace) {
            update.mutate({ id: workspace.id, ...body }, { onSuccess: finish });
            return;
          }
          create.mutate(
            { ...body, kind: local ? "local" : "virtual", requirement_id: requirementId },
            {
              onSuccess: (created) => {
                if (!local) {
                  finish();
                  return;
                }
                if (onLocalCreated) {
                  onLocalCreated({ id: created.id, slug: created.slug || slug.trim() });
                  finish();
                  return;
                }
                setMaterializingId(created.id);
                materialize.mutate(created.id, {
                  onSuccess: () => {
                    setMaterializingId("");
                    finish();
                  },
                });
              },
            },
          );
        }}
      >
        <fieldset className="we-basics" disabled={pending}>
          <label>
            <span className="we-basic-label-row">
              <span>Workspace 名称</span>
              <small>字母、数字、. _ -</small>
            </span>
            <input
              name="slug"
              aria-label="Workspace 名称"
              placeholder="例如 requirement-39001"
              title="支持字母、数字、点、下划线和短横线"
              value={slug}
              maxLength={80}
              required
              pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,79}"
              onChange={(event) => setSlug(event.target.value)}
            />
          </label>
          <label>
            <span className="we-basic-label-row">
              <span>描述</span>
            </span>
            <input
              name="description"
              aria-label="描述"
              placeholder="简述本次开发目标（选填）"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
        </fieldset>
        <div className="we-body">
          <WorkspaceRepositoryPicker
            repositories={repos}
            loading={repositories.isLoading}
            selectedIds={drafts.map((draft) => draft.repositoryId)}
            mountedIds={(workspace?.repositories ?? []).map((item) => item.repository_id)}
            activeId={activeId}
            busy={pending}
            search={repoSearch}
            onSearch={setRepoSearch}
            onActive={setActiveId}
            onSelect={select}
            onSelectMany={(reposToAdd) => {
              const existingIds = new Set(drafts.map((d) => d.repositoryId));
              const fallbackBranch = batchBranch.trim();
              const additions: WorkspaceRepoDraft[] = reposToAdd
                .filter((repo) => !existingIds.has(repo.id))
                .map((repo) => ({
                  repositoryId: repo.id,
                  branch: fallbackBranch,
                  fromRef: local ? repo.commit_compare_branch || "" : "",
                  subpath: local ? repo.subpath || "" : "",
                  mode: "worktree",
                }));
              if (!additions.length) return;
              setDrafts((current) => [...current, ...additions]);
              setActiveId(additions[0].repositoryId);
            }}
            onDeselectMany={(idsToRemove) => {
              const removing = new Set(idsToRemove);
              setDrafts((current) => {
                const next = current.filter((item) => !removing.has(item.repositoryId));
                if (removing.has(activeId)) setActiveId(next[0]?.repositoryId || "");
                return next;
              });
            }}
            headingAction={
              local ? undefined : (
                <button
                  type="button"
                  className="we-recognize-toggle"
                  disabled={pending}
                  onClick={() => setRecognizing(true)}
                >
                  粘贴识别
                </button>
              )
            }
          />
          <WorkspaceSelectedReposTable
            drafts={drafts}
            repositories={repos}
            originalModes={Object.fromEntries(
              (workspace?.repositories ?? []).map((item) => [
                item.repository_id,
                item.mode || "worktree",
              ]),
            )}
            activeId={activeId}
            batchBranch={batchBranch}
            onBatchBranchChange={setBatchBranch}
            onApplyBatchBranch={applyBatchBranch}
            pending={pending}
            isLocal={local}
            isEdit={editing}
            showLocalClone={local}
            allowCheckoutEmptyBranch={local}
            isDraftIncomplete={isDraftIncomplete}
            onActive={setActiveId}
            onChangeDraft={updateDraft}
            onRemove={remove}
            onClearAll={() => {
              setDrafts([]);
              setActiveId("");
            }}
          />
        </div>
        <div className="we-feedback">
          {repositories.isError ? (
            <ErrorState
              compact
              title="仓库列表加载失败"
              error={repositories.error}
              onRetry={() => void repositories.refetch()}
            />
          ) : null}
          {error instanceof ApiClientError ? <p role="alert">{error.message}</p> : null}
          {materialize.error instanceof ApiClientError ? (
            <p role="alert">{materialize.error.message}</p>
          ) : null}
          {materialize.isPending || materializeLogs.length ? (
            <article className="job-panel">
              <button
                type="button"
                className="job-progress"
                aria-expanded={logsOpen}
                onClick={() => setLogsOpen((value) => !value)}
              >
                <i className={materialize.isPending ? "running" : "pending"} />
                <strong>{materialize.isPending ? "进行中" : "排队中"}</strong>
                <span>{materializeLogs.at(-1) || "等待开始"}</span>
                <small>{logsOpen ? "收起日志" : "查看日志"}</small>
              </button>
              {logsOpen ? (
                <div className="job-logs">
                  {materializeLogs.length ? (
                    materializeLogs.map((line, index) => <code key={index}>{line}</code>)
                  ) : (
                    <code>暂无日志</code>
                  )}
                </div>
              ) : null}
            </article>
          ) : null}
        </div>
        <footer className="we-footer">
          <WorkspaceFooterStatus
            count={drafts.length}
            missingCount={missingCount}
            note={
              local ? "创建后自动关联当前需求。该需求已有 Workspace 时会再增加一个。" : undefined
            }
          />
          <div>
            <button type="button" disabled={pending} onClick={close}>
              取消
            </button>
            <button
              className="primary"
              disabled={
                pending ||
                repositories.isLoading ||
                repositories.isError ||
                !ready ||
                (local && !settings.data?.root)
              }
            >
              {materialize.isPending
                ? "进行中"
                : pending
                  ? "保存中"
                  : editing
                    ? "保存修改"
                    : local
                      ? "确认加载到本地"
                      : "确认绑定"}
            </button>
          </div>
        </footer>
      </form>
    </>
  );

  const paste = recognizing ? (
    <ModalPortal>
      <div
        className="dialog-overlay we-recognize-overlay"
        onClick={() => !pending && setRecognizing(false)}
      />
      <div className="dialog-content we-recognize-dialog" role="dialog" aria-label="粘贴识别">
        <h2>粘贴识别</h2>
        <p>每行一个已登记仓库和分支。识别后填入当前 Workspace，不会按名称新建仓库。</p>
        <textarea
          aria-label="仓库与分支"
          rows={6}
          value={source}
          disabled={pending || repositories.isLoading}
          onChange={(event) => {
            setSource(event.target.value);
            setParseErrors([]);
          }}
          placeholder={"supply-goods-ms(prod_zhh_20260909)\nms-price：feature/llc_prod_20260909"}
        />
        {parseErrors.length > 0 ? (
          <div className="we-recognize-errors">
            {parseErrors.map((message, index) => (
              <div key={index}>{message}</div>
            ))}
          </div>
        ) : null}
        <div className="dialog-actions">
          <button type="button" disabled={pending} onClick={() => setRecognizing(false)}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={pending || repositories.isLoading || !source.trim()}
            onClick={applyRecognized}
          >
            识别并预览
          </button>
        </div>
      </div>
    </ModalPortal>
  ) : null;

  if (embedded) {
    return (
      <>
        {editor}
        {paste}
      </>
    );
  }
  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={close} />
      <div
        className="dialog-content workspace-editor workspace-creator"
        role="dialog"
        aria-label={editing ? "编辑 Workspace" : "创建 Workspace"}
      >
        {editor}
      </div>
      {paste}
    </ModalPortal>
  );
}
