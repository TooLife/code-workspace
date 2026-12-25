import { Bot, Check, ChevronDown, Settings2, ShieldAlert, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import type { ManagedCliPermissionMode } from "../api/local.ts";
import {
  useWorkerAgentCatalog,
  workerAgentDisplayName,
  workerTransportLabel,
  type WorkerAgentAvailability,
  type WorkerAgentId,
} from "../api/workspace-artifacts.ts";

const FALLBACK_AGENTS: WorkerAgentAvailability[] = [
  {
    agentId: "claude",
    displayName: "Claude Code",
    shortLabel: "Claude",
    available: true,
    activeTransport: "acp",
    transports: [],
    capabilities: {
      streaming: true,
      nativePlanStream: true,
      interactivePermissions: true,
      mcpInjection: true,
      multiTurnPersistent: true,
    },
  },
  {
    agentId: "grok",
    displayName: "Grok",
    shortLabel: "Grok",
    available: true,
    activeTransport: "acp",
    transports: [],
    capabilities: {
      streaming: true,
      nativePlanStream: true,
      interactivePermissions: true,
      mcpInjection: true,
      multiTurnPersistent: true,
    },
  },
  {
    agentId: "codex",
    displayName: "Codex",
    shortLabel: "Codex",
    available: true,
    activeTransport: "acp",
    transports: [],
    capabilities: {
      streaming: true,
      nativePlanStream: true,
      interactivePermissions: true,
      mcpInjection: true,
      multiTurnPersistent: true,
    },
  },
  {
    agentId: "antigravity",
    displayName: "Antigravity",
    shortLabel: "Antigravity",
    available: true,
    activeTransport: "acp",
    transports: [],
    capabilities: {
      streaming: true,
      nativePlanStream: true,
      interactivePermissions: true,
      mcpInjection: true,
      multiTurnPersistent: true,
    },
  },
];

const PERM_OPTIONS: Array<{
  id: ManagedCliPermissionMode;
  label: string;
  desc: string;
}> = [
  { id: "plan", label: "只读 Plan", desc: "仅分析与出方案，不改文件" },
  { id: "edit", label: "协同编辑", desc: "允许工作区内改代码，高危命令走审批" },
  { id: "auto", label: "全自动", desc: "高危全自动执行，始终保留人工启动确认" },
];

export function ComposerWorkerSelector({
  selectedAgents,
  permissionMode = "edit",
  autoDispatch = false,
  compact = false,
  disabled = false,
  onChange,
}: {
  selectedAgents: WorkerAgentId[];
  permissionMode?: ManagedCliPermissionMode;
  autoDispatch?: boolean;
  compact?: boolean;
  disabled?: boolean;
  onChange: (next: {
    agents: WorkerAgentId[];
    permissionMode: ManagedCliPermissionMode;
    autoDispatch: boolean;
  }) => void;
}) {
  const catalog = useWorkerAgentCatalog();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [positionStyle, setPositionStyle] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (anchorRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || typeof window === "undefined") {
      setPositionStyle(null);
      return;
    }
    const updatePosition = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setPositionStyle(null);
        return;
      }
      const viewportW = window.innerWidth || 1280;
      const viewportH = window.innerHeight || 800;
      const popoverW = Math.min(312, viewportW - 24);
      const left = Math.max(12, Math.min(Math.round(rect.left), viewportW - popoverW - 12));
      const spaceAbove = rect.top - 16;
      const spaceBelow = viewportH - rect.bottom - 16;
      if (spaceAbove >= 260 || spaceAbove >= spaceBelow) {
        setPositionStyle({
          left,
          bottom: Math.max(12, Math.round(viewportH - rect.top + 10)),
          maxHeight: Math.max(180, Math.min(Math.round(spaceAbove), viewportH - 32)),
        });
      } else {
        setPositionStyle({
          left,
          top: Math.max(12, Math.round(rect.bottom + 10)),
          maxHeight: Math.max(180, Math.min(Math.round(spaceBelow), viewportH - 32)),
        });
      }
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open]);

  const hasLiveCatalog = Boolean(catalog.data?.agents?.length);
  const agents = hasLiveCatalog ? catalog.data!.agents : FALLBACK_AGENTS;

  function toggleAgent(agentId: WorkerAgentId) {
    const exists = selectedAgents.includes(agentId);
    const nextAgents = exists
      ? selectedAgents.filter((id) => id !== agentId)
      : [...selectedAgents, agentId];
    onChange({ agents: nextAgents, permissionMode, autoDispatch });
  }

  const triggerText =
    selectedAgents.length === 0
      ? "执行引擎"
      : selectedAgents.length <= 2
        ? `Supervisor → ${selectedAgents.map((id) => workerAgentDisplayName(id)).join(" + ")}`
        : `Supervisor → ${workerAgentDisplayName(selectedAgents[0])} +${selectedAgents.length - 1}`;

  const popoverNode = open ? (
    <div
      ref={popoverRef}
      className="worker-selector-popover"
      style={
        positionStyle
          ? {
              left: `${positionStyle.left}px`,
              top: positionStyle.top !== undefined ? `${positionStyle.top}px` : undefined,
              bottom: positionStyle.bottom !== undefined ? `${positionStyle.bottom}px` : undefined,
              maxHeight: `${positionStyle.maxHeight}px`,
            }
          : undefined
      }
      role="dialog"
      aria-label="选择 Worker 执行引擎"
    >
      <div className="worker-selector-head">
        <div>
          <strong>Supervisor → Worker 引擎</strong>
          <small>当前会话统筹拆解与验收，选中引擎作为本机 Worker 执行</small>
        </div>
        {selectedAgents.length > 0 ? (
          <button
            type="button"
            className="worker-selector-clear"
            onClick={() => onChange({ agents: [], permissionMode, autoDispatch: false })}
          >
            <X size={11} />
            <span>主控直答</span>
          </button>
        ) : null}
      </div>

      <div className="worker-selector-list" role="group" aria-label="可用 Worker 引擎列表">
        {agents.map((agent) => {
          const checked = selectedAgents.includes(agent.agentId);
          const isUnavailable = hasLiveCatalog && !agent.available;
          const badgeText = hasLiveCatalog ? workerTransportLabel(agent.activeTransport) : "待探测";
          const transportTone = !hasLiveCatalog
            ? "is-muted"
            : agent.activeTransport === "acp"
              ? "is-acp"
              : agent.activeTransport === "stream_json"
                ? "is-stream"
                : agent.activeTransport === "desktop_handoff"
                  ? "is-handoff"
                  : "is-missing";
          return (
            <button
              key={agent.agentId}
              type="button"
              role="checkbox"
              aria-checked={checked}
              disabled={isUnavailable}
              title={isUnavailable ? agent.installHint : agent.displayName}
              className={
                "worker-selector-option" +
                (checked ? " is-selected" : "") +
                (isUnavailable ? " is-disabled" : "")
              }
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => toggleAgent(agent.agentId)}
            >
              <span className={"worker-selector-check" + (checked ? " is-checked" : "")}>
                {checked ? <Check size={11} /> : null}
              </span>
              <span className="worker-selector-name">{agent.shortLabel}</span>
              <span className={"worker-transport-badge " + transportTone}>{badgeText}</span>
            </button>
          );
        })}
      </div>

      {selectedAgents.length > 0 ? (
        <div className="worker-selector-controls">
          <div className="worker-selector-perm-row" role="radiogroup" aria-label="Worker 权限档位">
            {PERM_OPTIONS.map((opt) => {
              const active = permissionMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  title={opt.desc}
                  className={
                    "worker-perm-chip" +
                    (active ? " is-active" : "") +
                    (opt.id === "auto" ? " is-danger" : "")
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    onChange({
                      agents: selectedAgents,
                      permissionMode: opt.id,
                      autoDispatch,
                    })
                  }
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <label className="worker-auto-dispatch-toggle">
            <input
              type="checkbox"
              checked={autoDispatch}
              onChange={(event) =>
                onChange({
                  agents: selectedAgents,
                  permissionMode,
                  autoDispatch: event.target.checked,
                })
              }
            />
            <span>Supervisor 拆解后免确认自动启动</span>
          </label>

          {permissionMode === "auto" ? (
            <p className="worker-selector-guard-hint" role="status">
              <ShieldAlert size={12} />
              <span>全自动权限始终强制保留人工确认卡，不会自动启动。</span>
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="worker-selector-footer">
        <Link
          to="/settings#settings-tools"
          className="worker-selector-settings-link"
          onClick={() => setOpen(false)}
        >
          <Settings2 size={12} />
          <span>配置协议通道与路径</span>
        </Link>
      </div>
    </div>
  ) : null;

  return (
    <div className="worker-selector-anchor" ref={anchorRef}>
      <button
        type="button"
        className={
          (compact ? "glass-quick-chip" : "chat-composer-at") +
          " worker-selector-trigger" +
          (selectedAgents.length > 0 ? " is-active" : "")
        }
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="选择 Worker 执行引擎"
        title="选择由 Claude / Grok / Codex / Antigravity 作为子 Agent 执行，当前对话作为 Supervisor 统筹拆解"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((v) => !v)}
      >
        <Bot size={compact ? 13 : 14} />
        <span className="worker-selector-trigger-label">{triggerText}</span>
        <ChevronDown size={12} />
      </button>

      {popoverNode
        ? typeof document !== "undefined"
          ? createPortal(popoverNode, document.body)
          : popoverNode
        : null}
    </div>
  );
}

export function ActiveWorkerRoutingBadge({
  agents,
  permissionMode = "edit",
  autoDispatch = false,
  onClear,
}: {
  agents: WorkerAgentId[];
  permissionMode?: ManagedCliPermissionMode;
  autoDispatch?: boolean;
  onClear: () => void;
}) {
  if (!agents.length) return null;
  const label = agents.map((id) => workerAgentDisplayName(id)).join(" + ");
  return (
    <span
      className="worker-active-chip"
      role="status"
      aria-label={`当前已选 Worker 引擎：${label}`}
    >
      <Bot size={12} />
      <span>
        Supervisor → <strong>{label}</strong>
      </span>
      <code>{permissionMode}</code>
      {autoDispatch && permissionMode !== "auto" ? (
        <span className="worker-active-chip-auto">自动启动</span>
      ) : null}
      <button
        type="button"
        className="worker-active-chip-remove"
        aria-label="清除所选 Worker 引擎"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClear}
      >
        <X size={11} />
      </button>
    </span>
  );
}
