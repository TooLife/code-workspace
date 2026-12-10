import { apiFetch } from "../../api/client.ts";
import { useState } from "react";
import { createPortal } from "react-dom";
import { formatStamp } from "../../components/Ui.tsx";

type Preview = {
  token: string;
  previous: string | null;
  content: string;
  platform?: string;
  stale?: boolean;
};

type Delivery = {
  id: string;
  state: string;
  message: string;
  created_at: string;
};

export function ReviewNotify({
  releaseId,
  summary = "",
  label = "发送审查通知",
  disabled = false,
}: {
  releaseId: string;
  summary?: string;
  label?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  const [confirmStale, setConfirmStale] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [history, setHistory] = useState<Delivery[]>([]);

  function loadHistory() {
    void apiFetch<Delivery[]>(`/api/releases/${releaseId}/review/deliveries`)
      .then(setHistory)
      .catch(() => setHistory([]));
  }

  function openDialog() {
    setOpen(true);
    setLoading(true);
    setSent(false);
    setNotice("");
    setConfirmRepeat(false);
    setConfirmStale(false);
    setPreview(null);
    loadHistory();
    void apiFetch<Preview>(`/local/releases/${releaseId}/review/notification-preview`)
      .then((result) => setPreview(result))
      .catch((error: unknown) => {
        setNotice(error instanceof Error ? error.message : "无法预览");
      })
      .finally(() => setLoading(false));
  }

  const repeatBlocked =
    Boolean(preview?.previous) && preview?.previous !== "failed" && !confirmRepeat;
  const staleBlocked = Boolean(preview?.stale) && !confirmStale;

  return (
    <>
      <button type="button" disabled={disabled} onClick={openDialog}>
        {label}
      </button>
      {open
        ? createPortal(
            <>
              <div className="dialog-overlay" onClick={() => !sending && setOpen(false)} />
              <div className="dialog-content" role="dialog" aria-label="发送审查通知">
                <h2>发送审查通知</h2>
                <p>使用设置中的「版本审查」Webhook 发送审查报告，确认后才会发送。</p>
                {loading ? <p className="ir-note">正在生成预览…</p> : null}
                {preview ? (
                  <p className="muted">
                    平台：{preview.platform === "feishu" ? "飞书" : "企业微信"}
                  </p>
                ) : null}
                {preview?.content || summary ? (
                  <pre className="integrity-report">{preview?.content || summary}</pre>
                ) : null}
                {preview?.stale ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmStale}
                      onChange={(event) => setConfirmStale(event.target.checked)}
                    />
                    我确认发送已过期报告
                  </label>
                ) : null}
                {preview?.previous && preview.previous !== "failed" ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmRepeat}
                      onChange={(event) => setConfirmRepeat(event.target.checked)}
                    />
                    我已核对群消息，确认重复发送（上次：{preview.previous}）
                  </label>
                ) : null}
                {notice ? <p role="status">{notice}</p> : null}
                <details>
                  <summary>发送记录</summary>
                  {history.length ? (
                    history.map((item) => (
                      <p key={item.id}>
                        {formatStamp(item.created_at)} · {item.state} · {item.message}
                      </p>
                    ))
                  ) : (
                    <p className="muted">暂无发送记录</p>
                  )}
                </details>
                <div className="dialog-actions">
                  <button type="button" disabled={sending} onClick={() => setOpen(false)}>
                    关闭
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={!preview || sending || sent || repeatBlocked || staleBlocked}
                    onClick={() => {
                      if (!preview) return;
                      setSending(true);
                      setNotice("");
                      void apiFetch<{ message: string }>(
                        `/local/releases/${releaseId}/review/notify`,
                        {
                          method: "POST",
                          body: JSON.stringify({
                            token: preview.token,
                            confirm_repeat: confirmRepeat,
                            confirm_stale: confirmStale,
                          }),
                        },
                      )
                        .then((result) => {
                          setSent(true);
                          setNotice(result.message);
                          loadHistory();
                        })
                        .catch((error: unknown) => {
                          setNotice(error instanceof Error ? error.message : "发送失败");
                        })
                        .finally(() => setSending(false));
                    }}
                  >
                    {sending ? "发送中…" : sent ? "已发送" : "确认发送"}
                  </button>
                </div>
              </div>
            </>,
            document.body,
          )
        : null}
    </>
  );
}
