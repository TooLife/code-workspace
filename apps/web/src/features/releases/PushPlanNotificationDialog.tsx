import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { ToastMessage } from "../../shared/ui/notifications";

/**
 * Sending needs a final decision, so the text is previewed first: the platform receives exactly
 * what the dialog shows, including unsaved edits, and a second send asks for confirmation.
 */
export function PushPlanNotificationDialog({
  versionId,
  content,
}: {
  versionId: string;
  content: string;
}) {
  const [open, setOpen] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const client = useQueryClient();
  const draft = useQuery({
    queryKey: ["push-plan-notification-preview", versionId],
    queryFn: () =>
      api<{
        content: string;
        token: string;
        previous: string | null;
        platform: string;
      }>("/versions/" + versionId + "/push-plan/notification-preview"),
    enabled: open,
    staleTime: 0,
  });
  const history = useQuery({
    queryKey: ["push-plan-notification-history", versionId],
    queryFn: () =>
      api<Array<{ id: string; state: string; message: string; createdAt: string }>>(
        "/versions/" + versionId + "/push-plan/deliveries",
      ),
    enabled: open,
  });
  const send = useMutation({
    mutationFn: () =>
      api<{ state: string; message: string }>("/versions/" + versionId + "/push-plan/notify", {
        method: "POST",
        body: JSON.stringify({
          token: draft.data?.token,
          content,
          confirmRepeat: repeat,
        }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["push-plan-notification-history", versionId] });
      client.invalidateQueries({ queryKey: ["push-plan-notification-preview", versionId] });
    },
  });
  const edited = Boolean(draft.data && content !== draft.data.content);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (send.isPending) return;
        setOpen(value);
        setRepeat(false);
        send.reset();
      }}
    >
      <Dialog.Trigger asChild>
        <button type="button">发送通知</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content push-plan-notification-dialog">
          <Dialog.Title>发送推送计划</Dialog.Title>
          <Dialog.Description>
            使用设置中的“版本计划”Webhook，确认后才会发送。实际发送的是下方这段文本。
          </Dialog.Description>
          {draft.error && <ErrorState error={draft.error} />}
          {send.error && <ErrorState error={send.error} />}
          {draft.data && <p>平台：{draft.data.platform === "wecom" ? "企业微信" : "飞书"}</p>}
          {edited && <p role="status">内容未保存，将按当前编辑后的文本发送。</p>}
          <pre className="integrity-report">{content}</pre>
          {draft.data?.previous && draft.data.previous !== "failed" && (
            <label>
              <input
                type="checkbox"
                checked={repeat}
                onChange={(e) => setRepeat(e.target.checked)}
              />
              我已核对群消息，确认重复发送（上次：{draft.data.previous}）
            </label>
          )}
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
                !content.trim() ||
                Boolean(send.data) ||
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
