import { ApiClientError, apiFetch } from "../../api/client.ts";
import {
  useNotifications,
  useClearNotification,
  useSaveNotificationChannels,
  useTestNotification,
  usePushPlanSettings,
  useSavePushPlanSettings,
  useSaveVersionBaseline,
  useVersionNumbering,
} from "../../api/hooks.ts";
import {
  useDefaultDirectory,
  useLocalSettings,
  useSaveLocalSettings,
  useSelectDirectory,
  useTestAiModel,
} from "../../api/local.ts";
import type {
  NotificationChannel,
  VersionNumbering,
  VersionNumberingItemPreview,
  VersionNumberingPreview,
} from "../../api/types.ts";
import { ArrowRight, Lock } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { SettingsSymbol, SoftPath, ToastMessage } from "../../components/Ui.tsx";
import { WorkbenchFrame } from "../workbench/WorkbenchPage.tsx";

const VERSION_INPUT_PATTERN = /^V?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/i;

function numberingStatusLabel(item: VersionNumberingItemPreview) {
  if (item.status === "archived") return "已归档";
  if (item.status === "published") return "已发布";
  if (item.status === "planned") return "待发布";
  return "待定";
}

function VersionNumberingPanel({
  data,
  pending,
  saved,
  error,
  onSave,
}: {
  data: VersionNumbering;
  pending: boolean;
  saved: boolean;
  error: string;
  onSave: (body: { enabled: boolean; start_version?: string }) => void;
}) {
  const [enabled, setEnabled] = useState(data.enabled !== false);
  const [startVersion, setStartVersion] = useState(
    data.start_version || data.baseline || "V1.9.13",
  );
  const [preview, setPreview] = useState<VersionNumberingPreview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewing, setPreviewing] = useState(false);

  const serverEnabled = data.enabled !== false;
  const serverStart = data.start_version || data.baseline || "V1.9.13";

  useEffect(() => {
    setEnabled(serverEnabled);
    setStartVersion(serverStart);
    setPreview(null);
    setPreviewError("");
  }, [serverEnabled, serverStart]);

  const trimmedStart = startVersion.trim();
  const dirty =
    enabled !== serverEnabled ||
    (enabled && trimmedStart.toUpperCase() !== serverStart.toUpperCase());

  useEffect(() => {
    if (!dirty) {
      setPreview(null);
      setPreviewError("");
      return;
    }
    if (enabled && !VERSION_INPUT_PATTERN.test(trimmedStart)) {
      setPreview(null);
      setPreviewError(
        trimmedStart ? "版本号格式应为 V1.9.26（三段数字，末段 0~99）" : "请填写开始版本号",
      );
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPreviewing(true);
      setPreviewError("");
      const params = new URLSearchParams({ enabled: String(enabled) });
      if (enabled) params.set("start_version", trimmedStart);
      void apiFetch<VersionNumberingPreview>(
        "/api/settings/version-numbering/preview?" + params.toString(),
      )
        .then((result) => {
          if (!cancelled) setPreview(result);
        })
        .catch((reason: unknown) => {
          if (!cancelled) {
            setPreview(null);
            setPreviewError(reason instanceof Error ? reason.message : "无法生成预览");
          }
        })
        .finally(() => {
          if (!cancelled) setPreviewing(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [dirty, enabled, trimmedStart]);

  const rows = [...(preview?.items ?? data.items ?? [])].reverse();
  const changedCount = rows.filter((item) => item.changed).length;
  const frozenCount = rows.filter((item) => item.frozen).length;
  const canSave =
    dirty && !pending && !previewing && !previewError && (!enabled || Boolean(trimmedStart));

  return (
    <div className="vn-panel">
      <div className="vn-switch-row">
        <div className="vn-switch-copy">
          <strong>开启版本号功能</strong>
          <small>
            {enabled
              ? "未发布版本将按「开始版本号」顺延编号（末段满 99 进位），已归档版本保持冻结不变。"
              : "已关闭版本号功能：系统默认使用发布日期作为版本名称；历史已归档版本号保留在记录中，重新开启即可恢复。"}
          </small>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="开启版本号功能"
          className={"vn-switch" + (enabled ? " is-on" : "")}
          disabled={pending}
          onClick={() => setEnabled((value) => !value)}
        >
          <span className="vn-switch-thumb" />
        </button>
      </div>

      {enabled ? (
        <div className="vn-start-row">
          <label>
            开始版本号
            <input
              aria-label="开始版本号"
              value={startVersion}
              disabled={pending}
              placeholder="例如 V1.9.26"
              onChange={(event) => setStartVersion(event.target.value)}
            />
            <small>
              首个未发布且有日期的版本将从该版本号起顺延；如与已归档版本重复将自动顺延跳过。
            </small>
          </label>
          <div className="vn-meta-pills">
            <span>
              最近已发布 <strong>{data.latest || "—"}</strong>
            </span>
            <span>
              已归档冻结 <strong>{frozenCount}</strong>
            </span>
          </div>
        </div>
      ) : null}

      <div className="vn-preview-box">
        <div className="vn-preview-head">
          <span>
            全部当前版本预览 <small>{rows.length}</small>
          </span>
          <span className="vn-preview-summary">
            {previewing
              ? "计算预览中…"
              : changedCount > 0
                ? `将变更 ${changedCount} 项`
                : "当前无变更"}
          </span>
        </div>
        {preview?.summary ? <p className="vn-preview-caption">{preview.summary}</p> : null}
        {rows.length ? (
          <div className="vn-preview-table-wrap">
            <table className="vn-preview-table">
              <thead>
                <tr>
                  <th>发布日期</th>
                  <th>状态</th>
                  <th>当前展示</th>
                  <th>生效后</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((item) => (
                  <tr
                    key={item.id}
                    className={
                      (item.changed ? "is-changed " : "") + (item.frozen ? "is-frozen" : "")
                    }
                  >
                    <td className="vn-col-date">{item.release_date || "待定"}</td>
                    <td>
                      <span className={"vn-status-pill is-" + item.status}>
                        {item.frozen ? <Lock size={10} /> : null}
                        {numberingStatusLabel(item)}
                      </span>
                    </td>
                    <td>
                      <code>{item.current_name}</code>
                    </td>
                    <td>
                      {item.changed ? (
                        <span className="vn-change-cell">
                          <ArrowRight size={12} />
                          <code className="is-next">{item.next_name}</code>
                        </span>
                      ) : (
                        <code className="is-same">{item.next_name}</code>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="vn-preview-empty">暂无发布版本记录。</p>
        )}
      </div>

      {previewError ? <p role="alert">{previewError}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {saved && !dirty ? <ToastMessage>版本号设置已保存</ToastMessage> : null}

      <div className="workspace-actions settings-card-actions">
        <button
          type="button"
          className="primary"
          disabled={!canSave}
          onClick={() =>
            onSave({
              enabled,
              ...(enabled ? { start_version: trimmedStart } : {}),
            })
          }
        >
          {pending ? "保存中…" : "保存版本号设置"}
        </button>
        {dirty ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              setEnabled(serverEnabled);
              setStartVersion(serverStart);
              setPreview(null);
              setPreviewError("");
            }}
          >
            撤销修改
          </button>
        ) : null}
      </div>
    </div>
  );
}

const TOOLS = [
  ["vscode", "VS Code", "VS Code", "code"],
  ["cursor", "Cursor / Cursor Agent", "Cursor 命令", "cursor"],
  ["grokBuild", "Grok Build", "Grok Build 命令", "grok-build"],
  ["idea", "IntelliJ IDEA", "IntelliJ IDEA", "idea"],
  ["grokCli", "Grok Build CLI", "Grok Build CLI", "grok"],
  ["claude", "Claude Code CLI", "Claude Code CLI", "claude"],
  ["codex", "Codex", "Codex", "codex"],
  ["cursorCli", "Cursor CLI", "Cursor CLI", "cursor-agent"],
  ["opencode", "OpenCode CLI", "OpenCode CLI", "opencode"],
] as const;

function NotificationFeatureCard({
  purpose,
  title,
  channels,
  loaded,
}: {
  purpose: "review" | "plan";
  title: string;
  channels: NotificationChannel[];
  loaded: boolean;
}) {
  const saveNotifications = useSaveNotificationChannels();
  const clearNotification = useClearNotification();
  const testNotification = useTestNotification();
  const current = channels.find((channel) => channel.purpose === purpose);
  const [platform, setPlatform] = useState<"wecom" | "feishu">("wecom");
  const [webhook, setWebhook] = useState("");
  const [secret, setSecret] = useState("");
  const [clearNotice, setClearNotice] = useState(false);
  const seeded = useRef(false);

  useEffect(() => {
    if (!loaded || seeded.current) return;
    seeded.current = true;
    setPlatform(current?.platform === "feishu" ? "feishu" : "wecom");
    setWebhook(current?.webhook || "");
    setSecret("");
    setClearNotice(false);
  }, [current, loaded]);

  const configured = Boolean(current?.webhook);
  const busy =
    saveNotifications.isPending || clearNotification.isPending || testNotification.isPending;
  const unchangedSaved = Boolean(
    current &&
    current.platform === platform &&
    current.webhook === webhook.trim() &&
    secret.trim() === "",
  );

  return (
    <section className="notification-feature">
      <div className="notification-feature-heading">
        <h3>{title}</h3>
        <span className={"notification-config-status" + (configured ? " configured" : "")}>
          {configured ? "已配置" : "未配置"}
        </span>
      </div>
      <div className="notification-field-grid">
        <label>
          平台
          <select
            aria-label={title + " 通知平台"}
            value={platform}
            disabled={busy}
            onChange={(event) => setPlatform(event.target.value === "feishu" ? "feishu" : "wecom")}
          >
            <option value="wecom">企业微信</option>
            <option value="feishu">飞书</option>
          </select>
        </label>
        <label>
          Webhook
          <input
            aria-label="Webhook"
            value={webhook}
            disabled={busy}
            spellCheck={false}
            placeholder="输入群机器人 Webhook"
            onChange={(event) => setWebhook(event.target.value)}
          />
        </label>
        {platform === "feishu" ? (
          <label className="settings-field-wide">
            签名密钥
            <input
              aria-label={title + " 通知密钥"}
              type="password"
              value={secret}
              disabled={busy}
              spellCheck={false}
              placeholder={current?.secret_set ? "已保存，留空则不修改" : "选填，飞书签名校验密钥"}
              onChange={(event) => setSecret(event.target.value)}
            />
          </label>
        ) : null}
      </div>
      <label className="credential-clear">
        <input
          type="checkbox"
          checked={clearNotice}
          disabled={busy}
          onChange={(event) => setClearNotice(event.target.checked)}
        />
        <span>清除该功能的 Webhook 和密钥</span>
      </label>
      <div className="workspace-actions settings-card-actions">
        <button
          type="button"
          className="primary"
          disabled={busy || (!clearNotice && !webhook.trim())}
          onClick={() => {
            if (clearNotice) {
              clearNotification.mutate(purpose, {
                onSuccess: () => {
                  seeded.current = false;
                  setWebhook("");
                  setSecret("");
                  setClearNotice(false);
                },
              });
              return;
            }
            saveNotifications.mutate([{ platform, purpose, webhook: webhook.trim(), secret }], {
              onSuccess: () => {
                setSecret("");
              },
            });
          }}
        >
          保存通知
        </button>
        <button
          type="button"
          disabled={busy || clearNotice || !unchangedSaved}
          onClick={() => testNotification.mutate(purpose)}
        >
          {testNotification.isPending ? "发送中…" : "发送测试消息"}
        </button>
      </div>
      <small className="settings-footnote">测试会立即向群里发送消息。</small>
      {saveNotifications.isSuccess ? <ToastMessage>{title}通知配置已保存</ToastMessage> : null}
      {saveNotifications.error instanceof ApiClientError ? (
        <p role="alert">{saveNotifications.error.message}</p>
      ) : null}
      {clearNotification.error instanceof ApiClientError ? (
        <p role="alert">{clearNotification.error.message}</p>
      ) : null}
      {testNotification.data ? <ToastMessage>{testNotification.data.message}</ToastMessage> : null}
      {testNotification.error instanceof ApiClientError ? (
        <p role="alert">{testNotification.error.message}</p>
      ) : null}
    </section>
  );
}

export function SettingsPage() {
  const settings = useLocalSettings();
  const save = useSaveLocalSettings();
  const testAi = useTestAiModel();
  const selectDirectory = useSelectDirectory();
  const useDefault = useDefaultDirectory();
  const notifications = useNotifications();
  const numbering = useVersionNumbering();
  const saveBaseline = useSaveVersionBaseline();
  const pushPlanSettings = usePushPlanSettings();
  const savePushPlanSettings = useSavePushPlanSettings();
  const [projectName, setProjectName] = useState("");
  const [versionType, setVersionType] = useState("");
  const [tools, setTools] = useState<Record<string, string>>({});
  const [detectingTools, setDetectingTools] = useState(false);
  const [detectToolsError, setDetectToolsError] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [saved, setSaved] = useState(false);
  const [git, setGit] = useState("git");
  const root = settings.data?.root || "";
  const channels = Array.isArray(notifications.data) ? notifications.data : [];

  useEffect(() => {
    if (!settings.data) return;
    setGit(settings.data.git || "git");
    setTools(settings.data.tools ?? {});
    setBaseUrl(settings.data.ai?.baseUrl || "");
    setModel(settings.data.ai?.model || "");
  }, [settings.data]);

  const numberingData =
    numbering.data && typeof numbering.data.baseline === "string" ? numbering.data : null;
  const pushDefaults =
    pushPlanSettings.data && typeof pushPlanSettings.data.project_name === "string"
      ? pushPlanSettings.data
      : null;
  useEffect(() => {
    if (!pushDefaults) return;
    setProjectName(pushDefaults.project_name);
    setVersionType(pushDefaults.version_type);
  }, [pushDefaults]);

  const hasApiKey = Boolean(settings.data?.ai?.apiKeySet);

  return (
    <WorkbenchFrame>
      <section className="page enter unified-detail settings-detail settings-page">
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">设置</h1>
            <span className="muted">统一管理本地目录、工具命令、AI 模型与通知配置</span>
          </div>
        </header>
        {settings.isError ? <div className="error-box">设置加载失败</div> : null}
        {settings.isLoading && !settings.data ? (
          <div className="skeleton detail" />
        ) : (
          <div className="settings-layout">
            <nav className="settings-navigation" aria-label="设置分组">
              <a href="#settings-local">本地路径</a>
              <a href="#settings-tools">工具命令</a>
              <a href="#settings-ai">AI</a>
              <a href="#settings-version-numbering">版本编号</a>
              <a href="#settings-push-plan">推送计划</a>
              <a href="#settings-notifications">通知配置</a>
              <a href="#settings-data">数据落点</a>
              <p>{hasApiKey ? "AI 密钥已保存在本机" : "尚未保存 AI 密钥"}</p>
            </nav>
            <form
              className="settings-form"
              onSubmit={(event) => {
                event.preventDefault();
                const nextTools = Object.fromEntries(TOOLS.map(([key]) => [key, tools[key] || ""]));
                save.mutate(
                  {
                    git,
                    tools: nextTools,
                    ai: { baseUrl, model, ...(apiKey ? { apiKey } : {}) },
                  },
                  {
                    onSuccess: () => {
                      setApiKey("");
                      setSaved(true);
                    },
                  },
                );
              }}
            >
              <article id="settings-local" className="settings-section">
                <div className="settings-copy">
                  <h2>本地路径</h2>
                  <p>Workspace 文件保留在当前电脑。服务端数据存储独立管理。</p>
                </div>
                <div className="settings-fields">
                  <label>
                    工作台根目录
                    <div className="path-static">
                      {root ? (
                        <SoftPath text={root} />
                      ) : (
                        <span className="path-static-empty">未选择工作目录</span>
                      )}
                    </div>
                  </label>
                  <div className="workspace-actions">
                    <button
                      type="button"
                      disabled={(settings.data?.mountedWorkspaceCount ?? 0) > 0}
                      title={
                        (settings.data?.mountedWorkspaceCount ?? 0) > 0
                          ? "工作目录下仍有本机副本，移除后才能更换"
                          : undefined
                      }
                      onClick={() => selectDirectory.mutate()}
                    >
                      选择工作目录
                    </button>
                    {!root ? (
                      <button type="button" onClick={() => useDefault.mutate()}>
                        ~/Documents/code-workspace
                      </button>
                    ) : null}
                  </div>
                  {(settings.data?.mountedWorkspaceCount ?? 0) > 0 ? (
                    <small>
                      工作目录下还有 {settings.data?.mountedWorkspaceCount}{" "}
                      个本机副本，暂不能更换。请先到 Workspace 页面移除这些本机副本。
                    </small>
                  ) : root ? (
                    <small>
                      Workspace、仓库和 Git worktree 都保存在这里，服务端数据不随此目录移动。
                    </small>
                  ) : (
                    <small>还没有工作目录。可以先用默认位置或点击选择工作目录。</small>
                  )}
                  <label>
                    Git 程序路径
                    <input
                      aria-label="Git 程序路径"
                      value={git}
                      spellCheck={false}
                      placeholder="git"
                      onChange={(event) => {
                        setGit(event.target.value);
                        setSaved(false);
                      }}
                    />
                    <small>
                      {settings.data?.gitVersion || "尚未检测到 Git"}
                      {settings.data && settings.data.gitReady === false
                        ? " · 需要 2.38 或更高版本"
                        : ""}
                    </small>
                  </label>
                </div>
              </article>
              <article id="settings-tools" className="settings-section">
                <div className="settings-copy">
                  <h2>工具命令</h2>
                  <p>可以填写命令名或绝对路径；留空时使用系统默认命令。</p>
                  <button
                    type="button"
                    className="tool-refresh"
                    disabled={detectingTools}
                    onClick={async () => {
                      setDetectingTools(true);
                      setDetectToolsError("");
                      try {
                        const detected = await apiFetch<{ tools: Record<string, string> }>(
                          "/local/tools/detect",
                          { method: "POST", body: "{}" },
                        );
                        setTools(detected.tools);
                        setSaved(false);
                      } catch (reason: unknown) {
                        setDetectToolsError(reason instanceof Error ? reason.message : "识别失败");
                      } finally {
                        setDetectingTools(false);
                      }
                    }}
                  >
                    {detectingTools ? "识别中…" : "重新识别"}
                  </button>
                  {detectToolsError ? <p role="alert">{detectToolsError}</p> : null}
                </div>
                <div className="settings-fields tool-fields">
                  {TOOLS.map(([key, label, accessible, placeholder]) => (
                    <label key={key}>
                      {label}
                      <input
                        aria-label={accessible}
                        name={key}
                        spellCheck={false}
                        placeholder={placeholder}
                        value={tools[key] || ""}
                        onChange={(event) => setTools({ ...tools, [key]: event.target.value })}
                      />
                    </label>
                  ))}
                </div>
              </article>
              <article id="settings-ai" className="settings-section">
                <div className="settings-copy">
                  <h2>AI</h2>
                  <p>用于 Staging 内容审查、仓库画像与推送计划提取。密钥只保存在当前电脑。</p>
                </div>
                <div className="settings-fields">
                  <label>
                    模型地址
                    <input
                      aria-label="模型地址"
                      spellCheck={false}
                      value={baseUrl}
                      placeholder="https://api.example.com/v1"
                      onChange={(event) => setBaseUrl(event.target.value)}
                    />
                  </label>
                  <label>
                    模型
                    <input
                      aria-label="模型"
                      spellCheck={false}
                      value={model}
                      placeholder="gpt-4.1"
                      onChange={(event) => setModel(event.target.value)}
                    />
                  </label>
                  <label>
                    AI 密钥
                    <input
                      aria-label="AI 密钥"
                      type="password"
                      spellCheck={false}
                      value={apiKey}
                      placeholder={hasApiKey ? "已保存，留空则不修改" : "填写网关密钥"}
                      onChange={(event) => setApiKey(event.target.value)}
                    />
                  </label>
                  <div className="workspace-actions settings-card-actions">
                    <button
                      type="button"
                      disabled={
                        testAi.isPending ||
                        save.isPending ||
                        !hasApiKey ||
                        baseUrl !== (settings.data?.ai?.baseUrl || "") ||
                        model !== (settings.data?.ai?.model || "") ||
                        apiKey.trim() !== ""
                      }
                      onClick={() => testAi.mutate()}
                    >
                      {testAi.isPending ? "测试中…" : "测试连接"}
                    </button>
                  </div>
                  {saved && baseUrl && model ? (
                    <ToastMessage>AI 模型配置已保存到本机</ToastMessage>
                  ) : null}
                  {testAi.data?.success ? <ToastMessage>AI 模型连接正常</ToastMessage> : null}
                  {testAi.error instanceof ApiClientError ? (
                    <p role="alert">{testAi.error.message}</p>
                  ) : null}
                </div>
              </article>
              <article id="settings-version-numbering" className="settings-section">
                <div className="settings-copy">
                  <h2>版本编号</h2>
                  <p>控制是否启用自动版本号；关闭时默认使用发布日期作为版本名称。</p>
                </div>
                <div className="settings-fields">
                  {numberingData ? (
                    <VersionNumberingPanel
                      data={numberingData}
                      pending={saveBaseline.isPending}
                      saved={saveBaseline.isSuccess}
                      error={
                        saveBaseline.error instanceof ApiClientError
                          ? saveBaseline.error.message
                          : ""
                      }
                      onSave={(body) => saveBaseline.mutate(body)}
                    />
                  ) : (
                    <p className="muted">{numbering.isError ? "版本编号加载失败" : "加载中…"}</p>
                  )}
                </div>
              </article>
              <article id="settings-push-plan" className="settings-section">
                <div className="settings-copy">
                  <h2>推送计划</h2>
                  <p>版本推送计划的默认项目名称与版本类型，生成时自动带出。</p>
                </div>
                <div className="settings-fields">
                  {pushDefaults ? (
                    <>
                      <label>
                        项目名称
                        <input
                          aria-label="推送计划项目名称"
                          value={projectName}
                          placeholder="中台 - 供端商品域"
                          onChange={(event) => setProjectName(event.target.value)}
                        />
                      </label>
                      <label>
                        版本类型
                        <input
                          aria-label="推送计划版本类型"
                          value={versionType}
                          placeholder="小版本"
                          onChange={(event) => setVersionType(event.target.value)}
                        />
                      </label>
                      <div className="workspace-actions settings-card-actions">
                        <button
                          type="button"
                          className="primary"
                          disabled={savePushPlanSettings.isPending}
                          onClick={() =>
                            savePushPlanSettings.mutate({
                              project_name: projectName,
                              version_type: versionType,
                            })
                          }
                        >
                          {savePushPlanSettings.isPending ? "保存中…" : "保存推送计划默认值"}
                        </button>
                      </div>
                      {savePushPlanSettings.isSuccess ? (
                        <ToastMessage>推送计划默认值已保存</ToastMessage>
                      ) : null}
                      {savePushPlanSettings.error instanceof ApiClientError ? (
                        <p role="alert">{savePushPlanSettings.error.message}</p>
                      ) : null}
                      <small className="settings-footnote">
                        提示词与模型调用只在当前电脑执行，密钥不进入服务端数据库。
                      </small>
                    </>
                  ) : (
                    <p className="muted">
                      {pushPlanSettings.isError ? "推送计划加载失败" : "加载中…"}
                    </p>
                  )}
                </div>
              </article>
              <article id="settings-notifications" className="settings-section">
                <div className="settings-copy settings-card-heading">
                  <SettingsSymbol name="bell" />
                  <div>
                    <h2>通知配置</h2>
                    <p>按功能设置群机器人，Webhook 保存于服务端数据库，密钥加密存储。</p>
                  </div>
                </div>
                <div className="settings-fields">
                  <NotificationFeatureCard
                    purpose="review"
                    title="版本审查"
                    channels={channels}
                    loaded={notifications.isSuccess}
                  />
                  <NotificationFeatureCard
                    purpose="plan"
                    title="版本计划"
                    channels={channels}
                    loaded={notifications.isSuccess}
                  />
                </div>
              </article>
              <article id="settings-data" className="settings-section derived">
                <div className="settings-copy">
                  <h2>数据落点</h2>
                  <p>Workspace 位于当前电脑。业务数据库由服务端独立保存。</p>
                </div>
                <dl className="path-list">
                  <dt>Workspace</dt>
                  <dd>
                    <SoftPath text={settings.data?.paths?.workspaces || root || "未设置"} />
                  </dd>
                  <dt>版本报告</dt>
                  <dd>
                    <SoftPath text={settings.data?.paths?.reports || "未设置"} />
                  </dd>
                  <dt>数据库</dt>
                  <dd>
                    <code>由服务端保存</code>
                  </dd>
                </dl>
              </article>
              {save.error instanceof ApiClientError ? (
                <div className="error-box">{save.error.message}</div>
              ) : null}
              {saved ? <ToastMessage>设置已保存</ToastMessage> : null}
              <div className="settings-save">
                <span>路径、工具和 AI 密钥保存在当前电脑的客户端中</span>
                <button className="primary" disabled={save.isPending}>
                  {save.isPending ? "保存中" : "保存设置"}
                </button>
              </div>
            </form>
          </div>
        )}
      </section>
    </WorkbenchFrame>
  );
}
