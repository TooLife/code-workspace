import { ApiClientError, apiFetch } from "../../api/client.ts";
import {
  useNotifications,
  useClearNotification,
  useSaveNotificationChannels,
  useTestNotification,
  useSaveVersionBaseline,
  useVersionNumbering,
} from "../../api/hooks.ts";
import {
  useAgentToolsCatalog,
  useAiModels,
  useDefaultDirectory,
  useLocalSettings,
  useMcpServers,
  useRefreshAiModels,
  useSaveLocalSettings,
  useSelectDirectory,
  useSkillCatalog,
  useSystemUpdateStatus,
  useTeamMode,
  useTestAiModel,
} from "../../api/local.ts";
import type {
  NotificationChannel,
  NotificationPurpose,
  VersionNumbering,
  VersionNumberingItemPreview,
  VersionNumberingPreview,
} from "../../api/types.ts";
import {
  Activity,
  ArrowRight,
  ArrowUpCircle,
  Bell,
  Cpu,
  Database,
  FolderGit2,
  Lock,
  Monitor,
  Moon,
  Palette,
  Plug,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Sun,
  Tag,
  Terminal,
  Users,
  Wrench,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AppShell } from "../../components/AppShell.tsx";
import { ErrorState, SoftPath, ToastMessage } from "../../components/Ui.tsx";
import { type ThemePreference, useThemePreference } from "../../lib/theme-store.ts";
import { AgentToolsPanel } from "./AgentToolsPanel.tsx";
import { AiRoutingPanel } from "./AiRoutingPanel.tsx";
import { CustomSkillsPanel } from "./CustomSkillsPanel.tsx";
import { McpSettingsPanel } from "./McpSettingsPanel.tsx";
import { PipelineWatchSettingsPanel } from "./PipelineWatchSettingsPanel.tsx";
import { SystemUpdatePanel } from "./SystemUpdatePanel.tsx";
import { TeamSettingsPanel } from "./TeamSettingsPanel.tsx";
import { WorkerAgentsPanel } from "./WorkerAgentsPanel.tsx";

type SettingsSectionId =
  | "ai"
  | "mcp"
  | "agent-tools"
  | "skills"
  | "appearance"
  | "local"
  | "tools"
  | "team"
  | "pipelines"
  | "version-numbering"
  | "notifications"
  | "data"
  | "system-update";

const SECTION_HASH_MAP: Record<string, SettingsSectionId> = {
  "#settings-ai": "ai",
  "#settings-mcp": "mcp",
  "#settings-agent-tools": "agent-tools",
  "#settings-skills": "skills",
  "#settings-appearance": "appearance",
  "#settings-local": "local",
  "#settings-tools": "tools",
  "#settings-team": "team",
  "#settings-pipelines": "pipelines",
  "#settings-version-numbering": "version-numbering",
  "#settings-notifications": "notifications",
  "#settings-data": "data",
  "#settings-system-update": "system-update",
};

const APPEARANCE_OPTIONS: Array<{
  id: ThemePreference;
  label: string;
  desc: string;
  swatchClass: string;
  icon: typeof Sun;
}> = [
  {
    id: "light",
    label: "浅色",
    desc: "明亮柔和的浅色界面，适合日间阅读与专注协作",
    swatchClass: "is-light",
    icon: Sun,
  },
  {
    id: "dark",
    label: "深色",
    desc: "低眩光深色高对比界面，适合夜间与暗光环境",
    swatchClass: "is-dark",
    icon: Moon,
  },
  {
    id: "system",
    label: "跟随系统",
    desc: "随 macOS / Windows 系统浅深色外观自动切换",
    swatchClass: "is-system",
    icon: Monitor,
  },
];

