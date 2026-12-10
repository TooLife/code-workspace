import { apiFetch } from "../../api/client.ts";
import { usePushPlan, useSavePushPlan } from "../../api/hooks.ts";
import type { PushPlanDraft } from "../../api/types.ts";
import { renderPushPlan } from "../../lib/push-plan.ts";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { formatStamp, ModalPortal, notify } from "../../components/Ui.tsx";

const FIELDS = [
  ["project_name", "项目名称", 1],
  ["version_type", "版本类型", 1],
  ["wiki", "wiki", 3],
  ["scripts", "脚本（MySQL / MongoDB / PG）", 6],
  ["configs", "配置", 4],
] as const;

type Field = (typeof FIELDS)[number][0];

export function PushPlanDialog({ releaseId }: { releaseId: string }) {
  const [open, setOpen] = useState(false);
  const plan = usePushPlan(releaseId, open);
  const save = useSavePushPlan(releaseId);
  const [fields, setFields] = useState<Pick<PushPlanDraft, Field> | null>(null);
  const [notice, setNotice] = useState("");
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [loadingNotify, setLoadingNotify] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [notifyError, setNotifyError] = useState("");
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  const [history, setHistory] = useState<
    Array<{ id: string; created_at: string; state: string; message: string }>
  >([]);
  const [sendPreview, setSendPreview] = useState<{
    token: string;
    previous: string | null;
    platform: string;
  } | null>(null);

  useEffect(() => {
    if (!open) {
      setFields(null);
      setNotice("");
      setNotifyOpen(false);
    }
  }, [open]);

  const draft = plan.data;
  const value = (key: Field) => fields?.[key] ?? draft?.[key] ?? "";
  const dirty = Boolean(fields);
  const preview = draft
    ? renderPushPlan({
        projectName: value("project_name"),
        versionName: draft.version_name,
        versionType: value("version_type"),
        releaseDate: draft.release_date,
        requirements: draft.requirements,
        wiki: value("wiki"),
        scripts: value("scripts"),
        configs: value("configs"),
        repositories: draft.repositories.map((repository) => ({
          alias: repository.alias,
          branches: repository.branches,
        })),
      })
    : "";

  function loadHistory() {
    void apiFetch<Array<{ id: string; created_at: string; state: string; message: string }>>(
      `/api/releases/${releaseId}/push-plan/deliveries`,
    )
      .then(setHistory)
      .catch(() => setHistory([]));
  }

  function openNotifyModal() {
    setNotifyOpen(true);
    setLoadingNotify(true);
    setSent(false);
    setNotifyError("");
    setConfirmRepeat(false);
    setSendPreview(null);
    loadHistory();
    void apiFetch<{ token: string; previous: string | null; platform: string }>(
      `/api/releases/${releaseId}/push-plan/notification-preview`,
    )
      .then((result) => setSendPreview(result))
      .catch((error: unknown) => {
        setNotifyError(error instanceof Error ? error.message : "无法预览");
      })
      .finally(() => setLoadingNotify(false));
  }

  const repeatBlocked =
    Boolean(sendPreview?.previous) && sendPreview?.previous !== "failed" && !confirmRepeat;

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        推送计划
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !save.isPending && setOpen(false)} />
          <div className="dialog-content push-plan-dialog" role="dialog" aria-label="推送计划">
            <h2>推送计划</h2>
            <p>
              版本信息与仓库分支自动带出。wiki、脚本与配置可手填，或在对话页输入 /push-plan
              自动提取。
            </p>
            <form
              id="push-plan-form"
              className="push-plan-body"
              onSubmit={(event) => {
                event.preventDefault();
                setNotice("");
                save.mutate(
                  {
                    project_name: value("project_name"),
                    version_type: value("version_type"),
                    wiki: value("wiki"),
                    scripts: value("scripts"),
                    configs: value("configs"),
                  },
                  {
                    onSuccess: () => {
                      setFields(null);
                      setNotice("推送计划已保存");
                      notify("推送计划已保存", "success");
                    },
                  },
                );
              }}
            >
              {plan.isError ? <div className="error-box">推送计划加载失败</div> : null}
              {!draft ? (
                <div className="skeleton detail" />
              ) : (
                <>
                  <div className="push-plan-summary">
                    <span>版本 {draft.version_name || "未编号"}</span>
                    <span>发版日期 {draft.release_date || "待定"}</span>
                    <span>需求 {draft.requirements.length} 个</span>
                    <span>仓库 {draft.repositories.length} 个</span>
                  </div>
                  <div className="push-plan-fields">
                    {FIELDS.map(([key, label, rows]) => (
                      <label key={key}>
                        {label}
                        <textarea
                          aria-label={label}
                          rows={rows}
                          value={value(key)}
                          disabled={save.isPending}
                          onChange={(event) =>
                            setFields((current) => ({
                              project_name: value("project_name"),
                              version_type: value("version_type"),
                              wiki: value("wiki"),
                              scripts: value("scripts"),
                              configs: value("configs"),
                              ...(current ?? {}),
                              [key]: event.target.value,
                            }))
                          }
                        />
                      </label>
                    ))}
                  </div>
                  <details>
                    <summary>预览</summary>
                    <pre className="integrity-report">{preview}</pre>
                  </details>
                </>
              )}
              {notice ? <p role="status">{notice}</p> : null}
            </form>
            <div className="dialog-actions">
              <button type="button" disabled={save.isPending} onClick={() => setOpen(false)}>
                关闭
              </button>
              <button
                type="button"
                disabled={!draft || sending || save.isPending}
                onClick={openNotifyModal}
              >
                发送通知
              </button>
              <button type="submit" form="push-plan-form" disabled={!draft || save.isPending}>
                {save.isPending ? "保存中…" : "保存推送计划"}
              </button>
              <button
                className="primary"
                type="button"
                disabled={!draft || save.isPending}
                onClick={() => {
                  if (!preview) return;
                  void navigator.clipboard.writeText(preview).then(
                    () => setNotice("推送计划已复制"),
                    () => setNotice("复制失败，请展开预览手动选中文本"),
                  );
                }}
              >
                复制
              </button>
            </div>
          </div>
          {notifyOpen
            ? createPortal(
                <>
                  <div
                    className="dialog-overlay"
                    onClick={() => !sending && setNotifyOpen(false)}
                  />
                  <div
                    className="dialog-content push-plan-notification-dialog"
                    role="dialog"
                    aria-label="发送推送计划"
                  >
                    <h2>发送推送计划</h2>
                    <p>使用设置中的「版本计划」Webhook 发送当前推送计划，确认后才会发送。</p>
                    {loadingNotify ? <p className="ir-note">正在生成预览…</p> : null}
                    {sendPreview ? (
                      <p className="muted">
                        平台：{sendPreview.platform === "wecom" ? "企业微信" : "飞书"}
                      </p>
                    ) : null}
                    {dirty ? (
                      <p className="ir-note">内容未保存，将按当前编辑后的文本发送。</p>
                    ) : null}
                    <pre className="integrity-report">{preview}</pre>
                    {sendPreview?.previous && sendPreview.previous !== "failed" ? (
                      <label>
                        <input
                          type="checkbox"
                          checked={confirmRepeat}
                          onChange={(event) => setConfirmRepeat(event.target.checked)}
                        />
                        我已核对群消息，确认重复发送（上次：{sendPreview.previous}）
                      </label>
                    ) : null}
                    {notifyError ? <p role="alert">{notifyError}</p> : null}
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
                      <button type="button" disabled={sending} onClick={() => setNotifyOpen(false)}>
                        关闭
                      </button>
                      <button
                        type="button"
                        className="primary"
                        disabled={!sendPreview || sending || sent || repeatBlocked}
                        onClick={() => {
                          if (!sendPreview) return;
                          setSending(true);
                          setNotifyError("");
                          void apiFetch<{ state: string; message: string }>(
                            `/api/releases/${releaseId}/push-plan/notify`,
                            {
                              method: "POST",
                              body: JSON.stringify({
                                token: sendPreview.token,
                                content: preview,
                                confirm_repeat: confirmRepeat,
                              }),
                            },
                          )
                            .then((result) => {
                              setSent(true);
                              notify(result.message, "success");
                              loadHistory();
                            })
                            .catch((error: unknown) => {
                              setNotifyError(error instanceof Error ? error.message : "发送失败");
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
        </ModalPortal>
      ) : null}
    </>
  );
}
