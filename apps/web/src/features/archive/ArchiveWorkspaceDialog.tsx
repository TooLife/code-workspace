import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";

export function ArchiveWorkspaceDialog({
  workspace,
}: {
  workspace: { id: string; slug: string; archivedAt?: string | null };
}) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const restore = Boolean(workspace.archivedAt);
  const mutation = useMutation({
    mutationFn: () =>
      api("/workspaces/" + workspace.id + (restore ? "/restore" : "/archive"), {
        method: "POST",
        body: "{}",
      }),
    onSuccess: async () => {
      await client.invalidateQueries();
      setOpen(false);
    },
  });
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!mutation.isPending) {
          setOpen(value);
          mutation.reset();
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button type="button">{restore ? "恢复 Workspace" : "归档 Workspace"}</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content archive-dialog">
          <Dialog.Title>
            {restore ? "恢复" : "归档"} {workspace.slug}
          </Dialog.Title>
          <Dialog.Description>
            {restore
              ? "恢复后，这个 Workspace 会重新出现在工作台列表中。"
              : "从工作台列表收起这个未关联需求的 Workspace。虚拟和本地都只改归档状态。"}
          </Dialog.Description>
          <p className="archive-safety">不会删除本地目录、切换 Git 分支或修改 Workspace 文件。</p>
          {mutation.error && <ErrorState error={mutation.error} />}
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button type="button" disabled={mutation.isPending}>
                取消
              </button>
            </Dialog.Close>
            <button
              type="button"
              className="primary"
              disabled={mutation.isPending}
              onClick={() => mutation.mutate()}
            >
              {mutation.isPending ? "处理中…" : restore ? "确认恢复" : "确认归档"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
