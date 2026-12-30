import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, AtSign, Sparkles, X } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  startAgentTurnDetached,
  useAgentSkills,
  useCreateChatSession,
  type AgentSkillSummary,
  type ChatMention,
} from "../api/chat.ts";
import {
  addQuickDockMention,
  clearQuickDockDraft,
  clearSessionRunning,
  ensureChatTab,
  markSessionRunning,
  markSessionUnreadCompleted,
  recordDockSession,
  setLastActiveSession,
  setQuickDockInput,
  setQuickDockInputAndMentions,
  setQuickDockSkillId,
  setQuickDockTarget,
  setQuickDockWorkerRouting,
  updateLastActiveSessionTitle,
  useChatWorkspaceState,
} from "../lib/chat-draft-store.ts";
import { dispatchClientUiEffects } from "../lib/client-effects.ts";
import { derivePageContext } from "../lib/dock-scene.ts";
import {
  ENTITY_QUICK_ACTIONS,
  ENTITY_TYPE_LABELS,
  extractEntityFromDrop,
  hasEntityDragPayload,
  useActiveDraggedEntity,
  type EntityQuickAction,
} from "../lib/entity-dnd.ts";
import {
  findAtomicBackspaceMention,
  hasPromptTextBeyondMentions,
  insertMentionAtCursor,
  reconcileMentionsWithText,
} from "../lib/inline-mentions.ts";
import { summarizeSessionTitle } from "../lib/session-title.ts";
import {
  ComposerMentionPopover,
  ComposerSkillPopover,
  detectComposerTrigger,
  filterMentionCandidates,
  filterSkillCandidates,
  useComposerMentionCandidates,
  type MentionCandidate,
} from "./ComposerTriggerMenus.tsx";
import { ActiveWorkerRoutingBadge, ComposerWorkerSelector } from "./ComposerWorkerSelector.tsx";
import { DockSessionPillsBar } from "./DockSessionPillsBar.tsx";
import { InlineMentionTextarea } from "./InlineMentionTextarea.tsx";
import { StageManagerPopover, StageOrbTrigger } from "./StageManagerMenu.tsx";
import { notify } from "./Ui.tsx";