function resolveSectionFromHash(hash: string): SettingsSectionId {
  return SECTION_HASH_MAP[hash] ?? "ai";
}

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
  ["cursor", "Cursor / Cursor Agent", "Cursor / Cursor Agent 命令", "cursor"],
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
  purpose: NotificationPurpose;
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
  const location = useLocation();
  const navigate = useNavigate();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() =>
    resolveSectionFromHash(location.hash),
  );

  useEffect(() => {
    if (location.hash && SECTION_HASH_MAP[location.hash]) {
      setActiveSection(SECTION_HASH_MAP[location.hash]);
    }
  }, [location.hash]);

  function selectSection(id: SettingsSectionId) {
    setActiveSection(id);
    const nextHash = `#settings-${id}`;
    if (location.hash !== nextHash) {
      navigate(
        { pathname: location.pathname, search: location.search, hash: nextHash },
        { replace: true },
      );
    }
  }

  const settings = useLocalSettings();
  const save = useSaveLocalSettings();
  const testAi = useTestAiModel();
  const selectDirectory = useSelectDirectory();
  const useDefault = useDefaultDirectory();
  const notifications = useNotifications();
  const numbering = useVersionNumbering();
  const saveBaseline = useSaveVersionBaseline();
  const mcpQuery = useMcpServers();
  const toolsCatalogQuery = useAgentToolsCatalog();
  const skillsCatalogQuery = useSkillCatalog();
  const systemUpdate = useSystemUpdateStatus();
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;

  useEffect(() => {
    if (!teamMode.isLoading && !teamEnabled && activeSection === "pipelines") {
      setActiveSection("team");
    }
  }, [teamMode.isLoading, teamEnabled, activeSection]);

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

  const hasApiKey = Boolean(settings.data?.ai?.apiKeySet);
  const aiGatewayConfigured = Boolean(settings.data?.ai?.baseUrl?.trim() && hasApiKey);
  const aiModelsQuery = useAiModels({ enabled: aiGatewayConfigured });
  const refreshAiModels = useRefreshAiModels();
  const gatewayModels = Array.isArray(aiModelsQuery.data?.models) ? aiModelsQuery.data.models : [];
  const gatewayModelsLoading = aiModelsQuery.isLoading || refreshAiModels.isPending;
  const gatewayModelsError =
    (refreshAiModels.error instanceof Error ? refreshAiModels.error.message : "") ||
    aiModelsQuery.data?.error ||
    "";

  const mcpList = Array.isArray(mcpQuery.data?.items) ? mcpQuery.data.items : [];
  const toolsTotalCount =
    toolsCatalogQuery.data?.summary?.total ??
    (Array.isArray(toolsCatalogQuery.data?.items) ? toolsCatalogQuery.data.items.length : 0);
  const toolsEnabledCount = toolsCatalogQuery.data?.summary?.enabledCount ?? toolsTotalCount;
  const skillItems = Array.isArray(skillsCatalogQuery.data?.items)
    ? skillsCatalogQuery.data.items
    : [];
  const skillsTotalCount = skillsCatalogQuery.data?.summary?.total ?? skillItems.length;
  const skillsEnabledCount =
    skillsCatalogQuery.data?.summary?.enabledCount ??
    skillItems.filter((item) => item.enabled !== false).length;

  const aiDirty = useMemo(
    () =>
      Boolean(settings.data) &&
      (baseUrl !== (settings.data?.ai?.baseUrl || "") ||
        model !== (settings.data?.ai?.model || "") ||
        apiKey.trim() !== ""),
    [settings.data, baseUrl, model, apiKey],
  );
  const localPathDirty = useMemo(
    () => Boolean(settings.data) && git !== (settings.data?.git || "git"),
    [settings.data, git],
  );
  const toolsDirty = useMemo(
    () =>
      Boolean(settings.data) &&
      TOOLS.some(([key]) => (tools[key] || "") !== (settings.data?.tools?.[key] || "")),
    [settings.data, tools],
  );
  const localDirty = aiDirty || localPathDirty || toolsDirty;
  const isLocalFormSection =
    activeSection === "ai" || activeSection === "local" || activeSection === "tools";

  function resetLocalDraft() {
    if (!settings.data) return;
    setGit(settings.data.git || "git");
    setTools(settings.data.tools ?? {});
    setBaseUrl(settings.data.ai?.baseUrl || "");
    setModel(settings.data.ai?.model || "");
    setApiKey("");
    setSaved(false);
  }

  function saveLocalSettings() {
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
  }

  const theme = useThemePreference();
  const navGroups: Array<{
    group: string;
    items: Array<{
      id: SettingsSectionId;
      label: string;
      icon: typeof Cpu;
      badge?: string;
      dirty?: boolean;
    }>;
  }> = [
    {
      group: "AGENT 能力",
      items: [
        {
          id: "ai",
          label: "AI 与路由",
          icon: Cpu,
          ...(gatewayModels.length > 0 ? { badge: String(gatewayModels.length) } : {}),
          dirty: aiDirty,
        },
        {
          id: "mcp",
          label: "MCP 服务器",
          icon: Plug,
          ...(mcpList.length > 0 ? { badge: String(mcpList.length) } : {}),
        },
        {
          id: "agent-tools",
          label: "Agent Tools",
          icon: Wrench,
          ...(toolsTotalCount > 0 ? { badge: `${toolsEnabledCount}/${toolsTotalCount}` } : {}),
        },
        {
          id: "skills",
          label: "Skills 管理",
          icon: Sparkles,
          ...(skillsTotalCount > 0 ? { badge: `${skillsEnabledCount}/${skillsTotalCount}` } : {}),
        },
      ],
    },
    {
      group: "本机环境",
      items: [
        {
          id: "appearance",
          label: "外观主题",
          icon: Palette,
          badge:
            theme.preference === "system"
              ? "跟随系统"
              : theme.resolved === "dark"
                ? "深色"
                : "浅色",
        },
        { id: "local", label: "本地路径", icon: FolderGit2, dirty: localPathDirty },
        { id: "tools", label: "工具命令", icon: Terminal, dirty: toolsDirty },
      ],
    },
    {
      group: "协作与系统",
      items: [
        {
          id: "team",
          label: "团队与共享",
          icon: Users,
          badge: teamEnabled ? teamMode.currentMember || "已开启" : "未开启",
        },
        ...(teamEnabled ? [{ id: "pipelines" as const, label: "流水线联动", icon: Activity }] : []),
        { id: "version-numbering", label: "版本编号", icon: Tag },
        { id: "notifications", label: "通知配置", icon: Bell },
        { id: "data", label: "数据落点", icon: Database },
        {
          id: "system-update",
          label: "系统更新",
          icon: ArrowUpCircle,
          ...(systemUpdate.data?.hasUpdate ? { badge: "新版本" } : {}),
        },
      ],
    },
  ];

  return (
    <AppShell>
      <section className="page enter unified-detail settings-detail settings-page settings-console-page">
        <header className="agent-page-header settings-console-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">设置</h1>
          </div>
          {localDirty && !isLocalFormSection ? (
            <div className="settings-dirty-banner">
              <span className="settings-status-dot is-warn" aria-hidden="true" />
              <span>有未保存的本机配置</span>
              <button type="button" onClick={resetLocalDraft}>
                <RotateCcw size={12} />
                <span>撤销</span>
              </button>
              <button
                type="button"
                className="primary"
                disabled={save.isPending}
                onClick={saveLocalSettings}
              >
                {save.isPending ? "保存中…" : "保存设置"}
              </button>
            </div>
          ) : null}
        </header>

        {settings.isLoading && !settings.data ? (
          <div className="skeleton detail" />
        ) : settings.isError && !settings.data ? (
          <ErrorState
            title="本机设置加载失败"
            error={settings.error}
            detail="无法连接本机客户端，请确认客户端进程正常运行后重试。"
            onRetry={() => void settings.refetch()}
          />
        ) : (
          <>
            {settings.isError ? (
              <ErrorState
                compact
                title="本机设置刷新失败"
                error={settings.error}
                onRetry={() => void settings.refetch()}
              />
            ) : null}

            <div className="settings-console-layout">
              <nav className="settings-console-nav" aria-label="设置分组">
                {navGroups.map((section) => (
                  <div className="settings-nav-group" key={section.group}>
                    <span className="settings-nav-group-label">{section.group}</span>
                    {section.items.map((item) => {
                      const Icon = item.icon;
                      const active = activeSection === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={"settings-nav-item" + (active ? " is-active" : "")}
                          aria-current={active ? "page" : undefined}
                          onClick={() => selectSection(item.id)}
                        >
                          <span className="settings-nav-item-main">
                            <Icon size={14} className="settings-nav-item-icon" />
                            <span>{item.label}</span>
                            {item.dirty ? (
                              <span
                                className="settings-status-dot is-warn"
                                title="有未保存更改"
                                aria-hidden="true"
                              />
                            ) : null}
                          </span>
                          {item.badge ? (
                            <span className="settings-nav-badge">{item.badge}</span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ))}
                <div className="settings-nav-security">
                  <ShieldCheck size={13} />
                  <span>{hasApiKey ? "AI 密钥已保存在本机" : "尚未保存 AI 密钥"}</span>
                </div>
              </nav>

              <div className="settings-console-main">
                {save.error instanceof ApiClientError ? (
                  <div className="error-box">{save.error.message}</div>
                ) : null}
                {saved ? (
                  <ToastMessage>
                    {baseUrl && model ? "设置已保存（含 AI 模型配置）" : "设置已保存"}
                  </ToastMessage>
                ) : null}

                {activeSection === "ai" ? (
                  <article id="settings-ai" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Cpu size={15} />
                        </span>
                        <div>
                          <h2>AI 与路由</h2>
                          <p>配置本机主模型网关，并按任务角色分派可用模型。</p>
                        </div>
                      </div>
                      <div className="workspace-actions">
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
                          onClick={() => testAi.mutate(undefined)}
                        >
                          {testAi.isPending ? "测试中…" : "测试连接"}
                        </button>
                        {localDirty ? (
                          <button type="button" onClick={resetLocalDraft}>
                            撤销
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="primary"
                          disabled={save.isPending}
                          onClick={saveLocalSettings}
                        >
                          {save.isPending ? "保存中…" : "保存设置"}
                        </button>
                      </div>
                    </header>

                    <div className="settings-panel-body">
                      <form
                        className="settings-fields"
                        onSubmit={(event) => {
                          event.preventDefault();
                          saveLocalSettings();
                        }}
                      >
                        <div className="settings-gateway-grid">
                          <label>
                            模型地址
                            <input
                              aria-label="模型地址"
                              spellCheck={false}
                              value={baseUrl}
                              placeholder="https://api.example.com/v1"
                              onChange={(event) => {
                                setBaseUrl(event.target.value);
                                setSaved(false);
                              }}
                            />
                          </label>
                          <label>
                            模型
                            <input
                              aria-label="模型"
                              list={gatewayModels.length > 0 ? "primary-ai-models" : undefined}
                              spellCheck={false}
                              value={model}
                              placeholder="gpt-4.1"
                              onChange={(event) => {
                                setModel(event.target.value);
                                setSaved(false);
                              }}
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
                              onChange={(event) => {
                                setApiKey(event.target.value);
                                setSaved(false);
                              }}
                            />
                          </label>
                        </div>
                        {gatewayModels.length > 0 ? (
                          <datalist id="primary-ai-models">
                            {gatewayModels.map((item) => (
                              <option key={item.id} value={item.id} />
                            ))}
                          </datalist>
                        ) : null}
                        {testAi.data?.success ? <ToastMessage>AI 模型连接正常</ToastMessage> : null}
                        {testAi.error instanceof ApiClientError ? (
                          <p role="alert">{testAi.error.message}</p>
                        ) : null}
                      </form>

                      <AiRoutingPanel
                        profiles={settings.data?.aiProfiles ?? []}
                        routing={settings.data?.aiRouting ?? {}}
                        primaryModel={settings.data?.ai?.model || model}
                        aiConfigured={aiGatewayConfigured}
                        gatewayModels={gatewayModels}
                        modelsLoading={gatewayModelsLoading}
                        modelsError={gatewayModelsError}
                        onRefreshModels={() => refreshAiModels.mutate()}
                      />
                    </div>
                  </article>
                ) : null}

                {activeSection === "mcp" ? (
                  <article id="settings-mcp" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Plug size={15} />
                        </span>
                        <div>
                          <h2>MCP 服务器</h2>
                          <p>
                            在本机客户端挂载 stdio 或 Streamable HTTP MCP
                            服务器，打通数据库、文档与外部研发工具。
                          </p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <McpSettingsPanel />
                    </div>
                  </article>
                ) : null}

                {activeSection === "agent-tools" ? (
                  <article id="settings-agent-tools" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Wrench size={15} />
                        </span>
                        <div>
                          <h2>Agent Tools</h2>
                          <p>
                            查看并控制系统内置对话工具与隔离代码分析工具，停用主对话工具后即时生效并节省上下文
                            Token。
                          </p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <AgentToolsPanel />
                    </div>
                  </article>
                ) : null}

                {activeSection === "skills" ? (
                  <article id="settings-skills" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Sparkles size={15} />
                        </span>
                        <div>
                          <h2>Skills 管理</h2>
                          <p>
                            统一管理系统内置 Skills 与本机自定义
                            Skills，支持按需启停、覆写提示词与零代码声明式新建。
                          </p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <CustomSkillsPanel />
                    </div>
                  </article>
                ) : null}

                {activeSection === "appearance" ? (
                  <article id="settings-appearance" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Palette size={15} />
                        </span>
                        <div>
                          <h2>外观主题</h2>
                          <p>
                            在本机客户端实时切换浅色、深色或跟随系统外观，与左下角菜单中的快捷切换按钮保持双向同步。
                          </p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <div
                        className="settings-appearance-grid"
                        role="radiogroup"
                        aria-label="客户端外观主题"
                      >
                        {APPEARANCE_OPTIONS.map((option) => {
                          const OptionIcon = option.icon;
                          const active = theme.preference === option.id;
                          return (
                            <button
                              key={option.id}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              className={"settings-appearance-card" + (active ? " is-active" : "")}
                              onClick={() => theme.setPreference(option.id)}
                            >
                              <div
                                className={"settings-appearance-swatch " + option.swatchClass}
                                aria-hidden="true"
                              >
                                <span className="settings-swatch-orb" />
                                <span className="settings-swatch-pill" />
                              </div>
                              <div className="settings-appearance-copy">
                                <div className="settings-appearance-head">
                                  <span>
                                    <OptionIcon size={14} />
                                    {option.label}
                                  </span>
                                  {active ? <small>当前</small> : null}
                                </div>
                                <small>{option.desc}</small>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </article>
                ) : null}

                {activeSection === "local" ? (
                  <article id="settings-local" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <FolderGit2 size={15} />
                        </span>
                        <div>
                          <h2>本地路径</h2>
                          <p>
                            Workspace、克隆仓库与 Git worktree 保存在当前电脑，与服务端数据库解耦。
                          </p>
                        </div>
                      </div>
                      <div className="workspace-actions">
                        {localDirty ? (
                          <button type="button" onClick={resetLocalDraft}>
                            撤销
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="primary"
                          disabled={save.isPending}
                          onClick={saveLocalSettings}
                        >
                          {save.isPending ? "保存中…" : "保存设置"}
                        </button>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <div className="settings-kv-stack">
                        <div className="settings-kv-block">
                          <div className="settings-kv-head">
                            <div>
                              <strong>工作台根目录</strong>
                              <small>
                                {(settings.data?.mountedWorkspaceCount ?? 0) > 0
                                  ? `工作目录下还有 ${settings.data?.mountedWorkspaceCount} 个本机副本，暂不能更换。请先到 Workspace 页面移除这些本机副本。`
                                  : root
                                    ? "Workspace、仓库和 Git worktree 都保存在这里，服务端数据不随此目录移动。"
                                    : "还没有工作目录。可以先用默认位置或点击选择工作目录。"}
                              </small>
                            </div>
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
                          </div>
                          <div className="path-static">
                            {root ? (
                              <SoftPath text={root} />
                            ) : (
                              <span className="path-static-empty">未选择工作目录</span>
                            )}
                          </div>
                        </div>

                        <div className="settings-kv-block">
                          <div className="settings-kv-head">
                            <div>
                              <strong>Git 程序路径</strong>
                              <small>
                                用于克隆仓库、创建 worktree、代码检索与冲突预合并检测（需 Git
                                2.38+）。
                              </small>
                            </div>
                            <span
                              className={
                                "settings-chip" +
                                (settings.data?.gitReady === false ? " is-confirm" : "")
                              }
                            >
                              <span
                                className={
                                  "settings-status-dot" +
                                  (settings.data?.gitReady === false
                                    ? " is-warn"
                                    : settings.data?.gitVersion
                                      ? " is-ok"
                                      : "")
                                }
                                aria-hidden="true"
                              />
                              <span>
                                {settings.data?.gitVersion || "尚未检测到 Git"}
                                {settings.data && settings.data.gitReady === false
                                  ? " · 需要 2.38 或更高版本"
                                  : ""}
                              </span>
                            </span>
                          </div>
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
                        </div>
                      </div>
                    </div>
                  </article>
                ) : null}

                {activeSection === "tools" ? (
                  <article id="settings-tools" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Terminal size={15} />
                        </span>
                        <div>
                          <h2>工具命令</h2>
                          <p>
                            配置本机 IDE 与外部 Coding Agent 启动命令，留空时自动使用系统默认命令。
                          </p>
                        </div>
                      </div>
                      <div className="workspace-actions">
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
                              setDetectToolsError(
                                reason instanceof Error ? reason.message : "识别失败",
                              );
                            } finally {
                              setDetectingTools(false);
                            }
                          }}
                        >
                          <RefreshCw size={12} />
                          <span>{detectingTools ? "识别中…" : "重新识别"}</span>
                        </button>
                        {localDirty ? (
                          <button type="button" onClick={resetLocalDraft}>
                            撤销
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="primary"
                          disabled={save.isPending}
                          onClick={saveLocalSettings}
                        >
                          {save.isPending ? "保存中…" : "保存设置"}
                        </button>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      {detectToolsError ? <p role="alert">{detectToolsError}</p> : null}
                      <WorkerAgentsPanel />
                      <div className="settings-fields settings-tools-grid">
                        {TOOLS.map(([key, label, accessible, placeholder]) => (
                          <label key={key} className="settings-tool-input-card">
                            <span className="settings-tool-input-label">
                              <span>{label}</span>
                              <code>{placeholder}</code>
                            </span>
                            <input
                              aria-label={accessible}
                              name={key}
                              spellCheck={false}
                              placeholder={placeholder}
                              value={tools[key] || ""}
                              onChange={(event) => {
                                setTools({ ...tools, [key]: event.target.value });
                                setSaved(false);
                              }}
                            />
                          </label>
                        ))}
                      </div>
                    </div>
                  </article>
                ) : null}

                {activeSection === "version-numbering" ? (
                  <article id="settings-version-numbering" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Tag size={15} />
                        </span>
                        <div>
                          <h2>版本编号</h2>
                          <p>控制是否启用自动版本号顺延；关闭时默认使用发布日期作为版本名称。</p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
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
                        ) : numbering.isError ? (
                          <ErrorState
                            compact
                            title="版本编号配置加载失败"
                            error={numbering.error}
                            onRetry={() => void numbering.refetch()}
                          />
                        ) : (
                          <p className="muted">加载中…</p>
                        )}
                      </div>
                    </div>
                  </article>
                ) : null}

                {activeSection === "notifications" ? (
                  <article id="settings-notifications" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Bell size={15} />
                        </span>
                        <div>
                          <h2>通知配置</h2>
                          <p>按场景设置群机器人渠道，Webhook 保存于服务端数据库，密钥加密存储。</p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <div className="settings-fields settings-notify-grid">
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
                        {teamEnabled ? (
                          <NotificationFeatureCard
                            purpose="team"
                            title="团队协作与部署提醒"
                            channels={channels}
                            loaded={notifications.isSuccess}
                          />
                        ) : null}
                      </div>
                    </div>
                  </article>
                ) : null}

                {activeSection === "pipelines" && teamEnabled ? (
                  <article id="settings-pipelines" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Activity size={15} />
                        </span>
                        <div>
                          <h2>流水线联动（CI/CD · ArgoCD · Webhook）</h2>
                          <p>
                            绑定本机已挂载的公司 CI/CD 与 ArgoCD MCP 工具，或复制服务端标准 Webhook
                            入口，实现合入 test 后的构建部署自动追踪与交付解锁。
                          </p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <PipelineWatchSettingsPanel />
                    </div>
                  </article>
                ) : null}

                {activeSection === "team" ? (
                  <article id="settings-team" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Users size={15} />
                        </span>
                        <div>
                          <h2>团队与共享</h2>
                          <p>
                            连接局域网共享服务端、设置本机成员身份并一键获取外部 AI 工具的只读 /mcp
                            接入配置。
                          </p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <TeamSettingsPanel />
                    </div>
                  </article>
                ) : null}

                {activeSection === "data" ? (
                  <article id="settings-data" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <Database size={15} />
                        </span>
                        <div>
                          <h2>数据落点</h2>
                          <p>明确区分本机客户端落盘路径与服务端持久化数据库边界。</p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <div className="settings-kv-stack">
                        <div className="settings-data-row">
                          <div className="settings-data-label">
                            <strong>Workspace 目录</strong>
                            <span className="settings-chip">本机客户端</span>
                          </div>
                          <div className="settings-data-value">
                            <SoftPath text={settings.data?.paths?.workspaces || root || "未设置"} />
                          </div>
                        </div>
                        <div className="settings-data-row">
                          <div className="settings-data-label">
                            <strong>版本审查报告与轨迹</strong>
                            <span className="settings-chip">本机客户端</span>
                          </div>
                          <div className="settings-data-value">
                            <SoftPath text={settings.data?.paths?.reports || "未设置"} />
                          </div>
                        </div>
                        <div className="settings-data-row">
                          <div className="settings-data-label">
                            <strong>业务元数据与会话历史</strong>
                            <span className="settings-chip">服务端 PostgreSQL</span>
                          </div>
                          <div className="settings-data-value">
                            <code>由服务端保存（AI 密钥与 MCP 凭证不入库）</code>
                          </div>
                        </div>
                      </div>
                    </div>
                  </article>
                ) : null}

                {activeSection === "system-update" ? (
                  <article id="settings-system-update" className="settings-panel-surface">
                    <header className="settings-panel-head">
                      <div className="settings-panel-title-wrap">
                        <span className="settings-panel-icon">
                          <ArrowUpCircle size={15} />
                        </span>
                        <div>
                          <h2>系统更新</h2>
                          <p>
                            监测 GitHub Releases
                            新版本、透视数据库表结构迁移风险并一键完成本机更新与跨平台重启。
                          </p>
                        </div>
                      </div>
                    </header>
                    <div className="settings-panel-body">
                      <SystemUpdatePanel />
                    </div>
                  </article>
                ) : null}
              </div>
            </div>
          </>
        )}
      </section>
    </AppShell>
  );
}
