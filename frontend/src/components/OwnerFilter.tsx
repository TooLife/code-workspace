import { ChevronDown, User } from "lucide-react";
import { useState } from "react";
import { useTeamMode } from "../api/local.ts";
import type { TeamMember } from "../api/types.ts";

export type OwnerFilterValue = "all" | "mine" | string;

export function useOwnerFilter(currentMember: string, enabled?: boolean) {
  const teamMode = useTeamMode();
  const active = enabled ?? teamMode.enabled;
  const [override, setOverride] = useState<OwnerFilterValue | null>(null);
  const value: OwnerFilterValue = active ? (override ?? (currentMember ? "mine" : "all")) : "all";
  return [value, setOverride] as const;
}

export function buildMemberDisplayMap(members?: TeamMember[]): Map<string, TeamMember> {
  const map = new Map<string, TeamMember>();
  for (const member of members ?? []) {
    map.set(member.slug, member);
  }
  return map;
}

export function formatOwnerLabel(owner?: string, memberMap?: Map<string, TeamMember>): string {
  const slug = (owner || "").trim();
  if (!slug) return "";
  const hit = memberMap?.get(slug);
  return hit?.display_name?.trim() || slug;
}

export function ownerSearchText(owner?: string, memberMap?: Map<string, TeamMember>): string {
  const slug = (owner || "").trim();
  if (!slug) return "";
  const hit = memberMap?.get(slug);
  if (!hit) return slug;
  return [hit.slug, hit.display_name, ...(hit.aliases ?? [])].filter(Boolean).join(" ");
}

export function matchesOwnerFilter(
  owner: string | undefined,
  filterValue: OwnerFilterValue,
  currentMember: string,
): boolean {
  if (!filterValue || filterValue === "all") return true;
  const slug = (owner || "").trim().toLowerCase();
  if (filterValue === "mine") {
    return Boolean(currentMember) && slug === currentMember.toLowerCase();
  }
  if (filterValue === "__unowned__") {
    return !slug;
  }
  return slug === filterValue.toLowerCase();
}

export function OwnerBadge({
  owner,
  memberMap,
  currentMember,
  variant = "pill",
  enabled,
}: {
  owner?: string;
  memberMap?: Map<string, TeamMember>;
  currentMember?: string;
  variant?: "pill" | "inline";
  enabled?: boolean;
}) {
  const teamMode = useTeamMode();
  if (!(enabled ?? teamMode.enabled)) return null;
  const slug = (owner || "").trim();
  if (!slug) return null;
  const label = formatOwnerLabel(slug, memberMap);
  const isMe = Boolean(currentMember && slug.toLowerCase() === currentMember.toLowerCase());
  return (
    <span
      className={
        "owner-badge" + (variant === "inline" ? " is-inline" : "") + (isMe ? " is-me" : "")
      }
      title={label === slug ? `负责人：${slug}` : `负责人：${label} (${slug})`}
    >
      <User size={10} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export function OwnerFilterBar({
  value,
  onChange,
  members,
  currentMember,
  ownersInList,
  ariaLabel = "按负责人筛选",
  compact = false,
  enabled,
}: {
  value: OwnerFilterValue;
  onChange: (next: OwnerFilterValue) => void;
  members?: TeamMember[];
  currentMember?: string;
  ownersInList?: Array<string | undefined>;
  ariaLabel?: string;
  compact?: boolean;
  enabled?: boolean;
}) {
  const teamMode = useTeamMode();
  if (!(enabled ?? teamMode.enabled)) return null;
  const optionSlugs = new Set<string>();
  let hasUnowned = false;
  for (const item of members ?? []) {
    if (item.slug) optionSlugs.add(item.slug);
  }
  for (const raw of ownersInList ?? []) {
    const slug = (raw || "").trim();
    if (slug) optionSlugs.add(slug);
    else hasUnowned = true;
  }
  const hasCurrent = Boolean(currentMember?.trim());
  if (!hasCurrent && optionSlugs.size === 0) return null;

  const memberMap = buildMemberDisplayMap(members);
  const sortedSlugs = [...optionSlugs].sort();
  const isSpecific = value !== "all" && value !== "mine";
  const specificLabel =
    value === "__unowned__"
      ? "未指派"
      : isSpecific
        ? formatOwnerLabel(value, memberMap) || value
        : "成员";
  const showPicker = sortedSlugs.length > 0 || hasUnowned || isSpecific;

  return (
    <div
      className={"owner-filter-bar" + (compact ? " is-compact" : "")}
      role="group"
      aria-label={ariaLabel + "选项"}
    >
      {hasCurrent ? (
        <button
          type="button"
          className={"owner-filter-seg" + (value === "mine" ? " is-active" : "")}
          aria-pressed={value === "mine"}
          onClick={() => onChange("mine")}
        >
          只看我的
        </button>
      ) : null}
      <button
        type="button"
        className={"owner-filter-seg" + (value === "all" ? " is-active" : "")}
        aria-pressed={value === "all"}
        onClick={() => onChange("all")}
      >
        全部
      </button>
      {showPicker ? (
        <label className={"owner-filter-picker" + (isSpecific ? " is-active" : "")}>
          <span className="owner-filter-picker-face" aria-hidden="true">
            <User size={11} />
            <span className="owner-filter-picker-text">{specificLabel}</span>
            <ChevronDown size={11} className="owner-filter-chevron" />
          </span>
          <select
            className="owner-filter-select"
            aria-label={ariaLabel}
            value={value}
            onChange={(event) => onChange(event.target.value)}
          >
            {hasCurrent ? (
              <option value="mine">只看我的（{formatOwnerLabel(currentMember, memberMap)}）</option>
            ) : null}
            <option value="all">全部成员</option>
            {sortedSlugs.map((slug) => {
              const label = formatOwnerLabel(slug, memberMap);
              return (
                <option key={slug} value={slug}>
                  {label === slug ? slug : `${label} (${slug})`}
                </option>
              );
            })}
            <option value="__unowned__">未指派</option>
          </select>
        </label>
      ) : null}
    </div>
  );
}
