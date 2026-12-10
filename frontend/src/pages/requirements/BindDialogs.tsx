import { ApiClientError } from "../../api/client.ts";
import {
  useCreateWorkspace,
  useRepositories,
  useRequirements,
  useUpdateWorkspace,
  useWorkspaces,
} from "../../api/hooks.ts";
import {
  effectiveWorkspaceKind,
  useLocalMounts,
  useLocalSettings,
  useSelectDirectory,
} from "../../api/local.ts";
import type { Requirement } from "../../api/types.ts";
import { useEffect, useRef, useState } from "react";
import { ModalPortal } from "../../components/Ui.tsx";
import { CreateWorkspaceForm, type MountDraft } from "../workbench/WorkbenchPage.tsx";
import { workspaceSlugFrom } from "../workbench/WorkspaceEditorParts.tsx";
import { VirtualWorkspaceDialog } from "./VirtualWorkspaceDialog.tsx";

export function BindRequirementDialog({ workspaceId }: { workspaceId: string }) {
  const requirements = useRequirements(100);
  const update = useUpdateWorkspace();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const items = (requirements.data?.items ?? []).filter(
    (item) =>
      !item.cancelled_at &&
      JSON.stringify(item).toLowerCase().includes(search.trim().toLowerCase()),
  );
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}>
        关联需求
      </button>
    );
  }
  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={() => !update.isPending && setOpen(false)} />
      <div className="dialog-content" role="dialog" aria-label="关联已有需求">
        <h2>关联已有需求</h2>
        <p>一个 Workspace 只属于一个需求，一个需求可以关联多个 Workspace。</p>
        <input
          aria-label="搜索需求"
          placeholder="搜索名称或编号"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <div className="binding-options">
          {items.map((item) => (
            <label className="simple-option" key={item.id}>
              <input
                type="radio"
                name="binding-requirement"
                checked={selected === item.id}
                onChange={() => setSelected(item.id)}
              />
              <span>
                {item.key} · {item.title}
              </span>
            </label>
          ))}
        </div>
        {requirements.data && !items.length ? <p>没有可关联的需求。</p> : null}
        <div className="dialog-actions">
          <button type="button" disabled={update.isPending} onClick={() => setOpen(false)}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={!selected || update.isPending}
            onClick={() =>
              update.mutate(
                { id: workspaceId, requirement_id: selected },
                { onSuccess: () => setOpen(false) },
              )
            }
          >
            {update.isPending ? "绑定中" : "确认绑定"}
          </button>
        </div>
      </div>
    </ModalPortal>
  );
}

export function BindWorkspaceDialog({ requirementId }: { requirementId: string }) {
  const workspaces = useWorkspaces(100);
  const update = useUpdateWorkspace();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const items = (workspaces.data?.items ?? []).filter(
    (item) =>
      !item.requirement_id &&
      !item.archived_at &&
      JSON.stringify(item).toLowerCase().includes(search.trim().toLowerCase()),
  );
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}>
        绑定已有 Workspace
      </button>
    );
  }
  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={() => !update.isPending && setOpen(false)} />
      <div className="dialog-content" role="dialog" aria-label="绑定已有 Workspace">
        <h2>绑定已有 Workspace</h2>
        <p>已有关联的 Workspace 不会出现在列表中。</p>
        <input
          aria-label="搜索 Workspace"
          placeholder="搜索名称或编号"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <div className="binding-options">
          {items.map((item) => (
            <label className="simple-option" key={item.id}>
              <input
                type="radio"
                name="binding-workspace"
                checked={selected === item.id}
                onChange={() => setSelected(item.id)}
              />
              <span>{item.slug}</span>
            </label>
          ))}
        </div>
        {workspaces.data && !items.length ? (
          <p>没有可绑定的 Workspace。已关联其他需求的 Workspace 不会出现。</p>
        ) : null}
        <div className="dialog-actions">
          <button type="button" disabled={update.isPending} onClick={() => setOpen(false)}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={!selected || update.isPending}
            onClick={() =>
              update.mutate(
                { id: selected, requirement_id: requirementId },
                { onSuccess: () => setOpen(false) },
              )
            }
          >
            {update.isPending ? "绑定中" : "确认绑定"}
          </button>
        </div>
      </div>
    </ModalPortal>
  );
}

