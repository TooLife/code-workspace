import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { ToastMessage } from "../../shared/ui/notifications";
export function ReportNotificationDialog({ reportId }: { reportId: string }) {
  const [open, setOpen] = useState(false),
    [repeat, setRepeat] = useState(false),
    [stale, setStale] = useState(false);
  const client = useQueryClient();
  const draft = useQuery({
    queryKey: ["notification-preview", reportId],
    queryFn: () =>
      api<{
        content: string;
        token: string;
        stale: boolean;
        previous: string | null;
        platform: string;
      }>("/audit-reports/" + reportId + "/notification-preview"),
    enabled: open,
    staleTime: 0,
  });
  const history = useQuery({
    queryKey: ["notification-history", reportId],
    queryFn: () =>
      api<Array<{ id: string; state: string; message: string; createdAt: string }>>(
        "/audit-reports/" + reportId + "/deliveries",
      ),
    enabled: open,
  });
  const send = useMutation({
    mutationFn: () =>
      api<{ state: string; message: string }>("/audit-reports/" + reportId + "/notify", {
        method: "POST",
        body: JSON.stringify({
          token: draft.data?.token,
          confirmRepeat: repeat,
          confirmStale: stale,
        }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["notification-history", reportId] });
      client.invalidateQueries({ queryKey: ["notification-preview", reportId] });
    },
  });
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!send.isPending) {
          setOpen(value);
          setRepeat(false);
          setStale(false);
          send.reset();
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button>发送通知</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content">
          <Dialog.Title>发送审查通知</Dialog.Title>
          <Dialog.Description>使用设置中的“版本审查”Webhook，确认后才会发送。</Dialog.Description>
          {draft.error && <ErrorState error={draft.error} />}{" "}
          {draft.data && (
            <>
              <p>平台：{draft.data.platform === "wecom" ? "企业微信" : "飞书"}</p>
              <pre className="integrity-report">{draft.data.content}</pre>
              {draft.data.stale && (
                <label>
                  <input
                    type="checkbox"
                    checked={stale}
                    onChange={(e) => setStale(e.target.checked)}
                  />
                  我确认发送已过期报告
                </label>
              )}
              {draft.data.previous && draft.data.previous !== "failed" && (
                <label>
                  <input
                    type="checkbox"
                    checked={repeat}
                    onChange={(e) => setRepeat(e.target.checked)}
                  />
                  我已核对群消息，确认重复发送（上次：{draft.data.previous}）
                </label>
              )}
            </>
          )}
          {send.error && <ErrorState error={send.error} />}{" "}
          {send.data && <ToastMessage>{send.data.message}</ToastMessage>}
          <details>
            <summary>发送记录</summary>
            {history.data?.map((item) => (
              <p key={item.id}>
                {item.createdAt} · {item.state} · {item.message}
              </p>
            ))}
          </details>
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button disabled={send.isPending}>关闭</button>
            </Dialog.Close>
            <button
              className="primary"
              disabled={
                send.isPending ||
                draft.isFetching ||
                !draft.data ||
                Boolean(send.data) ||
                Boolean(draft.data?.stale && !stale) ||
                Boolean(draft.data?.previous && draft.data.previous !== "failed" && !repeat)
              }
              onClick={() => send.mutate()}
            >
              {send.isPending ? "发送中" : "确认发送"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
