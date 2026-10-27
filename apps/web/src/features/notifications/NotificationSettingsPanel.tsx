import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { ToastMessage } from "../../shared/ui/notifications";
export function SettingsSymbol({ name }: { name: "bell" }) {
  const paths = {
    bell: (
      <>
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4M12 2v1" />
      </>
    ),
  };
  return (
    <span className="settings-symbol" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paths[name]}
      </svg>
    </span>
  );
}

export function NotificationSettingsPanel() {
  return (
    <article id="settings-notifications" className="settings-section">
      <div className="settings-copy settings-card-heading">
        <SettingsSymbol name="bell" />
        <div>
          <h2>通知配置</h2>
          <p>按功能设置群机器人，Webhook 明文保存在工作台数据库</p>
        </div>
      </div>
      <div className="settings-fields">
        <NotificationFeature purpose="review" title="版本审查" />
        <NotificationFeature purpose="plan" title="版本计划" />
      </div>
    </article>
  );
}

export function NotificationFeature({ purpose, title }: { purpose: string; title: string }) {
  const available = true;
  const client = useQueryClient();
  const config = useApiQuery<
    Record<
      string,
      {
        platform: string;
        webhook?: string;
        secret?: string;
        configured: boolean;
        hasSecret: boolean;
      }
    >
  >(["notifications"], "/settings/notifications", available);
  const [platform, setPlatform] = useState("");
  const [webhook, setWebhook] = useState("");
  const [secret, setSecret] = useState("");
  const [clear, setClear] = useState(false);
  const current = config.data?.[purpose];
  // The saved webhook is shown in full, so an unchanged field is a no-op rather than a wipe.
  const shownWebhook = current?.webhook ?? "";
  const webhookEdited = webhook !== "" && webhook !== shownWebhook;
  const test = useMutation({
    mutationFn: () =>
      api<{ state: string; message: string }>("/settings/notifications/" + purpose + "/test", {
        method: "POST",
        body: "{}",
      }),
  });
  const save = useMutation({
    mutationFn: () =>
      api("/settings/notifications/" + purpose, {
        method: "PATCH",
        body: JSON.stringify({
          platform: platform || current?.platform || "wecom",
          webhook: webhookEdited ? webhook : "",
          secret,
          clear,
        }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["notifications"] });
      setPlatform("");
      setWebhook("");
      setSecret("");
      setClear(false);
      test.reset();
    },
  });
  const busy = !available || save.isPending || test.isPending,
    dirty = Boolean(platform || webhookEdited || secret || clear);
  return (
    <section className="notification-feature">
      <div className="notification-feature-heading">
        <h3>{title}</h3>
        <span className={"notification-config-status " + (current?.configured ? "configured" : "")}>
          {config.isLoading ? "读取中…" : current?.configured ? "已配置" : "未配置"}
        </span>
      </div>
      <div className="notification-field-grid">
        <label>
          平台
          <select
            aria-label="平台"
            value={platform || current?.platform || "wecom"}
            disabled={busy}
            onChange={(e) => {
              setPlatform(e.target.value);
              test.reset();
            }}
          >
            <option value="wecom">企业微信</option>
            <option value="feishu">飞书</option>
          </select>
        </label>
        <label>
          Webhook
          <input
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={webhook || shownWebhook}
            disabled={busy}
            onChange={(e) => {
              setWebhook(e.target.value);
              test.reset();
            }}
            placeholder="输入群机器人 Webhook"
          />
        </label>
        {(platform || current?.platform) === "feishu" && (
          <label className="settings-field-wide">
            签名密钥
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={secret || current?.secret || ""}
              disabled={busy}
              onChange={(e) => {
                setSecret(e.target.value);
                test.reset();
              }}
              placeholder="可选，启用签名校验时填写"
            />
          </label>
        )}
      </div>
      <label className="credential-clear">
        <input
          type="checkbox"
          checked={clear}
          disabled={busy}
          onChange={(e) => setClear(e.target.checked)}
        />
        清除该功能的 Webhook 和密钥
      </label>
      <div className="workspace-actions settings-card-actions">
        <button
          type="button"
          className="primary"
          disabled={busy || !current}
          onClick={() => save.mutate()}
        >
          {save.isPending ? "保存中…" : "保存" + title + "配置"}
        </button>
        <button
          type="button"
          disabled={busy || dirty || !current?.configured}
          onClick={() => test.mutate()}
        >
          {test.isPending ? "发送中…" : "发送测试消息"}
        </button>
      </div>
      <small className="settings-footnote">
        {purpose === "plan" ? "正式推送后续接入，当前支持配置与测试。" : "报告中预览并确认后发送。"}{" "}
        测试会立即向群里发送消息。
      </small>
      {save.isSuccess && <ToastMessage>已保存</ToastMessage>}
      {test.data && <ToastMessage>{test.data.message}</ToastMessage>}
      {config.error && <ErrorState error={config.error} />}{" "}
      {save.error && <ErrorState error={save.error} />}{" "}
      {test.error && <ErrorState error={test.error} />}
    </section>
  );
}
