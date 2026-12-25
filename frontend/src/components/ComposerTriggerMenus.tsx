import { FileText, GitBranch, LayoutGrid, Sparkles, Tag, User } from "lucide-react";
import { useMemo, type RefObject } from "react";
import { Link } from "react-router-dom";
import type { AgentSkillSummary, ChatMention } from "../api/chat.ts";
import {
  useMembers,
  useReleases,
  useRepositories,
  useRequirements,
  useWorkspaces,
} from "../api/hooks.ts";
import { effectiveWorkspaceKind, useLocalMounts, useTeamMode } from "../api/local.ts";
import { ENTITY_TYPE_LABELS } from "../lib/entity-dnd.ts";

export type MentionCandidate = ChatMention & { meta: string; searchText?: string };

export type ComposerTriggerMatch =
  | { kind: "mention"; query: string; start: number }
  | { kind: "skill"; query: string; start: number }
  | null;

export function ComposerEntityIcon({
  type,
  size = 13,
}: {
  type: ChatMention["type"];
  size?: number;
}) {
  if (type === "requirement") return <FileText size={size} />;
  if (type === "repository") return <GitBranch size={size} />;
  if (type === "workspace") return <LayoutGrid size={size} />;
  if (type === "member") return <User size={size} />;
  return <Tag size={size} />;
}

export function detectComposerTrigger(
  text: string,
  cursor: number,
  allowSkills: boolean,
): ComposerTriggerMatch {
  const before = text.slice(0, cursor);
  const mentionMatch = /(^|\s)@([^\s@]*)$/.exec(before);
  if (mentionMatch) {
    return {
      kind: "mention",
      query: mentionMatch[2],
      start: cursor - mentionMatch[2].length - 1,
    };
  }
  const skillMatch = /(^|\s)\/([a-zA-Z0-9-]*)$/.exec(before);
  if (skillMatch && allowSkills) {
    return {
      kind: "skill",
      query: skillMatch[2],
      start: cursor - skillMatch[2].length - 1,
    };
  }
  return null;
}

/** 聚合全局可 `@` 引用的实体候选（需求 / 仓库 / Workspace / 版本 / 团队成员），支持按需懒加载并复用 TanStack Query 缓存。 */
export function useComposerMentionCandidates(enabled: boolean): MentionCandidate[] {
  const requirements = useRequirements(100, false, enabled);
  const repositories = useRepositories(100, enabled);
  const workspaces = useWorkspaces(100, false, enabled);
  const mounts = useLocalMounts(enabled);
  const releases = useReleases(100, false, enabled);
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const members = useMembers(enabled && teamEnabled);

  return useMemo<MentionCandidate[]>(() => {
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
        searchText: [ws.slug, ws.description || ""].filter(Boolean).join(" "),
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
}

export function filterMentionCandidates(
  candidates: MentionCandidate[],
  query: string | null,
  preferredType?: ChatMention["type"] | null,
): MentionCandidate[] {
  if (query === null) return [];
  const needle = query.trim().toLowerCase();
  const matched = candidates.filter((item) =>
    needle
      ? `${item.label} ${item.meta} ${item.searchText ?? ""} ${ENTITY_TYPE_LABELS[item.type]}`
          .toLowerCase()
          .includes(needle)
      : true,
  );
  if (preferredType) {
    matched.sort((a, b) => Number(b.type === preferredType) - Number(a.type === preferredType));
  }
  return matched.slice(0, 10);
}

export function filterSkillCandidates(
  skills: AgentSkillSummary[],
  query: string | null,
): AgentSkillSummary[] {
  if (query === null) return [];
  const needle = query.trim().toLowerCase();
  return skills
    .filter((item) =>
      needle
        ? `${item.id} ${item.name} ${item.description} ${(item.triggers || []).join(" ")}`
            .toLowerCase()
            .includes(needle)
        : true,
    )
    .slice(0, 10);
}

export function ComposerMentionPopover({
  popoverRef,
  items,
  activeIndex,
  onPick,
}: {
  popoverRef?: RefObject<HTMLDivElement | null>;
  items: MentionCandidate[];
  activeIndex: number;
  onPick: (candidate: MentionCandidate) => void;
}) {
  return (
    <div ref={popoverRef} className="chat-mention-popover" role="listbox" aria-label="引用实体">
      {items.length ? (
        items.map((item, idx) => (
          <button
            key={`${item.type}-${item.id}`}
            type="button"
            role="option"
            aria-selected={idx === activeIndex}
            className={"chat-mention-option" + (idx === activeIndex ? " active" : "")}
            onMouseDown={(event) => {
              event.preventDefault();
              onPick(item);
            }}
          >
            <ComposerEntityIcon type={item.type} size={13} />
            <span className="chat-mention-label">{item.label}</span>
            <small className="chat-mention-tag">
              {item.type === "member" && item.meta
                ? `${ENTITY_TYPE_LABELS[item.type]} · ${item.meta}`
                : ENTITY_TYPE_LABELS[item.type]}
            </small>
          </button>
        ))
      ) : (
        <p className="chat-mention-empty">没有匹配的需求、仓库、工作台、版本或成员</p>
      )}
    </div>
  );
}

export function ComposerSkillPopover({
  popoverRef,
  items,
  activeIndex,
  onPick,
}: {
  popoverRef?: RefObject<HTMLDivElement | null>;
  items: AgentSkillSummary[];
  activeIndex: number;
  onPick: (skill: AgentSkillSummary) => void;
}) {
  return (
    <div
      ref={popoverRef}
      className="chat-mention-popover chat-skill-popover"
      role="listbox"
      aria-label="选择应用内 Skill"
    >
      <div className="chat-skill-popover-head">
        <span className="chat-skill-popover-title">
          <Sparkles size={12} />
          <span>Skills</span>
          <small>{items.length}</small>
        </span>
        <span className="chat-skill-popover-actions">
          <small>↑↓ · Enter</small>
          <Link className="chat-skill-manage-link" to="/settings#settings-skills">
            管理
          </Link>
        </span>
      </div>
      <div className="chat-skill-list">
        {items.length ? (
          items.map((skill, idx) => (
            <button
              key={skill.id}
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              title={skill.description}
              className={"chat-skill-option" + (idx === activeIndex ? " active" : "")}
              onMouseDown={(event) => {
                event.preventDefault();
                onPick(skill);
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
                      @{ENTITY_TYPE_LABELS[skill.targetEntity]}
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
  );
}
