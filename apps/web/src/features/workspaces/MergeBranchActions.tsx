import * as Dialog from "@radix-ui/react-dialog";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";

const TARGETS = ["test", "staging"] as const;
type MergeTarget = (typeof TARGETS)[number];
type MergeResult =
  | { status: "merged"; source: string; target: MergeTarget; commit: string }
  | { status: "contained"; source: string; target: MergeTarget }
  | { status: "conflict"; source: string; target: MergeTarget; files: string[] };

export function MergeBranchActions({
  workspaceId,
  mountIndex,
  alias,
  branch,
}: {
  workspaceId: string;
  mountIndex: number;
  alias: string;
  branch: string;
}) {
  const [target, setTarget] = useState<MergeTarget | null>(null);
  const source = branch.replace(/^origin\//, "");
  return (
    <div className="mount-merge">
      {TARGETS.map((name) => (
        <button
          key={name}
          type="button"
          disabled={!source || source === name}
          title={source === name ? "当前分支已是 " + name : "将 " + source + " 合入 " + name}
          onClick={() => setTarget(name)}
        >
          合入 {name}
        </button>
      ))}
      {target && (
        <MergeBranchDialog
          workspaceId={workspaceId}
          mountIndex={mountIndex}
          alias={alias}
          branch={source}
          target={target}
          onClose={() => setTarget(null)}
        />
      )}
    </div>
  );
}

function MergeBranchDialog({
  workspaceId,
  mountIndex,
  alias,
  branch,
  target,
  onClose,
}: {
  workspaceId: string;
  mountIndex: number;
  alias: string;
  branch: string;
  target: MergeTarget;
  onClose: () => void;
}) {
  const merge = useMutation({
    mutationFn: () =>
      api<MergeResult>("/workspaces/" + workspaceId + "/repositories/" + mountIndex + "/merge", {
        method: "POST",
        body: JSON.stringify({ target, branch }),
      }),
  });
  const result = merge.data;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !merge.isPending) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content merge-branch-dialog">
          <Dialog.Title>合入 {target}</Dialog.Title>
          <Dialog.Description>
            {`将 ${alias} 已推送到远程的个人分支 ${branch} 合并进 ${target}。还没推送的个人分支不能合入。不会切换当前检出。`}
          </Dialog.Description>
          {result?.status === "merged" && (
            <p>
              已将 {branch} 合入远端 {target}。
            </p>
          )}
          {result?.status === "contained" && (
            <p>
              {branch} 的提交已在 {target} 中，没有推送。
            </p>
          )}
          {result?.status === "conflict" && (
            <div className="merge-conflict" role="alert">
              <p>合入发生冲突，远端 {target} 未更新。</p>
              <ul>
                {result.files.map((file) => (
                  <li key={file}>
                    <code>{file}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {merge.error && <ErrorState error={merge.error} />}
          <div className="dialog-actions">
            <button type="button" disabled={merge.isPending} onClick={onClose}>
              {result ? "关闭" : "取消"}
            </button>
            {!result && (
              <button
                type="button"
                className="primary"
                disabled={merge.isPending}
                onClick={() => merge.mutate()}
              >
                {merge.isPending ? "正在合入…" : "确认合入"}
              </button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
