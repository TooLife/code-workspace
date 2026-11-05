import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { notify } from "../../shared/ui/notifications.tsx";
import { localApi } from "./controller.ts";

export type AiSettings = {
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  configured: boolean;
};

/** 模型网关只在本机助手保存；密钥不进中心库。默认折叠，避免占满助手对话框。 */
export function AiModelSettings({ enabled }: { enabled: boolean }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const settings = useApiQuery<AiSettings>(["ai-settings"], "/ai/settings", enabled);
  const [form, setForm] = useState({ baseUrl: "", model: "", apiKey: "" });
  useEffect(() => {
    if (!settings.data) return;
    setForm({ baseUrl: settings.data.baseUrl, model: settings.data.model, apiKey: "" });
  }, [settings.data]);
  const save = useMutation({
    mutationFn: () =>
      localApi<AiSettings>("/ai/settings", { method: "PATCH", body: JSON.stringify(form) }),
    onSuccess: (value) => {
      client.setQueryData(["ai-settings"], value);
      void client.invalidateQueries({ queryKey: ["ai-settings"] });
      notify("AI 模型配置已保存到本机助手");
    },
  });
  const test = useMutation({
    mutationFn: () => localApi<{ success: boolean }>("/ai/test", { method: "POST", body: "{}" }),
    onSuccess: () => notify("AI 模型连接正常"),
  });
  const dirty = Boolean(form.baseUrl || form.model || form.apiKey);
  const summary = settings.data?.configured ? settings.data.model : "未配置";
  return (
    <div className="assistant-field assistant-ai-field">
      <button
        type="button"
        className="assistant-ai-toggle"
        disabled={!enabled}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        AI 模型：{summary}
        <span>{open ? "收起" : "展开"}</span>
      </button>
      {open && (
        <>
          {settings.error && <ErrorState error={settings.error} />}
          {save.error && <ErrorState error={save.error} />}
          {test.error && <ErrorState error={test.error} />}
          <label className="assistant-ai-sublabel" htmlFor="assistant-ai-base">
            Base URL
          </label>
          <input
            id="assistant-ai-base"
            value={form.baseUrl}
            placeholder="https://gateway.example.com/v1"
            spellCheck={false}
            disabled={!enabled}
            onChange={(event) => setForm({ ...form, baseUrl: event.target.value })}
          />
          <label className="assistant-ai-sublabel" htmlFor="assistant-ai-model">
            模型 ID
          </label>
          <input
            id="assistant-ai-model"
            value={form.model}
            placeholder="deepseek-v4-pro"
            spellCheck={false}
            disabled={!enabled}
            onChange={(event) => setForm({ ...form, model: event.target.value })}
          />
          <label className="assistant-ai-sublabel" htmlFor="assistant-ai-key">
            API 密钥
          </label>
          <input
            id="assistant-ai-key"
            type="password"
            value={form.apiKey}
            placeholder={settings.data?.hasApiKey ? "已保存，留空则不修改" : "填写网关密钥"}
            disabled={!enabled}
            onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
          />
          <div className="assistant-ai-actions">
            <button
              type="button"
              disabled={!enabled || save.isPending || !dirty}
              onClick={() => save.mutate()}
            >
              {save.isPending ? "保存中…" : "保存模型配置"}
            </button>
            <button
              type="button"
              disabled={!enabled || test.isPending || !settings.data?.configured}
              onClick={() => test.mutate()}
            >
              {test.isPending ? "测试中…" : "测试连接"}
            </button>
          </div>
          <p className="assistant-field-note">
            密钥只保存在当前电脑的 Workspace 助手中，不写入中心数据库。
          </p>
        </>
      )}
    </div>
  );
}
