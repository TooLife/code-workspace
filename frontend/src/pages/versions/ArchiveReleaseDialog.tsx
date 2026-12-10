import { useArchiveRelease, useRestoreRelease } from "../../api/hooks.ts";
import { ApiClientError, apiFetch } from "../../api/client.ts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ModalPortal } from "../../components/Ui.tsx";

type Preview = {
  name: string;
  requirements: Array<{
    id: string;
    key: string;
    title: string;
    workspace_slug: string;
    affected: boolean;
  }>;
  requirement_count: number;
  workspace_count: number;
};

export function ArchiveReleaseDialog({
  releaseId,
  name,
  mode = "archive",
}: {
  releaseId: string;
  name: string;
  mode?: "archive" | "restore";
}) {
  const archive = useArchiveRelease();
  const restore = useRestoreRelease();
  const action = mode === "restore" ? restore : archive;
  const verb = mode === "restore" ? "恢复" : "归档";
  const [open, setOpen] = useState(false);
  const preview = useQuery({
    queryKey: ["archive-preview", releaseId],
    queryFn: () => apiFetch<Preview>(`/api/releases/${releaseId}/archive-preview`),
    enabled: open,
  });
  const error =
    action.error instanceof ApiClientError
      ? action.error.message
      : preview.error instanceof ApiClientError
        ? preview.error.message
        : "";
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        {mode === "restore" ? "恢复版本" : "归档版本"}
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !action.isPending && setOpen(false)} />
          <div
            className="dialog-content archive-dialog"
            role="dialog"
            aria-label={verb + " " + name}
          >
            <h2>
              {verb} {name}
            </h2>
            <p>
              {mode === "restore"
                ? "恢复版本后，相关需求与 Workspace 会重新出现在正常列表中。"
                : "从正常列表收起此版本及其需求和 Workspace，历史内容仍可在归档中心查看。"}
            </p>
            {preview.isLoading ? <p>正在计算影响范围…</p> : null}
            {preview.data ? (
              <>
                <div className="archive-impact">
                  <span>
                    <strong>{preview.data.requirement_count}</strong> 个需求将{verb}
                  </span>
                  <span>
                    <strong>{preview.data.workspace_count}</strong> 个 Workspace 将
                    {mode === "restore" ? "恢复" : "隐藏"}
                  </span>
                </div>
                {preview.data.requirements.length ? (
                  <div className="archive-impact-list">
                    {preview.data.requirements.map((requirement) => (
                      <div key={requirement.id}>
                        <span>
                          <b>{requirement.key}</b> {requirement.title}
                          <small>
                            {requirement.workspace_slug
                              ? "Workspace · " + requirement.workspace_slug
                              : "未关联 Workspace"}
                          </small>
                        </span>
                        <em>{requirement.affected ? verb : "保留"}</em>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p>此版本没有关联需求，仅变更版本状态。</p>
                )}
              </>
            ) : null}
            <p className="archive-safety">不会删除本地目录、切换 Git 分支或修改 Workspace 文件。</p>
            {error ? <p role="alert">{error}</p> : null}
            <div className="dialog-actions">
              <button type="button" disabled={action.isPending} onClick={() => setOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={action.isPending || !preview.data}
                onClick={() => action.mutate(releaseId, { onSuccess: () => setOpen(false) })}
              >
                {action.isPending ? "处理中…" : "确认" + verb}
              </button>
            </div>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}
