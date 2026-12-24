import {
  ArrowUp,
  AtSign,
  FileText,
  GitBranch,
  ImagePlus,
  LayoutGrid,
  Sparkles,
  Square,
  Tag,
  User,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Link } from "react-router-dom";
import {
  useAgentSkills,
  type AgentSkillSummary,
  type ChatAttachment,
  type ChatMention,
} from "../../api/chat.ts";
import {
  useMembers,
  useReleases,
  useRepositories,
  useRequirements,
  useWorkspaces,
} from "../../api/hooks.ts";
import { effectiveWorkspaceKind, useLocalMounts, useTeamMode } from "../../api/local.ts";
import { notify } from "../../components/Ui.tsx";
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

type MentionCandidate = ChatMention & { meta: string; searchText?: string };

const TYPE_LABEL = ENTITY_TYPE_LABELS;

const TARGET_HINT: Record<AgentSkillSummary["targetEntity"], string> = {
  release: "选择 @版本",
  repository: "选择 @仓库",
  workspace: "选择 @工作台",
  requirement: "选择 @需求",
  none: "",
};

function MentionIcon({ type }: { type: ChatMention["type"] }) {
  if (type === "requirement") return <FileText size={13} />;
  if (type === "repository") return <GitBranch size={13} />;
  if (type === "workspace") return <LayoutGrid size={13} />;
  if (type === "member") return <User size={13} />;
  return <Tag size={13} />;
}