export function AssociateWorkspaceDialog({
  requirementId,
  requirement,
  onLocalCreated,
}: {
  requirementId: string;
  requirement?: Requirement;
  onLocalCreated?: (workspace: { id: string; slug: string }) => void;
}) {
  const workspaces = useWorkspaces(100);
  const mounts = useLocalMounts();
  const update = useUpdateWorkspace();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"existing" | "record" | "local">("existing");
  const [local, setLocal] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const items = (workspaces.data?.items ?? []).filter(
    (item) =>
      !item.requirement_id &&
      !item.archived_at &&
      JSON.stringify(item).toLowerCase().includes(search.trim().toLowerCase()),
  );
  function openDialog() {
    setMode("existing");
    setLocal(false);
    setSearch("");
    setSelected("");
    update.reset();
    setOpen(true);
  }
  if (!open) {
    return (
      <button type="button" className="primary" onClick={openDialog}>
        关联 Workspace
      </button>
    );
  }
  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={() => !update.isPending && setOpen(false)} />
      <div
        className={
          mode === "existing"
            ? "dialog-content associate-workspace"
            : "dialog-content workspace-editor workspace-creator associate-workspace"
        }
        role="dialog"
        aria-label="关联 Workspace"
      >
        <div className="associate-switch" role="tablist" aria-label="关联方式">
          <button
            type="button"
            aria-pressed={mode === "existing"}
            onClick={() => setMode("existing")}
          >
            已有 Workspace
          </button>
          <button
            type="button"
            aria-pressed={mode !== "existing"}
            onClick={() => setMode(local ? "local" : "record")}
          >
            新建
          </button>
          {mode === "existing" ? null : (
            <label>
              <input
                type="checkbox"
                checked={local}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setLocal(checked);
                  setMode(checked ? "local" : "record");
                }}
              />
              创建本地目录
            </label>
          )}
        </div>
        {mode === "existing" ? (
          <>
            <h2>关联 Workspace</h2>
            <p>选择一个尚未关联需求的 Workspace。一个需求可以关联多个 Workspace。</p>
            <input
              aria-label="搜索 Workspace"
              placeholder="搜索 Workspace"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <div className="binding-options">
              {items.map((item) => (
                <label className="simple-option" key={item.id}>
                  <input
                    type="radio"
                    name="binding-workspace"
                    checked={selected === item.id}
                    onChange={() => setSelected(item.id)}
                  />
                  <span>
                    {item.slug}
                    <small>
                      {effectiveWorkspaceKind(item, mounts.data?.items) === "virtual"
                        ? "虚拟 Workspace"
                        : mounts.data?.items.find((mount) => mount.workspaceId === item.id)
                            ?.workspaceFile || "本地 Workspace"}
                    </small>
                  </span>
                </label>
              ))}
            </div>
            {workspaces.data && !items.length ? (
              <p>没有可绑定的 Workspace。可以改为新建。</p>
            ) : null}
            <div className="dialog-actions">
              <button type="button" disabled={update.isPending} onClick={() => setOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={!selected || update.isPending}
                onClick={() =>
                  update.mutate(
                    { id: selected, requirement_id: requirementId },
                    { onSuccess: () => setOpen(false) },
                  )
                }
              >
                {update.isPending ? "关联中" : "确认关联"}
              </button>
            </div>
          </>
        ) : mode === "local" ? (
          <RequirementLocalCreate
            requirementId={requirementId}
            onDone={() => setOpen(false)}
            onCreated={(workspace) => onLocalCreated?.(workspace)}
          />
        ) : (
          <VirtualWorkspaceDialog
            requirementId={requirementId}
            requirement={requirement}
            embedded
            onDone={() => setOpen(false)}
          />
        )}
      </div>
    </ModalPortal>
  );
}

function RequirementLocalCreate({
  requirementId,
  onDone,
  onCreated,
}: {
  requirementId: string;
  onDone: () => void;
  onCreated: (workspace: { id: string; slug: string }) => void;
}) {
  const requirements = useRequirements(100);
  const workspaces = useWorkspaces(100);
  const repositories = useRepositories(100);
  const settings = useLocalSettings();
  const selectDirectory = useSelectDirectory();
  const create = useCreateWorkspace();
  const seeded = useRef(false);
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [repoSearch, setRepoSearch] = useState("");
  const [activeId, setActiveId] = useState("");
  const [drafts, setDrafts] = useState<MountDraft[]>([]);
  useEffect(() => {
    if (seeded.current || repositories.isLoading) return;
    const requirement = requirements.data?.items.find((item) => item.id === requirementId);
    if (!requirement) return;
    seeded.current = true;
    setSlug((value) =>
      value.trim()
        ? value
        : workspaceSlugFrom(
            requirement.key,
            (workspaces.data?.items ?? []).map((item) => item.slug),
          ),
    );
    setDescription((value) => (value.trim() ? value : requirement.title));
    const next = (requirement.repositories ?? []).map((mapping) => {
      const repository = repositories.data?.items.find((row) => row.id === mapping.repository_id);
      return {
        repositoryId: mapping.repository_id,
        branch: mapping.branch || "",
        fromRef: repository?.commit_compare_branch || "",
        mode: mapping.mode === "checkout" ? ("checkout" as const) : ("worktree" as const),
        subpath: repository?.subpath || "",
      };
    });
    setDrafts(next);
    setActiveId(next[0]?.repositoryId || "");
  }, [
    requirementId,
    requirements.data,
    repositories.data,
    repositories.isLoading,
    workspaces.data,
  ]);
  return (
    <CreateWorkspaceForm
      embedded
      requirementLocked
      slug={slug}
      description={description}
      requirementId={requirementId}
      requirements={requirements.data?.items ?? []}
      repositories={repositories.data?.items ?? []}
      repositoriesLoading={repositories.isLoading}
      root={settings.data?.root || ""}
      drafts={drafts}
      activeId={activeId}
      repoSearch={repoSearch}
      pickingRequirement={false}
      requirementSearch=""
      pickedRequirement=""
      pending={create.isPending}
      error={create.error instanceof ApiClientError ? create.error.message : ""}
      onSlug={setSlug}
      onDescription={setDescription}
      onClose={onDone}
      onSelectDirectory={() => selectDirectory.mutate()}
      onRepoSearch={setRepoSearch}
      onActive={setActiveId}
      onDrafts={setDrafts}
      onPickRequirement={() => undefined}
      onClearRequirement={() => undefined}
      onRequirementSearch={() => undefined}
      onPickedRequirement={() => undefined}
      onCancelRequirement={() => undefined}
      onConfirmRequirement={() => undefined}
      onSubmit={() => {
        const name = slug.trim();
        create.mutate(
          {
            slug: name,
            description,
            kind: "local",
            requirement_id: requirementId,
            repositories: drafts.map((draft) => ({
              repository_id: draft.repositoryId,
              branch: draft.branch.trim() || draft.fromRef.trim(),
              from_ref: draft.fromRef.trim(),
              mode: draft.mode,
              subpath: draft.subpath.trim(),
            })),
          },
          {
            onSuccess: (created) => {
              onCreated({ id: created.id, slug: created.slug || name });
              onDone();
            },
          },
        );
      }}
    />
  );
}
