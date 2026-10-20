import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { type Requirement, type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { CreateWorkspaceDialog } from "../workspaces/CreateWorkspaceDialog.tsx";
import { VirtualWorkspaceDialog } from "./VirtualWorkspaceDialog.tsx";
export function AssociateWorkspaceDialog({
  requirement,
  onCreated,
}: {
  requirement: Requirement;
  onCreated: (jobId: string) => void;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"existing" | "record" | "local">("existing");
  const [local, setLocal] = useState(false);
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const choices = useQuery({
    queryKey: ["workspaces"],
    queryFn: () => api<Workspace[]>("/workspaces"),
    enabled: open && mode === "existing",
  });
  const bind = useMutation({
    mutationFn: () =>
      api("/requirements/" + requirement.id + "/workspace", {
        method: "PUT",
        body: JSON.stringify({ workspaceId: selected }),
      }),
    onSuccess: async () => {
      await client.invalidateQueries();
      setOpen(false);
    },
  });
  const items = (choices.data || []).filter(
    (item) =>
      !item.requirementId && JSON.stringify(item).toLowerCase().includes(search.toLowerCase()),
  );
  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) return;
    setMode("existing");
    setLocal(false);
    setSelected("");
    setSearch("");
    bind.reset();
  }
  function chooseLocal(checked: boolean) {
    setLocal(checked);
    setMode(checked ? "local" : "record");
  }
  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <button type="button" className="primary">
          关联 Workspace
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className={
            mode === "existing"
              ? "dialog-content associate-workspace"
              : "dialog-content workspace-editor workspace-creator associate-workspace"
          }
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
            {mode !== "existing" && (
              <label>
                <input
                  type="checkbox"
                  checked={local}
                  onChange={(event) => chooseLocal(event.target.checked)}
                />
                创建本地目录
              </label>
            )}
          </div>
          {mode === "existing" ? (
            <>
              <Dialog.Title>关联 Workspace</Dialog.Title>
              <Dialog.Description>
                选择一个尚未关联需求的 Workspace。一个需求可以关联多个 Workspace。
              </Dialog.Description>
              <input
                placeholder="搜索 Workspace"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <div className="binding-options">
                {items.map((item) => (
                  <label className="simple-option" key={item.id}>
                    <input
                      type="radio"
                      name="binding"
                      checked={selected === item.id}
                      onChange={() => setSelected(item.id)}
                    />
                    <span>
                      {item.slug}
                      <small>{item.kind === "virtual" ? "虚拟 Workspace" : item.filePath}</small>
                    </span>
                  </label>
                ))}
              </div>
              {!items.length && (
                <p>
                  {choices.isLoading ? "加载 Workspace…" : "没有可绑定的 Workspace。可以改为新建。"}
                </p>
              )}
              {choices.error && <ErrorState error={choices.error} />}
              {bind.error && <ErrorState error={bind.error} />}
              <div className="dialog-actions">
                <Dialog.Close asChild>
                  <button type="button">取消</button>
                </Dialog.Close>
                <button
                  type="button"
                  className="primary"
                  disabled={!selected || bind.isPending}
                  onClick={() => bind.mutate()}
                >
                  {bind.isPending ? "关联中" : "确认关联"}
                </button>
              </div>
            </>
          ) : mode === "record" ? (
            <VirtualWorkspaceDialog
              requirement={requirement}
              createOnly
              inline
              onClose={() => setOpen(false)}
            />
          ) : (
            <CreateWorkspaceDialog
              requirement={requirement}
              inline
              onCreated={onCreated}
              onClose={() => setOpen(false)}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
