import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import { useArchiveWorkspace, useRestoreWorkspace } from "../../api/hooks.ts";
import { ModalPortal } from "../../components/Ui.tsx";

export function ArchiveWorkspaceButton({
  workspaceId,
  slug,
  mode,
  openNonce,
  hideTrigger = false,
}: {
  workspaceId: string;
  slug: string;
  mode: "archive" | "restore";
  openNonce?: number;
  hideTrigger?: boolean;
}) {
  const archive = useArchiveWorkspace();
  const restore = useRestoreWorkspace();
  const action = mode === "restore" ? restore : archive;
  const [open, setOpen] = useState(false);
  const handledOpenNonceRef = useRef(0);
  const title = mode === "restore" ? "恢复" : "归档";
  const error = action.error instanceof ApiClientError ? action.error.message : "";
  useEffect(() => {
    if (!openNonce || openNonce === handledOpenNonceRef.current) return;
    handledOpenNonceRef.current = openNonce;
    setOpen(true);
  }, [openNonce]);
  return (
    <>
      {hideTrigger ? null : (
        <button type="button" onClick={() => setOpen(true)}>
          {mode === "restore" ? "恢复 Workspace" : "归档 Workspace"}
        </button>
      )}
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !action.isPending && setOpen(false)} />
          <div
            className="dialog-content archive-dialog"
            role="dialog"
            aria-label={title + " " + slug}
          >
            <h2>
              {title} {slug}
            </h2>
            <p>
              {mode === "restore"
                ? "恢复后，这个 Workspace 会重新出现在工作台列表中。"
                : "从工作台列表收起这个未关联需求的 Workspace。虚拟和本地都只改归档状态。"}
            </p>
            <p className="archive-safety">不会删除本地目录、切换 Git 分支或修改 Workspace 文件。</p>
            {error ? <p role="alert">{error}</p> : null}
            <div className="dialog-actions">
              <button type="button" disabled={action.isPending} onClick={() => setOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={action.isPending}
                onClick={() => action.mutate(workspaceId, { onSuccess: () => setOpen(false) })}
              >
                {action.isPending ? "处理中…" : "确认" + title}
              </button>
            </div>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}
