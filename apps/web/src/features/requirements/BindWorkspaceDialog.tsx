import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { type Requirement, type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function BindWorkspaceDialog({
  requirementId,
  workspaceId,
}: {
  requirementId?: string;
  workspaceId?: string;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const choices = useQuery({
    queryKey: [requirementId ? "workspaces" : "requirements"],
    queryFn: () =>
      api<Array<Workspace & Requirement>>(requirementId ? "/workspaces" : "/requirements"),
    enabled: open,
  });
  const mutation = useMutation({
    mutationFn: () =>
      api("/requirements/" + (requirementId || selected) + "/workspace", {
        method: "PUT",
        body: JSON.stringify({ workspaceId: workspaceId || selected }),
      }),
    onSuccess: async () => {
      await client.invalidateQueries();
      setOpen(false);
    },
  });
  const items = (choices.data || []).filter(
    (item) =>
      !(requirementId && item.requirementId) &&
      JSON.stringify(item).toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button type="button">{requirementId ? "绑定已有 Workspace" : "关联需求"}</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content">
          <Dialog.Title>{requirementId ? "绑定已有 Workspace" : "关联已有需求"}</Dialog.Title>
          <Dialog.Description>
            一个 Workspace 只属于一个需求，一个需求可以关联多个 Workspace。已有关联的 Workspace
            不会出现在列表中。
          </Dialog.Description>
          <input
            placeholder="搜索名称或编号"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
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
                  {requirementId ? item.slug : item.key + " · " + item.title}
                  <small>{requirementId ? item.filePath : item.workspaceSlug}</small>
                </span>
              </label>
            ))}
          </div>
          {!items.length && (
            <p>
              {requirementId
                ? "没有可绑定的 Workspace。已关联其他需求的 Workspace 不会出现。"
                : "没有可关联的需求。"}
            </p>
          )}
          {choices.error && <ErrorState error={choices.error} />}{" "}
          {mutation.error && <ErrorState error={mutation.error} />}
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button>取消</button>
            </Dialog.Close>
            <button
              className="primary"
              disabled={!selected || mutation.isPending}
              onClick={() => mutation.mutate()}
            >
              {mutation.isPending ? "绑定中" : "确认绑定"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
