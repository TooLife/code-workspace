import { renderPushPlan, type PushPlanInput } from "@code-workspace/core";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Version } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { notify } from "../../shared/ui/notifications";
import { pruneUnchangedBranches } from "../assistant/branch-activity.ts";
import { localApi } from "../assistant/controller.ts";
import { PushPlanNotificationDialog } from "./PushPlanNotificationDialog.tsx";

export type PushPlanDraft = {
  versionName: string;
  releaseDate: string | null;
  projectName: string;
  versionType: string;
  wiki: string;
  scripts: string;
  configs: string;
  requirements: Array<{ key: string; title: string }>;
  repositories: Array<{
    repositoryId?: string;
    alias: string;
    branches: string[];
    commitCompareBranch?: string;
  }>;
};

type AiSource = PushPlanDraft & {
  requirements: Array<{ key: string; title: string; contentMd: string }>;
};

export type AiSettings = {
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  configured: boolean;
};

const EDITABLE = [
  ["projectName", "项目名称", 1],
  ["versionType", "版本类型", 1],
  ["wiki", "wiki", 3],
  ["scripts", "脚本（MySQL / MongoDB / PG）", 6],
  ["configs", "配置", 4],
] as const;

type Editable = Pick<PushPlanDraft, (typeof EDITABLE)[number][0]>;

export function PushPlanDialog({ version }: { version: Version }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState<Editable | null>(null);
  const plan = useApiQuery<PushPlanDraft>(
    ["push-plan", version.id],
    "/versions/" + version.id + "/push-plan",
    open,
  );
  const save = useMutation({
    mutationFn: (value: PushPlanDraft) =>
      api<PushPlanDraft>("/versions/" + version.id + "/push-plan", {
        method: "PUT",
        body: JSON.stringify(value),
      }),
    onSuccess: (value) => {
      client.setQueryData(["push-plan", version.id], value);
      setFields(null);
      notify("推送计划已保存");
    },
  });
  const ai = useMutation({
    mutationFn: async () => {
      const source = await api<AiSource>("/versions/" + version.id + "/push-plan/ai-source");
      return localApi<{ wiki: string; scripts: string; configs: string }>("/ai/push-plan", {
        method: "POST",
        body: JSON.stringify(source),
      });
    },
    onSuccess: (result) => {
      // Seed from the loaded draft: the first generation usually happens before any edit,
      // and dropping the result there would look like the button did nothing.
      setFields((current) => ({ ...(current ?? (plan.data as Editable)), ...result }));
      notify("已按需求正文生成，请核对后保存");
    },
  });
  const draft: PushPlanDraft | undefined = plan.data;
  const [pruned, setPruned] = useState<PushPlanDraft["repositories"] | null>(null);
  // The plan is read through the center, so unchanged repositories have to be dropped here too;
  // otherwise the handover text would list repositories the version contributes nothing to.
  useEffect(() => {
    let cancelled = false;
    setPruned(null);
    if (!plan.data) return;
    void pruneUnchangedBranches(plan.data.repositories).then((repositories) => {
      if (!cancelled) setPruned(repositories);
    });
    return () => {
      cancelled = true;
    };
  }, [plan.data]);
  // Rendering waits for the prune so the preview and the copied text never disagree with the
  // repositories the version page shows.
  const planReady = Boolean(draft) && Array.isArray(pruned);
  const merged: PushPlanDraft | undefined = planReady
    ? { ...(draft as PushPlanDraft), ...fields, repositories: pruned! }
    : undefined;
  const value = (key: (typeof EDITABLE)[number][0]) => fields?.[key] ?? draft?.[key] ?? "";
  const edit = (key: (typeof EDITABLE)[number][0], next: string) =>
    setFields((current) => ({ ...(current ?? (draft as Editable)), [key]: next }));
  async function copy() {
    if (!merged) return;
    try {
      await navigator.clipboard.writeText(renderPushPlan(merged as PushPlanInput));
      notify("推送计划已复制");
    } catch {
      notify("复制失败，请展开预览手动选中文本", "error");
    }
  }
  const busy = save.isPending || ai.isPending;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setFields(null);
          ai.reset();
          save.reset();
        }
        setOpen(next);
      }}
    >
      <Dialog.Trigger asChild>
        <button type="button">推送计划</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content push-plan-dialog">
          <Dialog.Title>推送计划</Dialog.Title>
          <Dialog.Description>
            版本信息与仓库分支自动带出；wiki、脚本与配置可手填，或由 AI 按需求正文提取，确认后复制。
          </Dialog.Description>
          {plan.error && <ErrorState error={plan.error} />}
          {save.error && <ErrorState error={save.error} />}
          {ai.error && <ErrorState error={ai.error} />}
          {!merged ? (
            <div className="skeleton detail" />
          ) : (
            <>
              <div className="push-plan-summary">
                <span>版本 {merged.versionName || "未编号"}</span>
                <span>发版日期 {merged.releaseDate || "待定"}</span>
                <span>需求 {merged.requirements.length} 个</span>
                <span>仓库 {merged.repositories.length} 个</span>
              </div>
              <div className="push-plan-fields">
                {EDITABLE.map(([key, label, rows]) => (
                  <label key={key}>
                    {label}
                    <textarea
                      rows={rows}
                      value={value(key)}
                      disabled={busy}
                      onChange={(event) => edit(key, event.target.value)}
                    />
                  </label>
                ))}
              </div>
              <AiSettingsPanel />
              <details>
                <summary>预览</summary>
                <pre className="integrity-report">{renderPushPlan(merged as PushPlanInput)}</pre>
              </details>
            </>
          )}
          <div className="dialog-actions">
            <button type="button" disabled={busy || !draft} onClick={() => ai.mutate()}>
              {ai.isPending ? "生成中…" : "AI 生成"}
            </button>
            <Dialog.Close asChild>
              <button disabled={save.isPending}>关闭</button>
            </Dialog.Close>
            {merged && (
              <PushPlanNotificationDialog
                versionId={version.id}
                content={renderPushPlan(merged as PushPlanInput)}
              />
            )}
            <button
              type="button"
              disabled={busy || !fields}
              onClick={() => merged && save.mutate(merged)}
            >
              {save.isPending ? "保存中…" : "保存"}
            </button>
            <button className="primary" type="button" disabled={busy || !merged} onClick={copy}>
              复制
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * The gateway is reached from the browser's own machine, so it is configured in the assistant
 * rather than the center; the API key never enters the shared database.
 */