export function ChatComposer({
  value,
  mentions,
  attachments = [],
  visionWarningModel = "",
  selectedSkill,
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
  onQuickAction,
  onSend,
  onStop,
}: {
  value: string;
  mentions: ChatMention[];
  attachments?: ComposerAttachmentItem[];
  visionWarningModel?: string;
  selectedSkill?: AgentSkillSummary | null;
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
  onQuickAction?: (action: {
    text: string;
    skillId?: string;
    skill: AgentSkillSummary | null;
  }) => void;
  onSend: () => void;
  onStop: () => void;
}) {
  const requirements = useRequirements(100);
  const repositories = useRepositories(100);
  const workspaces = useWorkspaces(100);
  const mounts = useLocalMounts();
  const releases = useReleases(100);
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const members = useMembers(teamEnabled);
  const skillsQuery = useAgentSkills();

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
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
      if (target.closest(".stage-stack-popover, .glass-orb-btn, .glass-embedded-orb-btn")) return;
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

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const prevScrollTop = el.scrollTop;
    el.style.height = "0px";
    const measured = el.scrollHeight;
    const minHeight = isEditing ? COMPOSER_MIN_HEIGHT : COMPOSER_IDLE_HEIGHT;
    const nextHeight = Math.min(Math.max(measured, minHeight), COMPOSER_MAX_HEIGHT);
    const shouldScroll = measured > COMPOSER_MAX_HEIGHT;
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = shouldScroll ? "auto" : "hidden";
    if (shouldScroll) {
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(prevScrollTop, maxScrollTop);
    } else {
      el.scrollTop = 0;
    }
    setScrollable(shouldScroll);
  }, [isEditing]);

  useLayoutEffect(() => {
    syncTextareaHeight();
  }, [value, syncTextareaHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        syncTextareaHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncTextareaHeight]);

  const candidates = useMemo<MentionCandidate[]>(() => {
    const list: MentionCandidate[] = [];
    for (const req of requirements.data?.items ?? []) {
      if (req.cancelled_at) continue;
      list.push({
        type: "requirement",
        id: req.id,
        label: `${req.key} ${req.title}`,
        meta: req.key,
      });
    }
    for (const repo of repositories.data?.items ?? []) {
      list.push({
        type: "repository",
        id: repo.id,
        label: repo.alias,
        meta: repo.commit_compare_branch || "production",
      });
    }
    for (const ws of workspaces.data?.items ?? []) {
      if (ws.archived_at) continue;
      list.push({
        type: "workspace",
        id: ws.id,
        label: ws.slug,
        meta: effectiveWorkspaceKind(ws, mounts.data?.items) === "virtual" ? "虚拟" : "本地",
      });
    }
    for (const rel of releases.data?.items ?? []) {
      if (rel.archived_at) continue;
      list.push({
        type: "release",
        id: rel.id,
        label: rel.name,
        meta: rel.release_date || "待定",
      });
    }
    if (teamEnabled) {
      for (const member of members.data?.items ?? []) {
        const displayName = member.display_name || member.slug;
        const aliases = member.aliases ?? [];
        list.push({
          type: "member",
          id: member.slug,
          label: displayName,
          meta: `${member.active_requirement_count} 需求 · ${member.active_workspace_count} 工作台`,
          searchText: [member.slug, displayName, ...aliases].join(" "),
        });
      }
    }
    return list;
  }, [
    requirements.data,
    repositories.data,
    workspaces.data,
    mounts.data,
    releases.data,
    teamEnabled,
    members.data,
  ]);

  const filteredMentions = useMemo(() => {
    if (mentionQuery === null) return [];
    const needle = mentionQuery.trim().toLowerCase();
    const preferredType =
      selectedSkill && selectedSkill.targetEntity !== "none" ? selectedSkill.targetEntity : null;
    const matched = candidates.filter((item) =>
      needle
        ? `${item.label} ${item.meta} ${item.searchText ?? ""} ${TYPE_LABEL[item.type]}`
            .toLowerCase()
            .includes(needle)
        : true,
    );
    if (preferredType) {
      matched.sort((a, b) => Number(b.type === preferredType) - Number(a.type === preferredType));
    }
    return matched.slice(0, 10);
  }, [candidates, mentionQuery, selectedSkill]);

  const skills = skillsQuery.data?.items ?? [];
  const activeSkillIds = useMemo(() => new Set(skills.map((item) => item.id)), [skills]);
  const hasPromptTextBeyondMentions = useMemo(() => {
    let remaining = value;
    for (const item of mentions) {
      if (!item.label) continue;
      remaining = remaining.split(`@${item.label}`).join("");
    }
    return remaining.trim().length > 0;
  }, [value, mentions]);
  const visibleEntityActions = useMemo(() => {
    if (!mentions.length) return [];
    const targetType = mentions[mentions.length - 1].type;
    return ENTITY_QUICK_ACTIONS[targetType].filter(
      (action) => !action.skillId || activeSkillIds.has(action.skillId),
    );
  }, [mentions, activeSkillIds]);
  const filteredSkills = useMemo(() => {
    if (skillQuery === null) return [];
    const needle = skillQuery.trim().toLowerCase();
    return skills
      .filter((item) =>
        needle
          ? `${item.id} ${item.name} ${item.description} ${(item.triggers || []).join(" ")}`
              .toLowerCase()
              .includes(needle)
          : true,
      )
      .slice(0, 10);
  }, [skills, skillQuery]);

  function detectTriggers(text: string, cursor: number) {
    const before = text.slice(0, cursor);
    const mentionMatch = /(^|\s)@([^\s@]*)$/.exec(before);
    if (mentionMatch) {
      setSkillQuery(null);
      setSkillStart(-1);
      setMentionStart(cursor - mentionMatch[2].length - 1);
      setMentionQuery(mentionMatch[2]);
      setActiveIndex(0);
      return;
    }
    const skillMatch = /(^|\s)\/([a-zA-Z0-9-]*)$/.exec(before);
    if (skillMatch && skills.length > 0) {
      setMentionQuery(null);
      setMentionStart(-1);
      setSkillStart(cursor - skillMatch[2].length - 1);
      setSkillQuery(skillMatch[2]);
      setActiveIndex(0);
      return;
    }
    setMentionQuery(null);
    setMentionStart(-1);
    setSkillQuery(null);
    setSkillStart(-1);
  }

  function pickMention(candidate: MentionCandidate) {
    const cursor = textareaRef.current?.selectionStart ?? value.length;
    const prefix = mentionStart >= 0 ? value.slice(0, mentionStart) : value;
    const suffix = mentionStart >= 0 ? value.slice(cursor) : "";
    const inserted = `@${candidate.label} `;
    const nextText = prefix + inserted + suffix;
    onChange(nextText);
    if (!mentions.some((item) => item.type === candidate.type && item.id === candidate.id)) {
      onMentionsChange([
        ...mentions,
        { type: candidate.type, id: candidate.id, label: candidate.label },
      ]);
    }
    setMentionQuery(null);
    setMentionStart(-1);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const pos = prefix.length + inserted.length;
      el.setSelectionRange(pos, pos);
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
    if (event.key === "Backspace" && !value && selectedSkill) {
      event.preventDefault();
      onSkillChange?.(null);
      return;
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
        const exists = mentions.some((item) => item.type === entity.type && item.id === entity.id);
        if (!exists) {
          onMentionsChange([...mentions, entity]);
        }
        requestAnimationFrame(() => {
          textareaRef.current?.focus();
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
        <div
          ref={menuPopoverRef}
          className="chat-mention-popover chat-skill-popover"
          role="listbox"
          aria-label="选择应用内 Skill"
        >
          <div className="chat-skill-popover-head">
            <span className="chat-skill-popover-title">
              <Sparkles size={12} />
              <span>Skills</span>
              <small>{filteredSkills.length}</small>
            </span>
            <span className="chat-skill-popover-actions">
              <small>↑↓ · Enter</small>
              <Link className="chat-skill-manage-link" to="/settings#settings-skills">
                管理
              </Link>
            </span>
          </div>
          <div className="chat-skill-list">
            {filteredSkills.length ? (
              filteredSkills.map((skill, idx) => (
                <button
                  key={skill.id}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  title={skill.description}
                  className={"chat-skill-option" + (idx === activeIndex ? " active" : "")}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    pickSkill(skill);
                  }}
                >
                  <div className="chat-skill-option-main">
                    <span className="chat-skill-option-left">
                      <code className="chat-skill-cmd">/{skill.id}</code>
                      <span className="chat-skill-name">{skill.name}</span>
                    </span>
                    <span className="chat-skill-tags">
                      {skill.targetEntity !== "none" ? (
                        <small className="chat-skill-badge">
                          @{TYPE_LABEL[skill.targetEntity]}
                        </small>
                      ) : null}
                      {skill.longRunning ? (
                        <small className="chat-skill-badge is-muted">后台</small>
                      ) : null}
                      {skill.source === "user" ? (
                        <small className="chat-skill-badge is-muted">自定义</small>
                      ) : null}
                    </span>
                  </div>
                  <p className="chat-skill-desc">{skill.description}</p>
                </button>
              ))
            ) : (
              <p className="chat-mention-empty">没有匹配的应用内 Skill</p>
            )}
          </div>
        </div>
      ) : null}

      {mentionQuery !== null ? (
        <div
          ref={menuPopoverRef}
          className="chat-mention-popover"
          role="listbox"
          aria-label="引用实体"
        >
          {filteredMentions.length ? (
            filteredMentions.map((item, idx) => (
              <button
                key={`${item.type}-${item.id}`}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={"chat-mention-option" + (idx === activeIndex ? " active" : "")}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pickMention(item);
                }}
              >
                <MentionIcon type={item.type} />
                <span className="chat-mention-label">{item.label}</span>
                <small className="chat-mention-tag">
                  {item.type === "member" && item.meta
                    ? `${TYPE_LABEL[item.type]} · ${item.meta}`
                    : TYPE_LABEL[item.type]}
                </small>
              </button>
            ))
          ) : (
            <p className="chat-mention-empty">没有匹配的需求、仓库、工作台、版本或成员</p>
          )}
        </div>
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
                  if (action.prompt) onChange(action.prompt);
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

        {selectedSkill || mentions.length > 0 ? (
          <div className="chat-composer-mentions">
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
            {mentions.map((item) => (
              <span className="chat-mention-pill" key={`${item.type}-${item.id}`}>
                <MentionIcon type={item.type} />
                <span>{item.label}</span>
                <button
                  type="button"
                  aria-label={"移除引用 " + item.label}
                  onClick={() =>
                    onMentionsChange(
                      mentions.filter(
                        (entry) => !(entry.type === item.type && entry.id === item.id),
                      ),
                    )
                  }
                >
                  <X size={11} />
                </button>
              </span>
            ))}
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
          <textarea
            ref={textareaRef}
            aria-label="对话输入框"
            rows={1}
            value={value}
            disabled={disabled && !streaming}
            placeholder={
              selectedSkill
                ? `已选 /${selectedSkill.id}，${needsTargetHint ? `输入 @ ${TARGET_HINT[selectedSkill.targetEntity]} 或直接补充说明…` : "补充要求或按 Enter 直接执行…"}`
                : isEditing
                  ? "描述你想做的事，可直接粘贴截图，输入 / 调用 Skills，或 @ 引用实体"
                  : "输入你的想法…"
            }
            onFocus={() => {
              setFocused(true);
              onFocusComposer?.();
            }}
            onChange={(event) => {
              const next = event.target.value;
              onChange(next);
              detectTriggers(next, event.target.selectionStart ?? next.length);
            }}
            onSelect={(event) => {
              if (mentionQuery !== null || skillQuery !== null) {
                const target = event.currentTarget;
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
