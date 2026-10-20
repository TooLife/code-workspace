import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent } from "react";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Settings } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { ToastMessage } from "../../shared/ui/notifications";
import { PathPicker } from "../../shared/ui/PathPicker.tsx";
import { SoftPath } from "../../shared/ui/SoftPath.tsx";
import { InvitePanel } from "../accounts/InvitePanel.tsx";
import { NotificationSettingsPanel } from "../notifications/NotificationSettingsPanel.tsx";
import { VersionNumberingSettings } from "../releases/ReleasePlanning";
import { ToolCommandFields } from "../tools/ToolCommandFields.tsx";
import { WorkspaceSourcesPicker } from "./WorkspaceSourcesPicker.tsx";
export function SettingsPage() {
  const client = useQueryClient();
  const { data, error } = useApiQuery<Settings>(["settings"], "/settings");
  const mutation = useMutation({
    mutationFn: (settings: unknown) =>
      api<Settings>("/settings", { method: "PATCH", body: JSON.stringify(settings) }),
    onSuccess: (settings) => {
      client.setQueryData(["settings"], settings);
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["repositories"] });
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    mutation.mutate({
      parentFolder: form.get("parentFolder"),
      workspaceSources: form
        .getAll("workspaceSources")
        .map((item) => String(item).trim())
        .filter(Boolean),
      tools: {
        vscode: form.get("vscode"),
        cursor: form.get("cursor"),
        idea: form.get("idea"),
        claude: form.get("claude"),
        codex: form.get("codex"),
        cursorCli: form.get("cursorCli"),
        opencode: form.get("opencode"),
      },
    });
  }
  if (error)
    return (
      <section className="page">
        <ErrorState error={error} />
      </section>
    );
  if (!data)
    return (
      <section className="page">
        <div className="skeleton detail" />
      </section>
    );
  return (
    <section className="page enter unified-detail settings-detail">
      <div className="page-heading">
        <div>
          <div className="eyebrow">SETTINGS</div>
          <h1>设置</h1>
          <p>统一管理本地目录、外部 Workspace 来源和工具命令。</p>
        </div>
      </div>
      {data.restartRequired && (
        <div className="restart-banner">
          <strong>根目录将在重启后生效</strong>
          <span>当前服务仍使用 {data.activeParent}，请关闭后重新打开工作台。</span>
        </div>
      )}
      <div className="settings-layout">
        <nav className="settings-navigation" aria-label="设置分组">
          <a href="#settings-local">本地路径</a>
          <a href="#settings-tools">工具命令</a>
          <a href="#settings-version-numbering">版本编号</a>
          <a href="#settings-notifications">通知配置</a>
          <a href="#settings-invites">邀请码</a>
          <a href="#settings-data">数据落点</a>
          <p>所有配置仅保存在本机。</p>
        </nav>
        <form className="settings-form" onSubmit={submit}>
          <article id="settings-local" className="settings-section">
            <div className="settings-copy">
              <h2>本地路径</h2>
              <p>业务文件全部保留在本机。导入路径只建立引用，不会复制或修改原文件。</p>
            </div>
            <div className="settings-fields">
              <label>
                工作台根目录
                <PathPicker name="parentFolder" defaultValue={data.parentFolder} />
                <small>新需求 Workspace、数据库和报告的归档根目录</small>
              </label>
              <p className="muted">仓库配置统一保存在数据库中，请在仓库页面编辑。</p>
              <label>
                外部 Workspace 路径
                <WorkspaceSourcesPicker sources={data.workspaceSources} />
                <small>支持 .code-workspace 文件或目录；目录最多扫描 3 层</small>
              </label>
            </div>
          </article>
          <ToolCommandFields tools={data.tools} hostPlatform={data.hostPlatform} />
          <VersionNumberingSettings />
          <NotificationSettingsPanel />
          <InvitePanel />
          <article id="settings-data" className="settings-section derived">
            <div className="settings-copy">
              <h2>数据落点</h2>
              <p>
                Workspace、版本报告和备份目录跟随你的工作台根目录。服务端数据库不在这里展示，也不能修改。
              </p>
            </div>
            <dl className="path-list">
              <dt>Workspace</dt>
              <dd>
                {data.paths.workspaces ? (
                  <SoftPath text={data.paths.workspaces} />
                ) : (
                  <code>未设置</code>
                )}
              </dd>
              <dt>版本报告</dt>
              <dd>
                {data.paths.reports ? <SoftPath text={data.paths.reports} /> : <code>未设置</code>}
              </dd>
              <dt>数据库备份</dt>
              <dd>
                {data.paths.backups ? <SoftPath text={data.paths.backups} /> : <code>未设置</code>}
              </dd>
            </dl>
          </article>
          {mutation.error && <ErrorState error={mutation.error} />}
          <div className="settings-save">
            {mutation.isSuccess && <ToastMessage>设置已保存并重新索引</ToastMessage>}
            <span>路径和工具只保存在当前账号下</span>
            <button className="primary" disabled={mutation.isPending}>
              {mutation.isPending ? "保存中" : "保存设置"}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
