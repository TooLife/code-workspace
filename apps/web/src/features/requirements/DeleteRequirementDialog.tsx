import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { type Requirement } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function DeleteRequirementDialog({ requirement }: { requirement: Requirement }) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const client = useQueryClient();
  const navigate = useNavigate();
  const published = requirement.versions?.find((version) => version.publishedAt);
  const deletion = useMutation({
    mutationFn: () =>
      api<{ deleted: boolean }>("/requirements/" + requirement.id, {
        method: "DELETE",
        body: JSON.stringify({ confirmation }),
      }),
    onSuccess: (result) => {
      if (result.deleted) {
        setOpen(false);
        client.invalidateQueries();
        navigate("/requirements", { replace: true });
      }
    },
  });
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!deletion.isPending) {
          setOpen(value);
          setConfirmation("");
          deletion.reset();
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button className="repository-delete">删除需求</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content">
          <Dialog.Title>删除需求</Dialog.Title>
          <Dialog.Description>
            删除需求 {requirement.key} 及其验收项、预期仓库映射和版本关联。关联的本地 Workspace
            会保留并解除绑定；虚拟 Workspace 会一并删除。
          </Dialog.Description>
          {published && <p role="alert">已发布批次 {published.name} 不能删除需求。</p>}
          <label>
            输入 {requirement.key} 确认
            <input
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              disabled={deletion.isPending || Boolean(published)}
            />
          </label>
          {deletion.error && <ErrorState error={deletion.error} />}
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button disabled={deletion.isPending}>取消</button>
            </Dialog.Close>
            <button
              className="repository-delete"
              disabled={
                deletion.isPending || Boolean(published) || confirmation !== requirement.key
              }
              onClick={() => deletion.mutate()}
            >
              {deletion.isPending ? "删除中…" : "确认删除"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
