import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function DeleteWorkspaceDialog({ workspace }: { workspace: Workspace }) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const client = useQueryClient();
  const navigate = useNavigate();
  const deletion = useMutation({
    mutationFn: (discardChanges: boolean) =>
      api<{ deleted?: boolean; requiresConfirmation?: boolean; warnings?: string[] }>(
        "/workspaces/" + workspace.id,
        {
          method: "DELETE",
          body: JSON.stringify({
            confirmation,
            discardChanges,
            localOnly: workspace.kind !== "virtual",
          }),
        },
      ),
    onSuccess: (result) => {
      if (result.requiresConfirmation) {
        setWarnings(result.warnings || []);
        return;
      }
      if (result.deleted) {
        setOpen(false);
        client.invalidateQueries();
        navigate("/workspaces", { replace: true });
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
          setWarnings([]);
          deletion.reset();
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button className="repository-delete">
          {workspace.kind === "virtual" ? "删除共享定义" : "移除本机副本"}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content">
          <Dialog.Title>
            {workspace.kind === "virtual" ? "删除共享定义" : "移除本机副本"}
          </Dialog.Title>
          <Dialog.Description>
            {workspace.kind === "virtual"
              ? "删除虚拟 Workspace 记录，不影响关联需求。"
              : "移除当前电脑的 Workspace 目录。共享定义、其他设备副本、Git 分支和关联需求保留。发现本地修改、未推送提交或 stash 时会再次确认。"}
          </Dialog.Description>
          {workspace.kind !== "virtual" && (
            <p style={{ overflowWrap: "anywhere" }}>
              清理目录：{workspace.filePath.replace(/[/\\][^/\\]+$/, "")}
              <br />
              <small>
                独立克隆仓库的 Git 数据将备份至当前电脑的 .cwm-assistant/deleted-workspace-git。
              </small>
            </p>
          )}
          <label>
            输入 {workspace.slug} 确认
            <input
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              disabled={deletion.isPending}
            />
          </label>
          {deletion.error && <ErrorState error={deletion.error} />}
          {warnings.length > 0 && (
            <div role="alert" style={{ overflowWrap: "anywhere" }}>
              <strong>删除前请确认以下风险</strong>
              {warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
              <p>这些工作文件不会备份，删除后无法通过 Git 恢复。确定丢弃并继续吗？</p>
            </div>
          )}
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button disabled={deletion.isPending}>取消</button>
            </Dialog.Close>
            <button
              className="repository-delete"
              disabled={deletion.isPending || confirmation !== workspace.slug}
              onClick={() => deletion.mutate(warnings.length > 0)}
            >
              {deletion.isPending ? "删除中…" : warnings.length ? "确认风险并继续删除" : "确认删除"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