function AiSettingsPanel() {
  const [open, setOpen] = useState(false);
  const settings = useApiQuery<AiSettings>(["ai-settings"], "/ai/settings", open);
  const [form, setForm] = useState({ baseUrl: "", model: "", apiKey: "" });
  useEffect(() => {
    if (!settings.data) return;
    setForm({ baseUrl: settings.data.baseUrl, model: settings.data.model, apiKey: "" });
  }, [settings.data]);
  const save = useMutation({
    mutationFn: () =>
      api<AiSettings>("/ai/settings", { method: "PATCH", body: JSON.stringify(form) }),
    onSuccess: () => notify("AI 模型配置已保存到本机助手"),
  });
  const test = useMutation({
    mutationFn: () => localApi<{ success: boolean }>("/ai/test", { method: "POST", body: "{}" }),
    onSuccess: () => notify("AI 模型连接正常"),
  });
  const dirty = Boolean(form.baseUrl || form.model || form.apiKey);
  return (
    <div className="push-plan-ai">
      <button type="button" className="push-plan-ai-toggle" onClick={() => setOpen(!open)}>
        AI 模型：{settings.data?.configured ? settings.data.model : "未配置"}{" "}
        {open ? "收起" : "设置"}
      </button>
      {open && (
        <div className="push-plan-ai-fields">
          {settings.error && <ErrorState error={settings.error} />}
          {save.error && <ErrorState error={save.error} />}
          {test.error && <ErrorState error={test.error} />}
          <label>
            Base URL
            <input
              value={form.baseUrl}
              placeholder="https://gateway.example.com/v1"
              spellCheck={false}
              onChange={(event) => setForm({ ...form, baseUrl: event.target.value })}
            />
          </label>
          <label>
            模型 ID
            <input
              value={form.model}
              placeholder="deepseek-v4-pro"
              spellCheck={false}
              onChange={(event) => setForm({ ...form, model: event.target.value })}
            />
          </label>
          <label>
            API 密钥
            <input
              type="password"
              value={form.apiKey}
              placeholder={settings.data?.hasApiKey ? "已保存，留空则不修改" : "填写网关密钥"}
              onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
            />
          </label>
          <div className="dialog-actions">
            <button type="button" disabled={save.isPending || !dirty} onClick={() => save.mutate()}>
              {save.isPending ? "保存中…" : "保存配置"}
            </button>
            <button
              type="button"
              disabled={test.isPending || !settings.data?.configured}
              onClick={() => test.mutate()}
            >
              {test.isPending ? "测试中…" : "测试连接"}
            </button>
          </div>
          <small>密钥只保存在当前电脑的 Workspace 助手中，不写入中心数据库。</small>
        </div>
      )}
    </div>
  );
}
