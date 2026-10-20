import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { type Version } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export type ArchivePreview = {
  version: { id: string; name: string; archivedAt: string | null };
  requirements: Array<{
    id: string;
    key: string;
    title: string;
    workspaceSlug?: string;
    affected: boolean;
  }>;
  requirementCount: number;
  workspaceCount: number;
  retainedCount: number;
  busyJobs: Array<{ id: string; kind: string }>;
};

export function ArchiveVersionDialog({ version }: { version: Version }) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const restore = Boolean(version.archivedAt);
  const preview = useQuery({
    queryKey: ["archive-preview", version.id, open],
    queryFn: () => api<ArchivePreview>("/versions/" + version.id + "/archive-preview"),
    enabled: open,
    staleTime: 0,
  });
  const mutation = useMutation({
    mutationFn: () =>
      api("/versions/" + version.id + (restore ? "/restore" : "/archive"), {
        method: "POST",
        body: "{}",
      }),
    onSuccess: async () => {
      await client.invalidateQueries();
      setOpen(false);
    },
    onError: () => {
      void preview.refetch();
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
        <button type="button">{restore ? "恢复版本" : "归档版本"}</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content archive-dialog">
          <Dialog.Title>
            {restore ? "恢复" : "归档"} {version.name}
          </Dialog.Title>
          <Dialog.Description>
            {restore
              ? "恢复版本后，相关需求与 Workspace 会重新出现在正常列表中。"
              : "从正常列表收起此版本及其需求和 Workspace，历史内容仍可在归档中心查看。"}
          </Dialog.Description>
          {preview.isLoading && <p>正在计算影响范围…</p>}
          {preview.error && <ErrorState error={preview.error} />}{" "}
          {preview.data && (
            <>
              <div className="archive-impact">
                <span>
                  <strong>{preview.data.requirementCount}</strong> 个需求将
                  {restore ? "恢复" : "归档"}
                </span>
                <span>
                  <strong>{preview.data.workspaceCount}</strong> 个 Workspace 将
                  {restore ? "恢复" : "隐藏"}
                </span>
              </div>
              <div className="archive-impact-list">
                {preview.data.requirements.map((r) => (
                  <div key={r.id}>
                    <span>
                      <b>{r.key}</b> {r.title}
                      <small>
                        {r.workspaceSlug ? "Workspace · " + r.workspaceSlug : "未关联 Workspace"}
                      </small>
                    </span>
                    <em>{r.affected ? (restore ? "恢复" : "归档") : "保留"}</em>
                  </div>
                ))}
                {!preview.data.requirements.length && <p>此版本没有关联需求，仅变更版本状态。</p>}
              </div>
              {preview.data.busyJobs.length > 0 && (
                <p className="error-box">
                  关联内容有正在执行的任务，请结束后重试。
                  <button type="button" onClick={() => preview.refetch()}>
                    重新检查
                  </button>
                </p>
              )}
            </>
          )}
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
              disabled={
                mutation.isPending ||
                preview.isFetching ||
                !preview.data ||
                Boolean(preview.error) ||
                Boolean(preview.data?.busyJobs.length)
              }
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
