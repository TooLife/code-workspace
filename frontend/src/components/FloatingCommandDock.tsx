import {
  ArrowUp,
  AtSign,
  CornerDownLeft,
  FileText,
  GitBranch,
  LayoutGrid,
  Sparkles,
  Tag,
  User,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { ChatMention } from "../api/chat.ts";
import { buildChatHandoffState } from "../lib/agent-handoff.ts";
import {
  addQuickDockMention,
  clearLastActiveSession,
  clearQuickDockMentions,
  removeQuickDockMention,
  setQuickDockTarget,
  useChatWorkspaceState,
} from "../lib/chat-draft-store.ts";
import {
  ENTITY_QUICK_ACTIONS,
  ENTITY_TYPE_LABELS,
  extractEntityFromDrop,
  hasEntityDragPayload,
  useActiveDraggedEntity,
  type EntityQuickAction,
} from "../lib/entity-dnd.ts";
import { SessionRunningSpinner, useRunningChatSessions } from "./SessionRunningIndicator.tsx";
import { StageManagerPopover, StageOrbTrigger } from "./StageManagerMenu.tsx";

function DockMentionIcon({ type }: { type: ChatMention["type"] }) {
  if (type === "requirement") return <FileText size={12} />;
  if (type === "repository") return <GitBranch size={12} />;
  if (type === "workspace") return <LayoutGrid size={12} />;
  if (type === "member") return <User size={12} />;
  return <Tag size={12} />;
}

function truncateSessionLabel(title: string, maxChars = 16): string {
  const clean = title.trim() || "对话";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function QuickGlassInput({
  embeddedOrbSlot,
  onFocusComposer,
  onEditingChange,
  onDragOverStateChange,
}: {
  embeddedOrbSlot: ReactNode;
  onFocusComposer: () => void;
  onEditingChange: (editing: boolean) => void;
  onDragOverStateChange: (over: boolean) => void;
}) {
  const navigate = useNavigate();
  const chatWorkspace = useChatWorkspaceState();
  const lastActiveSession = chatWorkspace.lastActiveSession;
  const quickMentions = chatWorkspace.quickDockMentions;
  const quickTarget = chatWorkspace.quickDockTarget;
  const effectiveTarget = lastActiveSession && quickTarget === "active" ? "active" : "new";
  const targetRoute =
    effectiveTarget === "active" && lastActiveSession ? `/chat/${lastActiveSession.id}` : "/chat";

  const [value, setValue] = useState("");
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const editing = focused || value.trim().length > 0 || quickMentions.length > 0;
  const latestMention = quickMentions[quickMentions.length - 1] ?? null;
  const quickSuggestions: EntityQuickAction[] = latestMention
    ? (ENTITY_QUICK_ACTIONS[latestMention.type] ?? []).slice(0, 3)
    : [];

  useEffect(() => {
    onEditingChange(editing);
  }, [editing, onEditingChange]);

  useEffect(() => {
    if (!editing) return;
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapperRef.current?.contains(target)) return;
      if (!value.trim() && quickMentions.length === 0) setFocused(false);
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [editing, value, quickMentions.length]);

  function submitQuick(opts?: {
    text?: string;
    skillId?: string;
    autoSend?: boolean;
    overrideTarget?: string;
  }) {
    const text = (opts?.text ?? value).trim();
    const mentionsToSend = [...quickMentions];
    const hasSkill = Boolean(opts?.skillId);
    if (!text && !hasSkill && mentionsToSend.length === 0) return;
    const shouldAutoSend = opts?.autoSend !== undefined ? opts.autoSend : Boolean(text || hasSkill);
    const dest = opts?.overrideTarget || targetRoute;
    setValue("");
    setFocused(false);
    if (mentionsToSend.length > 0) clearQuickDockMentions();
    navigate(dest, {
      state: buildChatHandoffState({
        ...(text ? { prefillInput: text } : {}),
        ...(mentionsToSend.length > 0 ? { prefillMentions: mentionsToSend } : {}),
        ...(opts?.skillId ? { prefillSkillId: opts.skillId } : {}),
        ...(shouldAutoSend ? { autoSend: true } : {}),
      }),
    });
  }

  function handleEntityDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!hasEntityDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    onDragOverStateChange(true);
  }

  function handleEntityDragOver(event: DragEvent<HTMLDivElement>) {
    if (!hasEntityDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    onDragOverStateChange(true);
  }

  function handleEntityDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!hasEntityDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) onDragOverStateChange(false);
  }

  function handleEntityDrop(event: DragEvent<HTMLDivElement>) {
    if (!hasEntityDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    onDragOverStateChange(false);
    const entity = extractEntityFromDrop(event);
    if (!entity) return;
    addQuickDockMention(entity);
    setFocused(true);
    onFocusComposer();
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }

  const canSubmit = Boolean(value.trim() || quickMentions.length > 0);

  return (
    <div
      ref={wrapperRef}
      className={"glass-quick-composer" + (editing ? " is-editing" : "")}
      onDragEnter={handleEntityDragEnter}
      onDragOver={handleEntityDragOver}
      onDragLeave={handleEntityDragLeave}
      onDrop={handleEntityDrop}
    >
      {quickMentions.length > 0 ? (
        <div className="glass-dock-mentions" role="list" aria-label="已拖入引用的实体">
          {quickMentions.map((item) => (
            <span
              key={`${item.type}:${item.id}`}
              className="glass-dock-mention-chip"
              role="listitem"
              title={`${ENTITY_TYPE_LABELS[item.type]} · ${item.label}`}
            >
              <DockMentionIcon type={item.type} />
              <span className="glass-dock-mention-label">{item.label}</span>
              <button
                type="button"
                className="glass-dock-mention-remove"
                aria-label={`移除引用 ${item.label}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => removeQuickDockMention(item.type, item.id)}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {quickMentions.length > 0 && !value.trim() && quickSuggestions.length > 0 ? (
        <div className="glass-dock-suggestions" role="region" aria-label="拖拽实体快捷指令">
          {quickSuggestions.map((action) => (
            <button
              key={action.id}
              type="button"
              className="glass-dock-suggestion-chip"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() =>
                submitQuick({
                  text: action.prompt,
                  skillId: action.skillId,
                  autoSend: action.mode === "send",
                })
              }
            >
              <Sparkles size={11} />
              <span>{action.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="glass-quick-row">
        <textarea
          ref={inputRef}
          rows={1}
          aria-label="快捷对话输入框"
          placeholder={
            quickMentions.length > 0
              ? `针对已引用实体输入指令，回车发往${effectiveTarget === "active" && lastActiveSession ? `「${truncateSessionLabel(lastActiveSession.title, 12)}」` : "新对话"}…`
              : editing
                ? "输入你的想法，按 Enter 发送到 Agent 对话…"
                : "输入你的想法，或拖动卡片到此处引用…"
          }
          value={value}
          onFocus={() => {
            setFocused(true);
            onFocusComposer();
          }}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submitQuick();
            } else if (event.key === "Escape") {
              setFocused(false);
              inputRef.current?.blur();
            }
          }}
        />
        {!editing ? (
          <button
            type="button"
            className="glass-inline-send"
            aria-label="发送快捷消息"
            disabled={!canSubmit}
            onClick={() => submitQuick()}
          >
            <ArrowUp size={15} />
          </button>
        ) : null}
      </div>

      <div className="glass-quick-tools-wrap">
        <div className="glass-quick-tools-inner">
          <div className="glass-quick-tools">
            <div className="glass-quick-tools-left">
              {embeddedOrbSlot}
              <button
                type="button"
                className="glass-quick-chip"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const mentionsToCarry = [...quickMentions];
                  if (mentionsToCarry.length > 0) clearQuickDockMentions();
                  setFocused(false);
                  navigate(targetRoute, {
                    state: buildChatHandoffState({
                      prefillInput: "/",
                      ...(mentionsToCarry.length > 0 ? { prefillMentions: mentionsToCarry } : {}),
                    }),
                  });
                }}
              >
                <Sparkles size={13} />
                <span>Skills</span>
              </button>
              <button
                type="button"
                className="glass-quick-chip"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const mentionsToCarry = [...quickMentions];
                  if (mentionsToCarry.length > 0) clearQuickDockMentions();
                  setFocused(false);
                  navigate(targetRoute, {
                    state: buildChatHandoffState({
                      prefillInput: "@",
                      ...(mentionsToCarry.length > 0 ? { prefillMentions: mentionsToCarry } : {}),
                    }),
                  });
                }}
              >
                <AtSign size={13} />
                <span>引用</span>
              </button>
            </div>
            <div className="glass-quick-tools-right">
              {lastActiveSession ? (
                <button
                  type="button"
                  className={
                    "glass-target-toggle" +
                    (effectiveTarget === "active" ? " is-active-session" : "")
                  }
                  aria-label={
                    effectiveTarget === "active"
                      ? `当前发往 ${lastActiveSession.title}，点击切换为新对话`
                      : `当前发往新对话，点击切换为 ${lastActiveSession.title}`
                  }
                  title={
                    effectiveTarget === "active"
                      ? `发往当前对话：${lastActiveSession.title}（点击切换为新对话）`
                      : `发往新对话（点击切换为发往：${lastActiveSession.title}）`
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    setQuickDockTarget(effectiveTarget === "active" ? "new" : "active")
                  }
                >
                  {effectiveTarget === "active"
                    ? `发往：${truncateSessionLabel(lastActiveSession.title, 12)}`
                    : "发往：新对话"}
                </button>
              ) : (
                <small className="glass-quick-hint">Enter 发送到对话 · Esc 收起</small>
              )}
              <button
                type="button"
                className="glass-inline-send"
                aria-label="发送快捷消息"
                disabled={!canSubmit}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => submitQuick()}
              >
                <ArrowUp size={15} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function FloatingCommandDock({
  placement = "floating",
  editing: controlledEditing,
  renderComposer,
  belowSlot,
}: {
  placement?: "centered" | "floating";
  editing?: boolean;
  renderComposer?: (opts: { embeddedOrbSlot: ReactNode; onComposerFocus: () => void }) => ReactNode;
  belowSlot?: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const chatWorkspace = useChatWorkspaceState();
  const { runningIds } = useRunningChatSessions();
  const activeDraggedEntity = useActiveDraggedEntity();
  const dockRef = useRef<HTMLDivElement | null>(null);
  const dockRowRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [quickEditing, setQuickEditing] = useState(false);
  const [entityDragOver, setEntityDragOver] = useState(false);

  const isEditing = renderComposer ? Boolean(controlledEditing) : quickEditing;
  const onChat = location.pathname === "/" || location.pathname.startsWith("/chat");
  const lastActiveSession = chatWorkspace.lastActiveSession;
  const showReturnPill = Boolean(
    !renderComposer && !onChat && lastActiveSession && !activeDraggedEntity,
  );
  const showDragBanner = Boolean(!renderComposer && activeDraggedEntity);
  const lastActiveRunning = Boolean(lastActiveSession && runningIds.has(lastActiveSession.id));

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!activeDraggedEntity) {
      setEntityDragOver(false);
    }
  }, [activeDraggedEntity]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setMenuOpen((value) => !value);
      } else if (event.key === "Escape" && menuOpen) {
        setMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (dockRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [menuOpen]);

  const handleToggleMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setMenuOpen((value) => !value);
  };

  const embeddedOrbSlot = isEditing ? (
    <span className="glass-embedded-orb-wrap">
      <StageOrbTrigger open={menuOpen} variant="embedded" onToggle={handleToggleMenu} />
      <span className="glass-embedded-orb-divider" aria-hidden="true" />
    </span>
  ) : null;

  const content = (
    <div
      ref={dockRef}
      className={
        "glass-command-dock" +
        (placement === "centered" ? " is-centered" : " is-floating") +
        (isEditing ? " is-editing" : "") +
        (showDragBanner ? " is-entity-drag-active" : "") +
        (entityDragOver ? " is-entity-drag-over" : "")
      }
    >
      <StageManagerPopover
        open={menuOpen}
        placement={placement}
        anchorRef={dockRowRef}
        popoverRef={popoverRef}
        onClose={() => setMenuOpen(false)}
      />

      {showDragBanner && activeDraggedEntity ? (
        <div className="glass-drag-hint-pill" role="status" aria-live="polite">
          <AtSign size={12} />
          <span>
            松开即可引用到对话框 · {ENTITY_TYPE_LABELS[activeDraggedEntity.type]}{" "}
            <strong>{activeDraggedEntity.label}</strong>
          </span>
        </div>
      ) : null}

      {showReturnPill && lastActiveSession ? (
        <div className="glass-return-session-bar">
          <div className="glass-return-session-pill">
            <button
              type="button"
              className="glass-return-session-btn"
              title={`一键返回对话：${lastActiveSession.title}`}
              onClick={() => {
                const pendingMentions = chatWorkspace.quickDockMentions;
                if (pendingMentions.length > 0) clearQuickDockMentions();
                navigate(
                  `/chat/${lastActiveSession.id}`,
                  pendingMentions.length > 0
                    ? { state: buildChatHandoffState({ prefillMentions: pendingMentions }) }
                    : undefined,
                );
              }}
            >
              {lastActiveRunning ? (
                <SessionRunningSpinner size={12} />
              ) : (
                <CornerDownLeft size={12} />
              )}
              <span className="glass-return-session-prefix">返回对话</span>
              <span className="glass-return-session-dot" aria-hidden="true">
                ·
              </span>
              <strong className="glass-return-session-title">
                {truncateSessionLabel(lastActiveSession.title, 20)}
              </strong>
              {lastActiveRunning ? (
                <span className="glass-return-session-running">进行中</span>
              ) : null}
            </button>
            <button
              type="button"
              className="glass-return-session-dismiss"
              aria-label="隐藏返回对话提示"
              title="隐藏快捷返回提示"
              onClick={() => clearLastActiveSession()}
            >
              <X size={11} />
            </button>
          </div>
        </div>
      ) : null}

      <div ref={dockRowRef} className={"glass-dock-row" + (isEditing ? " is-editing" : "")}>
        <div className="glass-orb-slot" aria-hidden={isEditing || undefined}>
          <StageOrbTrigger
            open={menuOpen}
            variant="external"
            hiddenFromA11y={isEditing}
            onToggle={handleToggleMenu}
          />
        </div>
        <div className="glass-composer-slot">
          {renderComposer ? (
            renderComposer({
              embeddedOrbSlot,
              onComposerFocus: () => setMenuOpen(false),
            })
          ) : (
            <QuickGlassInput
              embeddedOrbSlot={embeddedOrbSlot}
              onFocusComposer={() => setMenuOpen(false)}
              onEditingChange={setQuickEditing}
              onDragOverStateChange={setEntityDragOver}
            />
          )}
        </div>
      </div>

      {belowSlot ? <div className="glass-dock-below">{belowSlot}</div> : null}
    </div>
  );

  if (placement === "floating") {
    return <div className="glass-floating-anchor">{content}</div>;
  }
  return content;
}
