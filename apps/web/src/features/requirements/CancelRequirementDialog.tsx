import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { type Requirement } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function CancelRequirementDialog({ requirement }: { requirement: Requirement }) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const client = useQueryClient();
  const navigate = useNavigate();
  const cancellation = useMutation({
    mutationFn: () =>
      api<{ cancelled: boolean }>("/requirements/" + requirement.id, {
        method: "DELETE",
        body: JSON.stringify({ confirmation }),
      }),
    onSuccess: (result) => {
      if (result.cancelled) {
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
        if (!cancellation.isPending) {
          setOpen(value);
          setConfirmation("");
          cancellation.reset();
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button className="repository-delete">取消需求</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content">
          <Dialog.Title>取消需求</Dialog.Title>
          <Dialog.Description>
            将需求 {requirement.key} 及其关联 Workspace
            移入归档中心，状态变为「需求取消」。不会删除需求内容、
            验收项、版本关联或任何本地目录；之后可以在归档中心恢复。
          </Dialog.Description>
          <label>
            输入 {requirement.key} 确认
            <input
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              disabled={cancellation.isPending}
            />
          </label>
          {cancellation.error && <ErrorState error={cancellation.error} />}
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button disabled={cancellation.isPending}>返回</button>
            </Dialog.Close>
            <button
              className="repository-delete"
              disabled={cancellation.isPending || confirmation !== requirement.key}
              onClick={() => cancellation.mutate()}
            >
              {cancellation.isPending ? "取消中…" : "确认取消需求"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
