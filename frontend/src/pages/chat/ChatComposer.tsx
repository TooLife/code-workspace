import { ArrowUp, AtSign, ImagePlus, Sparkles, Square, X } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  useAgentSkills,
  type AgentSkillSummary,
  type ChatAttachment,
  type ChatMention,
} from "../../api/chat.ts";
import type { ManagedCliPermissionMode } from "../../api/local.ts";
import type { WorkerAgentId } from "../../api/workspace-artifacts.ts";
import {
  ComposerMentionPopover,
  ComposerSkillPopover,
  detectComposerTrigger,
  filterMentionCandidates,
  filterSkillCandidates,
  useComposerMentionCandidates,
  type MentionCandidate,
} from "../../components/ComposerTriggerMenus.tsx";
import {
  ActiveWorkerRoutingBadge,
  ComposerWorkerSelector,
} from "../../components/ComposerWorkerSelector.tsx";
import { InlineMentionTextarea } from "../../components/InlineMentionTextarea.tsx";
import { notify } from "../../components/Ui.tsx";
import {
  ensureMentionsInText,
  findAtomicBackspaceMention,
  hasPromptTextBeyondMentions as hasTextBeyondInlineMentions,
  insertMentionAtCursor,
  reconcileMentionsWithText,
} from "../../lib/inline-mentions.ts";
import {
  ACCEPTED_IMAGE_INPUT,
  claimPasteEvent,
  extractImagesFromClipboard,
  isAcceptedImageFile,
  MAX_CHAT_IMAGES,
} from "../../lib/chat-image-upload.ts";
import {
  ENTITY_QUICK_ACTIONS,
  ENTITY_TYPE_LABELS,
  extractEntityFromDrop,
  hasEntityDragPayload,
} from "../../lib/entity-dnd.ts";
import { ComposerAttachmentStrip, type ComposerAttachmentItem } from "./ChatAttachmentStrip.tsx";

export const COMPOSER_IDLE_HEIGHT = 24;
export const COMPOSER_MIN_HEIGHT = 36;
export const COMPOSER_MAX_HEIGHT = 240;

const TYPE_LABEL = ENTITY_TYPE_LABELS;

const TARGET_HINT: Record<AgentSkillSummary["targetEntity"], string> = {
  release: "选择 @版本",
  repository: "选择 @仓库",
  workspace: "选择 @工作台",
  requirement: "选择 @需求",
  none: "",
};

