import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { notify } from "../../shared/ui/notifications";

type PushPlanSettings = { projectName: string; versionType: string };

/** Defaults for every push plan; a single version can still override them in its own dialog. */
export function PushPlanSettingsPanel() {
  const client = useQueryClient();
  const settings = useApiQuery<PushPlanSettings>(["push-plan-settings"], "/settings/push-plan");
  const [form, setForm] = useState<PushPlanSettings>({ projectName: "", versionType: "" });
  useEffect(() => {
    if (settings.data) setForm(settings.data);
  }, [settings.data]);
  const save = useMutation({
    mutationFn: () =>
      api<PushPlanSettings>("/settings/push-plan", {
        method: "PATCH",
        body: JSON.stringify(form),
      }),
    onSuccess: (value) => {
      client.setQueryData(["push-plan-settings"], value);
      notify("推送计划默认值已保存");
    },
  });
  return (
    <article id="settings-push-plan" className="settings-section">
      <div className="settings-copy">
        <h2>推送计划</h2>
        <p>版本推送计划的默认项目名称与版本类型，生成时自动带出。</p>
      </div>
      <div className="settings-fields">
        {settings.error && <ErrorState error={settings.error} />}
        <label>
          项目名称
          <input
            value={form.projectName}
            placeholder="中台 - 供端商品域"
            onChange={(event) => setForm({ ...form, projectName: event.target.value })}
          />
        </label>
        <label>
          版本类型
          <input
            value={form.versionType}
            placeholder="小版本"
            onChange={(event) => setForm({ ...form, versionType: event.target.value })}
          />
        </label>
        <div className="workspace-actions settings-card-actions">
          <button
            type="button"
            className="primary"
            disabled={save.isPending || !settings.data}
            onClick={() => save.mutate()}
          >
            {save.isPending ? "保存中…" : "保存推送计划默认值"}
          </button>
        </div>
        <small className="settings-footnote">
          AI 模型在顶部「Workspace
          助手」对话框中配置；提示词与模型调用只在当前电脑执行，密钥不进入中心数据库。
        </small>
        {save.error && <ErrorState error={save.error} />}
      </div>
    </article>
  );
}
