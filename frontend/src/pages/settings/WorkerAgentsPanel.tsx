import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import {
  useSaveWorkerAgentOverrides,
  useWorkerAgentCatalog,
  workerTransportLabel,
  type WorkerAgentId,
  type WorkerAgentOverrides,
} from "../../api/workspace-artifacts.ts";
import { ToastMessage } from "../../components/Ui.tsx";

const ENGINE_HINTS: Record<WorkerAgentId, { acpPlaceholder: string; cliPlaceholder: string }> = {
  claude: { acpPlaceholder: "claude-agent-acp", cliPlaceholder: "claude" },
  grok: { acpPlaceholder: "grok-acp", cliPlaceholder: "grok" },
  codex: { acpPlaceholder: "codex-acp", cliPlaceholder: "codex" },
  antigravity: { acpPlaceholder: "agy (默认走 agy acp)", cliPlaceholder: "agy" },
};

export function WorkerAgentsPanel() {
  const catalog = useWorkerAgentCatalog();
  const saveOverrides = useSaveWorkerAgentOverrides();
  const [draft, setDraft] = useState<WorkerAgentOverrides>({});
  const [dirty, setDirty] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    if (catalog.data?.overrides && !dirty) {
      setDraft(catalog.data.overrides);
    }
  }, [catalog.data?.overrides, dirty]);

  const updateField = (
    agentId: WorkerAgentId,
    field: "acpCommand" | "cliCommand" | "appCommand",
    value: string,
  ) => {
    setDraft((prev) => ({
      ...prev,
      [agentId]: {
        ...prev[agentId],
        [field]: value,
      },
    }));
    setDirty(true);
    setSavedNotice(false);
  };

  const handleSave = () => {
    saveOverrides.mutate(draft, {
      onSuccess: (res) => {
        setDraft(res.overrides ?? {});
        setDirty(false);
        setSavedNotice(true);
      },
    });
  };

  const agents = catalog.data?.agents ?? [];

  return (
    <div className="settings-kv-block">
      <div className="settings-kv-head">
        <div>
          <strong>Worker Agent 驱动与协议通道（ACP-First）</strong>
          <small>
            主控会话派发给 Claude / Grok / Codex / Antigravity 时，优先通过标准 ACP
            双向协议常驻运行（原生支持实时 Plan、双向权限审批与 MCP 注入），其次自动回退 Stream-JSON
            或桌面 App 透明交接。
          </small>
        </div>
        <div className="workspace-actions">
          <button
            type="button"
            className="tool-refresh"
            disabled={catalog.isFetching}
            onClick={() => void catalog.refetch()}
          >
            <RefreshCw size={12} />
            <span>{catalog.isFetching ? "探测中…" : "重新探测协议"}</span>
          </button>
          <button
            type="button"
            className="primary"
            disabled={!dirty || saveOverrides.isPending}
            onClick={handleSave}
          >
            {saveOverrides.isPending ? "保存中…" : "保存驱动配置"}
          </button>
        </div>
      </div>

      {savedNotice ? <ToastMessage>Worker 驱动路径已保存并重新探测</ToastMessage> : null}
      {saveOverrides.isError ? (
        <p role="alert">
          {saveOverrides.error instanceof Error ? saveOverrides.error.message : "保存失败"}
        </p>
      ) : null}

      <div className="settings-fields settings-tools-grid">
        {agents.map((agent) => {
          const hints = ENGINE_HINTS[agent.agentId];
          const entry = draft[agent.agentId] ?? {};
          const activeProbe = agent.transports.find(
            (t) => t.kind === agent.activeTransport && t.available,
          );
          return (
            <div key={agent.agentId} className="settings-tool-input-card">
              <div className="settings-tool-input-label">
                <span>
                  <strong>{agent.displayName}</strong>
                </span>
                <span className={"settings-chip" + (agent.available ? "" : " is-confirm")}>
                  <span
                    className={"settings-status-dot" + (agent.available ? " is-ok" : " is-warn")}
                    aria-hidden="true"
                  />
                  <span>{workerTransportLabel(agent.activeTransport)}</span>
                </span>
              </div>
              <small className="muted">
                {activeProbe?.note || agent.installHint || "未检测到可用通道"}
              </small>
              <label>
                <small>ACP 适配器路径（可选）</small>
                <input
                  aria-label={`${agent.displayName} ACP 路径`}
                  spellCheck={false}
                  placeholder={hints.acpPlaceholder}
                  value={entry.acpCommand || ""}
                  onChange={(e) => updateField(agent.agentId, "acpCommand", e.target.value)}
                />
              </label>
              <label>
                <small>CLI 路径（可选）</small>
                <input
                  aria-label={`${agent.displayName} CLI 路径`}
                  spellCheck={false}
                  placeholder={hints.cliPlaceholder}
                  value={entry.cliCommand || ""}
                  onChange={(e) => updateField(agent.agentId, "cliCommand", e.target.value)}
                />
              </label>
            </div>
          );
        })}
      </div>
    </div>
  );
}