export function ChatComposer({
  value,
  mentions,
  attachments = [],
  visionWarningModel = "",
  selectedSkill,
  workerAgents = [],
  workerPermissionMode = "edit",
  workerAutoDispatch = false,
  streaming,
  disabled,
  contextTrigger,
  contextPopover,
  leadingToolSlot,
  onDismissContext,
  onFocusComposer,
  onEditingChange,
  onChange,
  onMentionsChange,
  onAddFiles,
  onRemoveAttachment,
  onRetryAttachment,
  onPreviewAttachment,
  onSkillChange,
  onWorkerRoutingChange,
  onQuickAction,
  onSend,
  onStop,
}: {
  value: string;
  mentions: ChatMention[];
  attachments?: ComposerAttachmentItem[];
  visionWarningModel?: string;
  selectedSkill?: AgentSkillSummary | null;
  workerAgents?: WorkerAgentId[];
  workerPermissionMode?: ManagedCliPermissionMode;
  workerAutoDispatch?: boolean;
  streaming: boolean;
  disabled: boolean;
  contextTrigger?: ReactNode;
  contextPopover?: ReactNode;
  leadingToolSlot?: ReactNode;
  onDismissContext?: () => void;
  onFocusComposer?: () => void;
  onEditingChange?: (editing: boolean) => void;
  onChange: (next: string) => void;
  onMentionsChange: (next: ChatMention[]) => void;
  onAddFiles?: (files: File[], rejectedCount?: number) => void;
  onRemoveAttachment?: (key: string) => void;
  onRetryAttachment?: (key: string) => void;
  onPreviewAttachment?: (attachments: ChatAttachment[], index: number) => void;
  onSkillChange?: (next: AgentSkillSummary | null) => void;
  onWorkerRoutingChange?: (next: {
    agents: WorkerAgentId[];
    permissionMode: ManagedCliPermissionMode;
    autoDispatch: boolean;
  }) => void;
  onQuickAction?: (action: {
    text: string;
    skillId?: string;
    skill: AgentSkillSummary | null;
  }) => void;
  onSend: () => void;
  onStop: () => void;
}) {
  const candidates = useComposerMentionCandidates(true);
  const skillsQuery = useAgentSkills();

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const lastSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const menuPopoverRef = useRef<HTMLDivElement | null>(null);
  const contextPopoverRef = useRef<HTMLDivElement | null>(null);
  const contextTriggerRef = useRef<HTMLDivElement | null>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionStart, setMentionStart] = useState(-1);
  const [skillQuery, setSkillQuery] = useState<string | null>(null);
  const [skillStart, setSkillStart] = useState(-1);
  const [activeIndex, setActiveIndex] = useState(0);
  const [scrollable, setScrollable] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [focused, setFocused] = useState(false);

  const isEditing = Boolean(
    focused ||
    value.trim().length > 0 ||
    mentions.length > 0 ||
    attachments.length > 0 ||
    selectedSkill ||
    workerAgents.length > 0 ||
    streaming ||
    contextPopover ||
    mentionQuery !== null ||
    skillQuery !== null ||
    dragOver,
  );

  useEffect(() => {
    onEditingChange?.(isEditing);
  }, [isEditing, onEditingChange]);

  useEffect(() => {
    if (!focused) return;
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (composerRootRef.current?.contains(target)) return;
      if (
        target.closest(
          ".stage-stack-popover, .glass-orb-btn, .glass-embedded-orb-btn, .worker-selector-popover",
        )
      )
        return;
      setFocused(false);
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [focused]);

  useEffect(() => {
    if (!onDismissContext) return;
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (contextPopoverRef.current?.contains(target)) return;
      if (contextTriggerRef.current?.contains(target)) return;
      onDismissContext();
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [onDismissContext]);

  const hasContextPopover = Boolean(contextPopover);
  useEffect(() => {
    if (!hasContextPopover) return;
    setMentionQuery(null);
    setMentionStart(-1);
    setSkillQuery(null);
    setSkillStart(-1);
  }, [hasContextPopover]);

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
      if (textareaRef.current?.contains(target)) return;
      if (target.closest(".chat-composer-at, .chat-skill-target-btn")) return;
      closeMenus();
    };
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") closeMenus();
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [mentionQuery, skillQuery]);

  const filteredMentions = useMemo(() => {
    const preferredType =
      selectedSkill && selectedSkill.targetEntity !== "none" ? selectedSkill.targetEntity : null;
    return filterMentionCandidates(candidates, mentionQuery, preferredType);
  }, [candidates, mentionQuery, selectedSkill]);

  const skills = skillsQuery.data?.items ?? [];
  const activeSkillIds = useMemo(() => new Set(skills.map((item) => item.id)), [skills]);
  const hasPromptTextBeyondMentions = useMemo(
    () => hasTextBeyondInlineMentions(value, mentions),
    [value, mentions],
  );
  const visibleEntityActions = useMemo(() => {
    if (!mentions.length) return [];
    const targetType = mentions[mentions.length - 1].type;
    return ENTITY_QUICK_ACTIONS[targetType].filter(
      (action) => !action.skillId || activeSkillIds.has(action.skillId),
    );
  }, [mentions, activeSkillIds]);
  const filteredSkills = useMemo(
    () => filterSkillCandidates(skills, skillQuery),
    [skills, skillQuery],
  );

  function detectTriggers(text: string, cursor: number) {
    const match = detectComposerTrigger(text, cursor, skills.length > 0);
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
      textareaRef.current?.selectionStart ?? lastSelectionRef.current?.start ?? value.length;
    const rangeStart = mentionStart >= 0 ? mentionStart : cursor;
    const nextMention: ChatMention = {
      type: candidate.type,
      id: candidate.id,
      label: candidate.label,
    };
    const { nextText, nextCursor } = insertMentionAtCursor(value, nextMention, {
      cursorStart: rangeStart,
      cursorEnd: cursor,
      existingMentions: mentions,
    });
    onChange(nextText);
    if (!mentions.some((item) => item.type === candidate.type && item.id === candidate.id)) {
      onMentionsChange([...mentions, nextMention]);
    }
    setMentionQuery(null);
    setMentionStart(-1);
    lastSelectionRef.current = { start: nextCursor, end: nextCursor };
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  }

  function pickSkill(skill: AgentSkillSummary) {
    const cursor = textareaRef.current?.selectionStart ?? value.length;
    const prefix = skillStart >= 0 ? value.slice(0, skillStart) : value;
    const suffix = skillStart >= 0 ? value.slice(cursor) : "";
    const nextText = (prefix + suffix).replace(/^\s+/, "");
    onChange(nextText);
    onSkillChange?.(skill);
    setSkillQuery(null);
    setSkillStart(-1);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const pos = nextText.length;
      el.setSelectionRange(pos, pos);
    });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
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
    if (event.key === "Backspace") {
      const el = event.currentTarget;
      const atomic = findAtomicBackspaceMention(
        value,
        el.selectionStart ?? value.length,
        el.selectionEnd ?? value.length,
        mentions,
      );
      if (atomic) {
        event.preventDefault();
        onChange(atomic.nextText);
        if (atomic.nextMentions !== mentions) onMentionsChange(atomic.nextMentions);
        detectTriggers(atomic.nextText, atomic.nextCursor);
        requestAnimationFrame(() => {
          el.setSelectionRange(atomic.nextCursor, atomic.nextCursor);
        });
        return;
      }
      if (!value && selectedSkill) {
        event.preventDefault();
        onSkillChange?.(null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (hasUploading) {
        notify("图片上传中，请稍候片刻再发送", "warning", "chat-image-uploading");
        return;
      }
      if (hasUploadError) {
        notify("存在上传失败的图片，请重试或移除后再发送", "warning", "chat-image-upload-error");
        return;
      }
      if (!streaming && !disabled && (value.trim() || selectedSkill || readyAttachmentCount > 0)) {
        onSend();
      }
    } else if (
      event.key === "Escape" &&
      mentionQuery === null &&
      skillQuery === null &&
      !value.trim() &&
      mentions.length === 0 &&
      attachments.length === 0 &&
      !selectedSkill
    ) {
      setFocused(false);
      textareaRef.current?.blur();
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!onAddFiles) return;
    if (!claimPasteEvent(event.nativeEvent)) return;
    const { files, rejectedCount, shouldPreventDefaultText } = extractImagesFromClipboard(
      event.clipboardData,
    );
    if (files.length > 0) {
      event.stopPropagation();
      if (shouldPreventDefaultText) {
        event.preventDefault();
      }
      onAddFiles(files, rejectedCount);
    } else if (rejectedCount > 0) {
      event.stopPropagation();
      onAddFiles([], rejectedCount);
    }
  }

  function acceptsDrop(dataTransfer: DataTransfer | null | undefined): boolean {
    if (hasEntityDragPayload(dataTransfer)) return true;
    return Boolean(onAddFiles && dataTransfer?.types?.includes("Files"));
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!acceptsDrop(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!acceptsDrop(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!acceptsDrop(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!acceptsDrop(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    if (hasEntityDragPayload(event.dataTransfer)) {
      const entity = extractEntityFromDrop(event);
      if (entity) {
        const el = textareaRef.current;
        const isActive = Boolean(el && document.activeElement === el);
        const cursorStart = isActive
          ? el?.selectionStart
          : (lastSelectionRef.current?.start ?? value.length);
        const cursorEnd = isActive
          ? el?.selectionEnd
          : (lastSelectionRef.current?.end ?? cursorStart);
        const exists = mentions.some((item) => item.type === entity.type && item.id === entity.id);
        const nextMentions = exists ? mentions : [...mentions, entity];
        const { nextText, nextCursor } = insertMentionAtCursor(value, entity, {
          cursorStart,
          cursorEnd,
          existingMentions: mentions,
        });
        if (nextText !== value) onChange(nextText);
        if (!exists) onMentionsChange(nextMentions);
        lastSelectionRef.current = { start: nextCursor, end: nextCursor };
        requestAnimationFrame(() => {
          const target = textareaRef.current;
          if (!target) return;
          target.focus();
          target.setSelectionRange(nextCursor, nextCursor);
        });
      }
      return;
    }
    if (!onAddFiles) return;
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (!dropped.length) return;
    const accepted = dropped.filter(isAcceptedImageFile);
    const rejectedCount = dropped.length - accepted.length;
    onAddFiles(accepted, rejectedCount);
  }

  function triggerComposerMenu(char: "@" | "/") {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? value.length;
    const spacer = cursor > 0 && !/\s/.test(value[cursor - 1] || "") ? " " : "";
    const next = value.slice(0, cursor) + spacer + char + value.slice(cursor);
    const nextPos = cursor + spacer.length + 1;
    onChange(next);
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

  const triggerAtMenu = () => triggerComposerMenu("@");
  const triggerSlashMenu = () => triggerComposerMenu("/");

  const needsTargetHint =
    selectedSkill &&
    selectedSkill.targetEntity !== "none" &&
    !mentions.some((item) => item.type === selectedSkill.targetEntity);
  const hasUploading = attachments.some((item) => item.status === "uploading");
  const hasUploadError = attachments.some((item) => item.status === "error");
  const readyAttachmentCount = attachments.filter((item) => item.status === "ready").length;
  const reachedImageLimit = attachments.length >= MAX_CHAT_IMAGES;
  const canSend =
    !disabled &&
    !hasUploading &&
    !hasUploadError &&
    Boolean(value.trim() || selectedSkill || readyAttachmentCount > 0);

  return (
    <div
      ref={composerRootRef}
      className={
        "chat-composer-wrap" + (dragOver ? " is-drag-over" : "") + (isEditing ? " is-editing" : "")
      }
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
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

      {contextPopover ? (
        <div className="chat-ctx-popover" ref={contextPopoverRef}>
          {contextPopover}
        </div>
      ) : null}

      {mentions.length > 0 &&
      visibleEntityActions.length > 0 &&
      !hasPromptTextBeyondMentions &&
      !selectedSkill &&
      !streaming &&
      skillQuery === null &&
      mentionQuery === null ? (
        <div className="chat-entity-suggestions" role="region" aria-label="快捷建议操作">
          <span className="chat-entity-suggestions-label">
            <Sparkles size={11} />
            <span>针对已引用{TYPE_LABEL[mentions[mentions.length - 1].type]}建议</span>
          </span>
          <div className="chat-entity-suggestions-list">
            {visibleEntityActions.map((action) => (
              <button
                key={action.id}
                type="button"
                className="chat-entity-suggestion-chip"
                disabled={disabled}
                onClick={() => {
                  const matchedSkill = action.skillId
                    ? (skills.find((item) => item.id === action.skillId) ?? {
                        id: action.skillId,
                        name: action.label,
                        description: "",
                        mode: "isolated" as const,
                        targetEntity: "none" as const,
                        longRunning: false,
                        triggers: [],
                        tools: [],
                        promptTokens: 0,
                        source: "builtin" as const,
                      })
                    : null;
                  if (action.mode === "send" && onQuickAction) {
                    onQuickAction({
                      text: action.prompt,
                      skillId: action.skillId,
                      skill: matchedSkill,
                    });
                    return;
                  }
                  if (matchedSkill) onSkillChange?.(matchedSkill);
                  if (action.prompt) onChange(ensureMentionsInText(action.prompt, mentions));
                  requestAnimationFrame(() => textareaRef.current?.focus());
                }}
              >
                {action.skillId ? <code>/{action.skillId}</code> : null}
                <span>{action.label}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div
        className={
          "chat-composer" +
          (isEditing ? " is-editing" : "") +
          (value || selectedSkill || attachments.length > 0 ? " has-value" : "") +
          (scrollable ? " is-scrollable" : "") +
          (dragOver ? " is-drag-over" : "")
        }
        id="chat-composer"
      >
        {dragOver ? (
          <div className="chat-composer-drop-overlay" aria-live="polite">
            <ImagePlus size={18} />
            <span>松开即可添加图片（最多 {MAX_CHAT_IMAGES} 张）</span>
          </div>
        ) : null}

        {selectedSkill || workerAgents.length > 0 ? (
          <div className="chat-composer-mentions">
            {workerAgents.length > 0 && onWorkerRoutingChange ? (
              <ActiveWorkerRoutingBadge
                agents={workerAgents}
                permissionMode={workerPermissionMode}
                autoDispatch={workerAutoDispatch}
                onClear={() =>
                  onWorkerRoutingChange({
                    agents: [],
                    permissionMode: workerPermissionMode,
                    autoDispatch: false,
                  })
                }
              />
            ) : null}
            {selectedSkill ? (
              <span className="chat-skill-pill">
                <Sparkles size={12} />
                <code>/{selectedSkill.id}</code>
                <span>{selectedSkill.name}</span>
                <button
                  type="button"
                  aria-label={"移除 Skill " + selectedSkill.name}
                  onClick={() => onSkillChange?.(null)}
                >
                  <X size={11} />
                </button>
              </span>
            ) : null}
            {needsTargetHint && selectedSkill ? (
              <button type="button" className="chat-skill-target-btn" onClick={triggerAtMenu}>
                + {TARGET_HINT[selectedSkill.targetEntity]}
              </button>
            ) : null}
          </div>
        ) : null}

        {attachments.length > 0 &&
        onRemoveAttachment &&
        onRetryAttachment &&
        onPreviewAttachment ? (
          <ComposerAttachmentStrip
            items={attachments}
            visionWarningModel={visionWarningModel}
            onRemove={onRemoveAttachment}
            onRetry={onRetryAttachment}
            onPreview={onPreviewAttachment}
          />
        ) : null}

        <div className="chat-composer-input-row">
          <InlineMentionTextarea
            textareaRef={textareaRef}
            ariaLabel="对话输入框"
            rows={1}
            value={value}
            mentions={mentions}
            disabled={disabled && !streaming}
            autoResize={{
              minHeight: isEditing ? COMPOSER_MIN_HEIGHT : COMPOSER_IDLE_HEIGHT,
              maxHeight: COMPOSER_MAX_HEIGHT,
              onScrollableChange: setScrollable,
            }}
            placeholder={
              selectedSkill
                ? `已选 /${selectedSkill.id}，${needsTargetHint ? `输入 @ ${TARGET_HINT[selectedSkill.targetEntity]} 或直接补充说明…` : "补充要求或按 Enter 直接执行…"}`
                : isEditing
                  ? "描述你想做的事，可直接粘贴截图，输入 / 调用 Skills，或 @ 引用实体"
                  : "输入你的想法…"
            }
            onFocus={(event) => {
              setFocused(true);
              onFocusComposer?.();
              lastSelectionRef.current = {
                start: event.currentTarget.selectionStart ?? event.currentTarget.value.length,
                end: event.currentTarget.selectionEnd ?? event.currentTarget.value.length,
              };
            }}
            onChange={(next, cursor) => {
              lastSelectionRef.current = { start: cursor, end: cursor };
              onChange(next);
              const reconciled = reconcileMentionsWithText(next, mentions);
              if (reconciled !== mentions) onMentionsChange(reconciled);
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
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
          />
          {!isEditing ? (
            <button
              type="button"
              className="chat-send-btn chat-inline-send"
              aria-label="发送消息"
              title="发送消息"
              disabled={!canSend}
              onClick={onSend}
            >
              <ArrowUp size={15} />
            </button>
          ) : null}
        </div>

        <div className="chat-composer-bar-wrap">
          <div className="chat-composer-bar-inner">
            <div className="chat-composer-bar">
              <div className="chat-composer-tools">
                {leadingToolSlot}
                {onWorkerRoutingChange ? (
                  <ComposerWorkerSelector
                    selectedAgents={workerAgents}
                    permissionMode={workerPermissionMode}
                    autoDispatch={workerAutoDispatch}
                    disabled={disabled && !streaming}
                    onChange={onWorkerRoutingChange}
                  />
                ) : null}
                {skills.length > 0 ? (
                  <button
                    type="button"
                    className="chat-composer-at chat-composer-slash"
                    title="调用应用内 Skills（如代码检索、Staging 审查、仓库画像）"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={triggerSlashMenu}
                  >
                    <Sparkles size={13} />
                    <span>Skills</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="chat-composer-at"
                  title="引用需求、仓库、Workspace 或版本"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={triggerAtMenu}
                >
                  <AtSign size={14} />
                  <span>引用实体</span>
                </button>
                {onAddFiles ? (
                  <>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={ACCEPTED_IMAGE_INPUT}
                      multiple
                      className="chat-file-input-hidden"
                      aria-label="选择图片文件"
                      onChange={(event) => {
                        const picked = Array.from(event.target.files ?? []);
                        event.target.value = "";
                        if (!picked.length) return;
                        const accepted = picked.filter(isAcceptedImageFile);
                        onAddFiles(accepted, picked.length - accepted.length);
                      }}
                    />
                    <button
                      type="button"
                      className="chat-composer-at"
                      disabled={disabled || reachedImageLimit}
                      title={
                        reachedImageLimit
                          ? `单条消息最多附加 ${MAX_CHAT_IMAGES} 张图片`
                          : "添加图片（支持直接粘贴截图或拖入图片）"
                      }
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <ImagePlus size={14} />
                      <span>图片</span>
                    </button>
                  </>
                ) : null}
                <small className="chat-composer-hint">
                  Enter 发送 · Shift+Enter 换行 · 支持粘贴截图
                </small>
              </div>
              <div className="chat-composer-right">
                {contextTrigger ? (
                  <div className="chat-ctx-trigger-wrap" ref={contextTriggerRef}>
                    {contextTrigger}
                  </div>
                ) : null}
                {isEditing ? (
                  streaming ? (
                    <button
                      type="button"
                      className="chat-send-btn is-stop"
                      aria-label="停止生成"
                      title="停止生成"
                      onClick={onStop}
                    >
                      <Square size={13} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="chat-send-btn"
                      aria-label="发送消息"
                      title="发送消息"
                      disabled={!canSend}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={onSend}
                    >
                      <ArrowUp size={15} />
                    </button>
                  )
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