function truncateSessionLabel(title: string, maxChars = 14): string {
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
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const createSession = useCreateChatSession();
  const chatWorkspace = useChatWorkspaceState();

  const lastActiveSession = chatWorkspace.lastActiveSession;
  const value = chatWorkspace.quickDockInput;
  const skillId = chatWorkspace.quickDockSkillId;
  const quickMentions = useMemo(
    () => reconcileMentionsWithText(value, chatWorkspace.quickDockMentions),
    [value, chatWorkspace.quickDockMentions],
  );
  const workerAgents = chatWorkspace.quickDockWorkerAgents;
  const permissionMode = chatWorkspace.quickDockPermissionMode;
  const autoDispatch = chatWorkspace.quickDockAutoDispatch;
  const quickTarget = chatWorkspace.quickDockTarget;
  const focusNonce = chatWorkspace.quickDockFocusNonce;

  const effectiveTarget = lastActiveSession && quickTarget === "active" ? "active" : "new";

  const [focused, setFocused] = useState(false);
  const [pulseHighlight, setPulseHighlight] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionStart, setMentionStart] = useState(-1);
  const [skillQuery, setSkillQuery] = useState<string | null>(null);
  const [skillStart, setSkillStart] = useState(-1);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const menuPopoverRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const lastSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const lastFocusNonceRef = useRef(focusNonce);

  const mentionCandidates = useComposerMentionCandidates(mentionQuery !== null);
  const skillsQuery = useAgentSkills(focused || skillQuery !== null);
  const skills = skillsQuery.data?.items ?? [];
  const activeSkillSummary = useMemo(
    () => (skillId ? (skills.find((item) => item.id === skillId) ?? null) : null),
    [skillId, skills],
  );
  const filteredMentions = useMemo(() => {
    const preferredType =
      activeSkillSummary && activeSkillSummary.targetEntity !== "none"
        ? activeSkillSummary.targetEntity
        : null;
    return filterMentionCandidates(mentionCandidates, mentionQuery, preferredType);
  }, [mentionCandidates, mentionQuery, activeSkillSummary]);
  const filteredSkills = useMemo(
    () => filterSkillCandidates(skills, skillQuery),
    [skills, skillQuery],
  );

  const editing =
    focused ||
    value.trim().length > 0 ||
    quickMentions.length > 0 ||
    Boolean(skillId) ||
    workerAgents.length > 0 ||
    mentionQuery !== null ||
    skillQuery !== null;
  const latestMention = quickMentions[quickMentions.length - 1] ?? null;
  const quickSuggestions: EntityQuickAction[] = latestMention
    ? (ENTITY_QUICK_ACTIONS[latestMention.type] ?? []).slice(0, 3)
    : [];
  const hasExtraPromptText = useMemo(
    () => hasPromptTextBeyondMentions(value, quickMentions),
    [value, quickMentions],
  );

  useEffect(() => {
    onEditingChange(editing);
  }, [editing, onEditingChange]);

  useEffect(() => {
    if (mentionQuery === null && skillQuery === null) return;
    const closeMenus = () => {
      setMentionQuery(null);
      setMentionStart(-1);
      setSkillQuery(null);
      setSkillStart(-1);
    };
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (menuPopoverRef.current?.contains(target)) return;
      if (inputRef.current?.contains(target)) return;
      if (target.closest(".glass-quick-chip")) return;
      closeMenus();
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [mentionQuery, skillQuery]);

  // 原地「带入对话」时聚焦展开底部浮窗，并给出柔和脉动提示
  useEffect(() => {
    if (focusNonce === lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = focusNonce;
    setFocused(true);
    setPulseHighlight(true);
    onFocusComposer();
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });
    const timer = window.setTimeout(() => setPulseHighlight(false), 950);
    return () => window.clearTimeout(timer);
  }, [focusNonce, onFocusComposer]);

  useEffect(() => {
    if (!editing) return;
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (wrapperRef.current?.contains(target)) return;
      if (target.closest(".worker-selector-popover, .stage-stack-popover, .chat-mention-popover")) {
        return;
      }
      if (
        !value.trim() &&
        quickMentions.length === 0 &&
        !skillId &&
        workerAgents.length === 0 &&
        mentionQuery === null &&
        skillQuery === null
      ) {
        setFocused(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [
    editing,
    value,
    quickMentions.length,
    skillId,
    workerAgents.length,
    mentionQuery,
    skillQuery,
  ]);

  function detectTriggers(text: string, cursor: number) {
    const match = detectComposerTrigger(text, cursor, skills.length > 0 || skillQuery !== null);
    if (match?.kind === "mention") {
      setSkillQuery(null);
      setSkillStart(-1);
      setMentionStart(match.start);
      setMentionQuery(match.query);
      setActiveIndex(0);
      return;
    }
    if (match?.kind === "skill") {
      setMentionQuery(null);
      setMentionStart(-1);
      setSkillStart(match.start);
      setSkillQuery(match.query);
      setActiveIndex(0);
      return;
    }
    setMentionQuery(null);
    setMentionStart(-1);
    setSkillQuery(null);
    setSkillStart(-1);
  }

  function pickMention(candidate: MentionCandidate) {
    const cursor =
      inputRef.current?.selectionStart ?? lastSelectionRef.current?.start ?? value.length;
    const rangeStart = mentionStart >= 0 ? mentionStart : cursor;
    const nextMention: ChatMention = {
      type: candidate.type,
      id: candidate.id,
      label: candidate.label,
    };
    const { nextText, nextCursor } = insertMentionAtCursor(value, nextMention, {
      cursorStart: rangeStart,
      cursorEnd: cursor,
      existingMentions: quickMentions,
    });
    setQuickDockInputAndMentions(nextText, [...quickMentions, nextMention]);
    setMentionQuery(null);
    setMentionStart(-1);
    setFocused(true);
    lastSelectionRef.current = { start: nextCursor, end: nextCursor };
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  }

  function pickSkill(skill: AgentSkillSummary) {
    const cursor = inputRef.current?.selectionStart ?? value.length;
    const prefix = skillStart >= 0 ? value.slice(0, skillStart) : value;
    const suffix = skillStart >= 0 ? value.slice(cursor) : "";
    const nextText = (prefix + suffix).replace(/^\s+/, "");
    setQuickDockInput(nextText);
    setQuickDockSkillId(skill.id);
    setSkillQuery(null);
    setSkillStart(-1);
    setFocused(true);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const pos = nextText.length;
      el.setSelectionRange(pos, pos);
    });
  }

  function triggerQuickMenu(char: "@" | "/") {
    const el = inputRef.current;
    const cursor = el?.selectionStart ?? value.length;
    const spacer = cursor > 0 && !/\s/.test(value[cursor - 1] || "") ? " " : "";
    const next = value.slice(0, cursor) + spacer + char + value.slice(cursor);
    const nextPos = cursor + spacer.length + 1;
    setQuickDockInput(next);
    setFocused(true);
    onFocusComposer();
    if (char === "@") {
      setSkillQuery(null);
      setSkillStart(-1);
      setMentionStart(nextPos - 1);
      setMentionQuery("");
    } else {
      setMentionQuery(null);
      setMentionStart(-1);
      setSkillStart(nextPos - 1);
      setSkillQuery("");
    }
    setActiveIndex(0);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextPos, nextPos);
    });
  }

  function handleQuickKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    const activeMenu =
      skillQuery !== null && filteredSkills.length > 0
        ? {
            count: filteredSkills.length,
            pick: (idx: number) => pickSkill(filteredSkills[idx] || filteredSkills[0]),
            close: () => {
              setSkillQuery(null);
              setSkillStart(-1);
            },
          }
        : mentionQuery !== null && filteredMentions.length > 0
          ? {
              count: filteredMentions.length,
              pick: (idx: number) => pickMention(filteredMentions[idx] || filteredMentions[0]),
              close: () => {
                setMentionQuery(null);
                setMentionStart(-1);
              },
            }
          : null;

    if (activeMenu) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((idx) => (idx + 1) % activeMenu.count);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((idx) => (idx - 1 + activeMenu.count) % activeMenu.count);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        activeMenu.pick(activeIndex);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        activeMenu.close();
        return;
      }
    }
    if (event.key === "Escape" && (mentionQuery !== null || skillQuery !== null)) {
      event.preventDefault();
      setMentionQuery(null);
      setMentionStart(-1);
      setSkillQuery(null);
      setSkillStart(-1);
      return;
    }
    if (event.key === "Backspace") {
      const el = event.currentTarget;
      const atomic = findAtomicBackspaceMention(
        value,
        el.selectionStart ?? value.length,
        el.selectionEnd ?? value.length,
        quickMentions,
      );
      if (atomic) {
        event.preventDefault();
        setQuickDockInputAndMentions(atomic.nextText, atomic.nextMentions);
        detectTriggers(atomic.nextText, atomic.nextCursor);
        requestAnimationFrame(() => {
          el.setSelectionRange(atomic.nextCursor, atomic.nextCursor);
        });
        return;
      }
      if (!value && skillId) {
        event.preventDefault();
        setQuickDockSkillId("");
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submitQuick();
    } else if (event.key === "Escape") {
      setFocused(false);
      inputRef.current?.blur();
    }
  }

  async function submitQuick(opts?: { text?: string; skillId?: string; autoSend?: boolean }) {
    if (submitting) return;
    const rawText = (opts?.text ?? value).trim();
    const activeSkillId = (opts?.skillId ?? skillId).trim();
    const mentionsToSend = [...quickMentions];
    if (!rawText && !activeSkillId && mentionsToSend.length === 0) return;

    if (opts?.autoSend === false) {
      if (rawText) {
        const merged = value.trim() ? `${value.trim()} ${rawText}` : rawText;
        setQuickDockInput(merged);
      }
      if (activeSkillId) setQuickDockSkillId(activeSkillId);
      setFocused(true);
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }

    const content = activeSkillId
      ? rawText.startsWith(`/${activeSkillId}`)
        ? rawText
        : rawText
          ? `/${activeSkillId} ${rawText}`
          : `/${activeSkillId}`
      : rawText || "请结合已引用的上下文协助分析处理";

    const routingPayload =
      workerAgents.length > 0
        ? {
            agents: [...workerAgents],
            permission_mode: permissionMode,
            auto_dispatch: autoDispatch,
          }
        : undefined;
    const pageContext = derivePageContext(location.pathname);

    setSubmitting(true);
    try {
      let targetSessionId =
        effectiveTarget === "active" && lastActiveSession ? lastActiveSession.id : "";
      let targetTitle =
        effectiveTarget === "active" && lastActiveSession ? lastActiveSession.title : "";
      let isNewlyCreated = false;

      if (!targetSessionId) {
        isNewlyCreated = true;
        const candidateTitle = summarizeSessionTitle({
          content: rawText,
          mentions: mentionsToSend,
          skillId: activeSkillId,
        });
        const created = await createSession.mutateAsync(candidateTitle);
        targetSessionId = created.id;
        targetTitle = created.title || candidateTitle;
        ensureChatTab(targetSessionId);
        setLastActiveSession({ id: targetSessionId, title: targetTitle });
      } else {
        ensureChatTab(targetSessionId);
      }

      recordDockSession({ id: targetSessionId, title: targetTitle || "对话" });
      markSessionRunning(targetSessionId);
      clearQuickDockDraft();
      setMentionQuery(null);
      setMentionStart(-1);
      setSkillQuery(null);
      setSkillStart(-1);
      setFocused(false);
      inputRef.current?.blur();
      void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
      void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });

      void startAgentTurnDetached(
        targetSessionId,
        {
          content,
          mentions: mentionsToSend,
          ...(activeSkillId ? { skill: { id: activeSkillId } } : {}),
          ...(isNewlyCreated ? { auto_title: true } : {}),
          ...(routingPayload ? { worker_routing: routingPayload } : {}),
          ...(pageContext ? { page_context: pageContext } : {}),
        },
        {
          onTitleUpdated: (title) => {
            updateLastActiveSessionTitle(targetSessionId, title);
            recordDockSession({ id: targetSessionId, title });
            void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
          },
          onUiEffect: (effect) => {
            dispatchClientUiEffects([effect], {
              queryClient,
              navigate,
              currentPathname: location.pathname,
            });
          },
          onPersisted: (_msg, title) => {
            if (title) {
              updateLastActiveSessionTitle(targetSessionId, title);
              recordDockSession({ id: targetSessionId, title });
            }
          },
          onDone: () => {
            clearSessionRunning(targetSessionId);
            markSessionUnreadCompleted(targetSessionId);
            void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
            void queryClient.invalidateQueries({ queryKey: ["chat-session", targetSessionId] });
            void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
          },
          onError: (errMsg) => {
            clearSessionRunning(targetSessionId);
            void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
            notify(errMsg || "后台对话执行失败", "error", `dock-turn-err-${targetSessionId}`);
          },
        },
      ).catch((err) => {
        clearSessionRunning(targetSessionId);
        void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
        notify(
          err instanceof Error ? err.message : "发送后台对话失败",
          "error",
          `dock-turn-err-${targetSessionId}`,
        );
      });
    } catch (failure) {
      notify(
        failure instanceof Error ? failure.message : "创建对话会话失败",
        "error",
        "dock-create-session-err",
      );
    } finally {
      setSubmitting(false);
    }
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
    const el = inputRef.current;
    const isActive = Boolean(el && document.activeElement === el);
    const cursorStart = isActive
      ? el?.selectionStart
      : (lastSelectionRef.current?.start ?? value.length);
    const cursorEnd = isActive ? el?.selectionEnd : (lastSelectionRef.current?.end ?? cursorStart);
    const nextCursor = addQuickDockMention(entity, { cursorStart, cursorEnd });
    setFocused(true);
    onFocusComposer();
    if (nextCursor !== null) {
      lastSelectionRef.current = { start: nextCursor, end: nextCursor };
    }
    requestAnimationFrame(() => {
      const target = inputRef.current;
      if (!target) return;
      target.focus();
      const pos = nextCursor ?? target.value.length;
      target.setSelectionRange(pos, pos);
    });
  }

  const canSubmit = Boolean(!submitting && (value.trim() || Boolean(skillId)));
  const hasModeChips = Boolean(skillId || workerAgents.length > 0);

  return (
    <div
      ref={wrapperRef}
      className={
        "glass-quick-composer" +
        (editing ? " is-editing" : "") +
        (pulseHighlight ? " is-dock-staged" : "")
      }
      onDragEnter={handleEntityDragEnter}
      onDragOver={handleEntityDragOver}
      onDragLeave={handleEntityDragLeave}
      onDrop={handleEntityDrop}
    >
      {skillQuery !== null ? (
        <ComposerSkillPopover
          popoverRef={menuPopoverRef}
          items={filteredSkills}
          activeIndex={activeIndex}
          onPick={pickSkill}
        />
      ) : null}

      {mentionQuery !== null ? (
        <ComposerMentionPopover
          popoverRef={menuPopoverRef}
          items={filteredMentions}
          activeIndex={activeIndex}
          onPick={pickMention}
        />
      ) : null}

      {hasModeChips ? (
        <div className="glass-dock-mentions" role="list" aria-label="已选对话模式">
          {skillId ? (
            <span className="glass-dock-skill-chip" role="listitem">
              <Sparkles size={11} />
              <code>/{skillId}</code>
              <button
                type="button"
                className="glass-dock-mention-remove"
                aria-label={`移除 Skill /${skillId}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setQuickDockSkillId("")}
              >
                <X size={11} />
              </button>
            </span>
          ) : null}
          {workerAgents.length > 0 ? (
            <ActiveWorkerRoutingBadge
              agents={workerAgents}
              permissionMode={permissionMode}
              autoDispatch={autoDispatch}
              onClear={() => setQuickDockWorkerRouting({ agents: [], autoDispatch: false })}
            />
          ) : null}
        </div>
      ) : null}

      {quickMentions.length > 0 &&
      !hasExtraPromptText &&
      !skillId &&
      quickSuggestions.length > 0 ? (
        <div className="glass-dock-suggestions" role="region" aria-label="实体快捷指令">
          {quickSuggestions.map((action) => (
            <button
              key={action.id}
              type="button"
              className="glass-dock-suggestion-chip"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() =>
                void submitQuick({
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
        <InlineMentionTextarea
          textareaRef={inputRef}
          rows={1}
          ariaLabel="快捷对话输入框"
          autoResize={{
            minHeight: editing ? 36 : 29,
            maxHeight: 180,
          }}
          placeholder={
            skillId
              ? `已选 /${skillId}，补充要求后回车原地后台发送…`
              : editing
                ? "输入你的想法，支持 @ 引用与 / Skills，Enter 后台发送…"
                : "输入你的想法，或点击「带入对话」/ 拖动卡片到此处…"
          }
          value={value}
          mentions={quickMentions}
          onFocus={(event) => {
            setFocused(true);
            onFocusComposer();
            lastSelectionRef.current = {
              start: event.currentTarget.selectionStart ?? event.currentTarget.value.length,
              end: event.currentTarget.selectionEnd ?? event.currentTarget.value.length,
            };
          }}
          onChange={(next, cursor) => {
            lastSelectionRef.current = { start: cursor, end: cursor };
            setQuickDockInput(next);
            detectTriggers(next, cursor);
          }}
          onSelect={(event) => {
            const target = event.currentTarget;
            lastSelectionRef.current = {
              start: target.selectionStart ?? target.value.length,
              end: target.selectionEnd ?? target.value.length,
            };
            if (mentionQuery !== null || skillQuery !== null) {
              detectTriggers(target.value, target.selectionStart ?? target.value.length);
            }
          }}
          onKeyDown={handleQuickKeyDown}
        />
        {!editing ? (
          <button
            type="button"
            className="glass-inline-send"
            aria-label="发送快捷消息"
            disabled={!canSubmit}
            onClick={() => void submitQuick()}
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
              <ComposerWorkerSelector
                compact
                selectedAgents={workerAgents}
                permissionMode={permissionMode}
                autoDispatch={autoDispatch}
                disabled={submitting}
                onChange={(next) => setQuickDockWorkerRouting(next)}
              />
              <button
                type="button"
                className="glass-quick-chip"
                title="就地选择应用内 Skills（输入 / 同样触发）"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => triggerQuickMenu("/")}
              >
                <Sparkles size={13} />
                <span>Skills</span>
              </button>
              <button
                type="button"
                className="glass-quick-chip"
                title="就地 @ 引用需求、仓库、Workspace、版本或成员"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => triggerQuickMenu("@")}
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
                <small className="glass-quick-hint">Enter 原地后台发送 · Esc 收起</small>
              )}
              <button
                type="button"
                className="glass-inline-send"
                aria-label="发送快捷消息"
                disabled={!canSubmit}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void submitQuick()}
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
  aboveSlot,
  belowSlot,
}: {
  placement?: "centered" | "floating";
  editing?: boolean;
  renderComposer?: (opts: { embeddedOrbSlot: ReactNode; onComposerFocus: () => void }) => ReactNode;
  aboveSlot?: ReactNode;
  belowSlot?: ReactNode;
}) {
  const location = useLocation();
  const activeDraggedEntity = useActiveDraggedEntity();
  const dockRef = useRef<HTMLDivElement | null>(null);
  const dockRowRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [quickEditing, setQuickEditing] = useState(false);
  const [entityDragOver, setEntityDragOver] = useState(false);

  const isEditing = renderComposer ? Boolean(controlledEditing) : quickEditing;
  const onChat = location.pathname === "/" || location.pathname.startsWith("/chat");
  const showDragBanner = Boolean(!renderComposer && activeDraggedEntity);
  const showSessionPills = Boolean(!renderComposer && !onChat && !activeDraggedEntity);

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

      {aboveSlot ? aboveSlot : showSessionPills ? <DockSessionPillsBar /> : null}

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
