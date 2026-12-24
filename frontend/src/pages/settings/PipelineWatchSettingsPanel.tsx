import { Activity, Check, Copy, Link2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiClientError } from "../../api/client.ts";
import { usePipelineWatchConfig, useSavePipelineWatchConfig } from "../../api/collaboration.ts";
import { useMcpServers } from "../../api/local.ts";
import { ToastMessage } from "../../components/Ui.tsx";

function stringifyTemplate(tpl: Record<string, string> | undefined, fallback: string): string {
  if (!tpl || Object.keys(tpl).length === 0) return fallback;
  return JSON.stringify(tpl, null, 2);
}

function parseTemplate(raw: string): Record<string, string> | null {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k.trim()) out[k.trim()] = String(v ?? "");
    }
    return out;
  } catch {
    return null;
  }
}

export function PipelineWatchSettingsPanel() {
  const configQuery = usePipelineWatchConfig();
  const saveConfig = useSavePipelineWatchConfig();
  const mcpQuery = useMcpServers();

  const [ciMcpServerId, setCiMcpServerId] = useState("");
  const [ciToolName, setCiToolName] = useState("");
  const [ciArgsText, setCiArgsText] = useState("");
  const [argoMcpServerId, setArgoMcpServerId] = useState("");
  const [argoToolName, setArgoToolName] = useState("");
  const [argoArgsText, setArgoArgsText] = useState("");
  const [wikiMcpServerId, setWikiMcpServerId] = useState("");
  const [pollIntervalSec, setPollIntervalSec] = useState(15);
  const [timeoutMinutes, setTimeoutMinutes] = useState(20);
  const [autoWatchOnMergeTest, setAutoWatchOnMergeTest] = useState(false);
  const [templateError, setTemplateError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const [copiedKey, setCopiedKey] = useState("");

  useEffect(() => {
    const cfg = configQuery.data?.config;
    if (!cfg) return;
    setCiMcpServerId(cfg.ciMcpServerId || "");
    setCiToolName(cfg.ciToolName || "");
    setCiArgsText(
      stringifyTemplate(
        cfg.ciArgsTemplate,
        '{\n  "project": "{{ci_project}}",\n  "branch": "{{branch}}",\n  "commit_sha": "{{commit_sha}}"\n}',
      ),
    );
    setArgoMcpServerId(cfg.argoMcpServerId || "");
    setArgoToolName(cfg.argoToolName || "");
    setArgoArgsText(stringifyTemplate(cfg.argoArgsTemplate, '{\n  "app": "{{argocd_app}}"\n}'));
    setWikiMcpServerId(cfg.wikiMcpServerId || "");
    setPollIntervalSec(cfg.pollIntervalSec ?? 15);
    setTimeoutMinutes(cfg.timeoutMinutes ?? 20);
    setAutoWatchOnMergeTest(Boolean(cfg.autoWatchOnMergeTest));
  }, [configQuery.data]);

  const mcpServers = mcpQuery.data?.items ?? [];
  const ciTools = mcpServers.find((item) => item.id === ciMcpServerId)?.status?.tools ?? [];
  const argoTools = mcpServers.find((item) => item.id === argoMcpServerId)?.status?.tools ?? [];
  const webhookUrls = configQuery.data?.webhookUrls;
  const activeWatches = configQuery.data?.activeWatches ?? [];

  async function copyUrl(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? "" : curr)), 1800);
    } catch {
      // ignore clipboard restrictions
    }
  }

  function handleSave() {
    setTemplateError("");
    setSavedNotice("");
    const ciArgsTemplate = parseTemplate(ciArgsText);
    if (!ciArgsTemplate) {
      setTemplateError("CI/CD MCP 参数模板不是合法 JSON 对象，请检查语法。");
      return;
    }
    const argoArgsTemplate = parseTemplate(argoArgsText);
    if (!argoArgsTemplate) {
      setTemplateError("ArgoCD MCP 参数模板不是合法 JSON 对象，请检查语法。");
      return;
    }
    saveConfig.mutate(
      {
        ciMcpServerId: ciMcpServerId.trim(),
        ciToolName: ciToolName.trim(),
        ciArgsTemplate,
        argoMcpServerId: argoMcpServerId.trim(),
        argoToolName: argoToolName.trim(),
        argoArgsTemplate,
        wikiMcpServerId: wikiMcpServerId.trim(),
        pollIntervalSec: Math.max(5, Math.min(300, Number(pollIntervalSec) || 15)),
        timeoutMinutes: Math.max(2, Math.min(180, Number(timeoutMinutes) || 20)),
        autoWatchOnMergeTest,
      },
      {
        onSuccess: () => setSavedNotice("流水线 MCP 追踪配置已保存到本机"),
      },
    );
  }

  if (configQuery.isLoading && !configQuery.data) {
    return <p className="muted">正在加载流水线联动配置…</p>;
  }

  return (
    <div className="settings-kv-stack">
      {savedNotice ? <ToastMessage>{savedNotice}</ToastMessage> : null}

      <div className="settings-kv-block">
        <div className="settings-kv-head">
          <div>
            <strong>方式一：绑定本机已挂载的 CI/CD 与 ArgoCD MCP（零公司权限改造）</strong>
            <small>
              复用本机「MCP 服务器」中已连接的公司 CI/CD、ArgoCD、Wiki MCP，合入 <code>test</code>{" "}
              或运行 <code>/watch-deploy</code> 后自动轮询直到终态并群内 @提醒。
            </small>
          </div>
          {activeWatches.length > 0 ? (
            <Link className="settings-chip" to="/inbox?tab=watches">
              <Activity size={11} />
              <span>{activeWatches.length} 个追踪运行中</span>
            </Link>
          ) : null}
        </div>

        <div className="team-settings-grid">
          <label>
            CI/CD MCP 服务器
            <select
              aria-label="CI/CD MCP 服务器"
              value={ciMcpServerId}
              disabled={saveConfig.isPending}
              onChange={(event) => setCiMcpServerId(event.target.value)}
            >
              <option value="">未绑定（仅靠 Webhook 或手动）</option>
              {mcpServers.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name} ({server.id})
                </option>
              ))}
            </select>
          </label>
          <label>
            CI/CD 构建查询工具名
            <input
              aria-label="CI/CD 构建查询工具名"
              list={ciTools.length > 0 ? "ci-mcp-tool-list" : undefined}
              value={ciToolName}
              disabled={saveConfig.isPending}
              placeholder="例如 get_pipeline_status"
              onChange={(event) => setCiToolName(event.target.value)}
            />
            {ciTools.length > 0 ? (
              <datalist id="ci-mcp-tool-list">
                {ciTools.map((tool) => (
                  <option key={tool.name} value={tool.name} />
                ))}
              </datalist>
            ) : null}
          </label>

          <label className="team-field-wide">
            <span>CI/CD 参数映射模板（JSON）</span>
            <textarea
              aria-label="CI/CD 参数映射模板"
              rows={3}
              spellCheck={false}
              value={ciArgsText}
              disabled={saveConfig.isPending}
              onChange={(event) => setCiArgsText(event.target.value)}
            />
            <small>
              支持变量：<code>{"{{repo}}"}</code>、<code>{"{{ci_project}}"}</code>、
              <code>{"{{branch}}"}</code>、<code>{"{{commit_sha}}"}</code>、
              <code>{"{{environment}}"}</code>
            </small>
          </label>

          <label>
            ArgoCD MCP 服务器
            <select
              aria-label="ArgoCD MCP 服务器"
              value={argoMcpServerId}
              disabled={saveConfig.isPending}
              onChange={(event) => setArgoMcpServerId(event.target.value)}
            >
              <option value="">未绑定</option>
              {mcpServers.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name} ({server.id})
                </option>
              ))}
            </select>
          </label>
          <label>
            ArgoCD 应用查询工具名
            <input
              aria-label="ArgoCD 应用查询工具名"
              list={argoTools.length > 0 ? "argo-mcp-tool-list" : undefined}
              value={argoToolName}
              disabled={saveConfig.isPending}
              placeholder="例如 get_application"
              onChange={(event) => setArgoToolName(event.target.value)}
            />
            {argoTools.length > 0 ? (
              <datalist id="argo-mcp-tool-list">
                {argoTools.map((tool) => (
                  <option key={tool.name} value={tool.name} />
                ))}
              </datalist>
            ) : null}
          </label>

          <label className="team-field-wide">
            <span>ArgoCD 参数映射模板（JSON）</span>
            <textarea
              aria-label="ArgoCD 参数映射模板"
              rows={2}
              spellCheck={false}
              value={argoArgsText}
              disabled={saveConfig.isPending}
              onChange={(event) => setArgoArgsText(event.target.value)}
            />
            <small>
              支持变量：<code>{"{{argocd_app}}"}</code>、<code>{"{{repo}}"}</code>、
              <code>{"{{environment}}"}</code>
            </small>
          </label>

          <label>
            Wiki MCP 服务器（选填）
            <select
              aria-label="Wiki MCP 服务器"
              value={wikiMcpServerId}
              disabled={saveConfig.isPending}
              onChange={(event) => setWikiMcpServerId(event.target.value)}
            >
              <option value="">未绑定</option>
              {mcpServers.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name} ({server.id})
                </option>
              ))}
            </select>
          </label>

          <label>
            轮询间隔（秒） / 超时（分钟）
            <div className="pipeline-number-pair">
              <input
                aria-label="轮询间隔秒数"
                type="number"
                min={5}
                max={300}
                value={pollIntervalSec}
                disabled={saveConfig.isPending}
                onChange={(event) => setPollIntervalSec(Number(event.target.value) || 15)}
              />
              <input
                aria-label="超时分钟数"
                type="number"
                min={2}
                max={180}
                value={timeoutMinutes}
                disabled={saveConfig.isPending}
                onChange={(event) => setTimeoutMinutes(Number(event.target.value) || 20)}
              />
            </div>
          </label>
        </div>

        <label className="credential-clear">
          <input
            type="checkbox"
            checked={autoWatchOnMergeTest}
            disabled={saveConfig.isPending}
            onChange={(event) => setAutoWatchOnMergeTest(event.target.checked)}
          />
          <span>在本机将分支合入 test 后，默认自动启动构建与部署追踪</span>
        </label>

        {templateError ? (
          <div className="error-box" role="alert">
            {templateError}
          </div>
        ) : null}
        {saveConfig.error instanceof ApiClientError ? (
          <div className="error-box" role="alert">
            {saveConfig.error.message}
          </div>
        ) : null}

        <div className="workspace-actions settings-card-actions">
          <button
            type="button"
            className="primary"
            disabled={saveConfig.isPending}
            onClick={handleSave}
          >
            {saveConfig.isPending ? "保存中…" : "保存流水线配置"}
          </button>
          <Link className="button-link" to="/inbox?tab=watches">
            查看构建部署追踪看板 →
          </Link>
        </div>
      </div>

      <div className="settings-kv-block">
        <div className="settings-kv-head">
          <div>
            <strong>方式二：服务端标准 Webhook 回调入口（CI/CD 与 ArgoCD 实时推送）</strong>
            <small>
              若公司运维允许配置 Webhook，直接将下方地址配置到 GitLab / GitHub / ArgoCD
              Notifications 或通用流水线回调；服务端设置 <code>CWM_WEBHOOK_TOKEN</code>{" "}
              时请在请求头附带 <code>X-Webhook-Token</code> 或 <code>Authorization: Bearer</code>。
            </small>
          </div>
          <span className="settings-chip">
            <Link2 size={11} />
            <span>实时推送</span>
          </span>
        </div>

        {webhookUrls ? (
          <div className="pipeline-webhook-list">
            {(
              [
                ["generic", "通用 JSON", webhookUrls.generic],
                ["gitlab", "GitLab Pipeline", webhookUrls.gitlab],
                ["github", "GitHub Actions", webhookUrls.github],
                ["argocd", "ArgoCD Notifications", webhookUrls.argocd],
              ] as const
            ).map(([key, label, url]) => (
              <div className="pipeline-webhook-row" key={key}>
                <span className="pipeline-webhook-label">{label}</span>
                <code>{url}</code>
                <button type="button" onClick={() => void copyUrl(key, url)}>
                  {copiedKey === key ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === key ? "已复制" : "复制"}</span>
                </button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
