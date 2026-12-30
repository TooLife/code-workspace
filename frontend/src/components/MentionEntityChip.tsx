import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Calendar,
  FileText,
  FolderKanban,
  GitBranch,
  User,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import type { ChatMention } from "../api/chat.ts";
import { apiFetch } from "../api/client.ts";
import type {
  Release,
  Repository,
  Requirement,
  WorkspaceDefinition,
} from "../api/types.ts";

const TYPE_LABEL: Record<ChatMention["type"], string> = {
  requirement: "需求",
  workspace: "工作台",
  release: "版本",
  repository: "仓库",
  member: "成员",
};

export function mentionHref(mention: ChatMention): string | null {
  const id = encodeURIComponent(mention.id);
  switch (mention.type) {
    case "requirement":
      return `/requirements/${id}`;
    case "workspace":
      return `/workspaces/${id}`;
    case "release":
      return `/versions/${id}`;
    case "repository":
      return `/repositories/${id}`;
    case "member":
      return null;
  }
}

function MentionIcon({ type }: { type: ChatMention["type"] }) {
  if (type === "requirement") return <FileText size={13} aria-hidden="true" />;
  if (type === "workspace") return <FolderKanban size={13} aria-hidden="true" />;
  if (type === "release") return <Calendar size={13} aria-hidden="true" />;
  if (type === "repository") return <GitBranch size={13} aria-hidden="true" />;
  return <User size={13} aria-hidden="true" />;
}

function stripMarkdownPreview(raw: string, maxChars = 180): string {
  const clean = (raw || "")
    .replace(/```[\s\S]*?```/g, "[代码块]")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length > maxChars ? clean.slice(0, maxChars).trimEnd() + "…" : clean;
}

type MentionPreviewData = {
  title: string;
  statusLabel: string;
  statusTone: "active" | "done" | "muted";
  meta: string[];
  summary: string;
};

async function fetchMentionPreview(mention: ChatMention): Promise<MentionPreviewData> {
  const id = encodeURIComponent(mention.id);
  if (mention.type === "requirement") {
    const req = await apiFetch<Requirement>(`/api/requirements/${id}`);
    const totalAcc = req.acceptance_items?.length ?? 0;
    const doneAcc = req.acceptance_items?.filter((a) => a.checked_at).length ?? 0;
    return {
      title:
        req.key && !req.title.startsWith(req.key)
          ? `${req.key} ${req.title}`
          : req.title || mention.label,
      statusLabel: req.cancelled_at ? "已取消" : "进行中",
      statusTone: req.cancelled_at ? "done" : "active",
      meta: [
        req.owner ? `负责人：${req.owner}` : "",
        totalAcc > 0 ? `验收 ${doneAcc}/${totalAcc}` : "",
      ].filter(Boolean),
      summary: stripMarkdownPreview(req.content_md || "") || "暂无需求正文摘要。",
    };
  }
  if (mention.type === "workspace") {
    const ws = await apiFetch<WorkspaceDefinition>(`/api/workspaces/${id}`);
    const repos = ws.repositories ?? [];
    const repoText = repos
      .slice(0, 4)
      .map((r) => (r.branch ? `${r.branch}` : r.repository_id))
      .join("、");
    return {
      title: ws.slug || mention.label,
      statusLabel: ws.archived_at ? "已归档" : "活跃",
      statusTone: ws.archived_at ? "done" : "active",
      meta: [
        ws.owner ? `负责人：${ws.owner}` : "",
        repos.length ? `${repos.length} 个仓库` : "",
      ].filter(Boolean),
      summary:
        stripMarkdownPreview(ws.description || "") ||
        (repoText ? `关联分支：${repoText}${repos.length > 4 ? ` 等 ${repos.length} 项` : ""}` : "暂无描述。"),
    };
  }
  if (mention.type === "release") {
    const rel = await apiFetch<Release>(`/api/releases/${id}`);
    const statusLabel = rel.archived_at
      ? "已归档"
      : rel.published_at
        ? "已发布"
        : rel.release_date
          ? "待发布"
          : "日期待定";
    return {
      title: rel.name || rel.release_date || mention.label,
      statusLabel,
      statusTone: rel.archived_at || rel.published_at ? "done" : "active",
      meta: [
        rel.release_date ? `日期：${rel.release_date}` : "",
        `${(rel.requirement_ids ?? []).length} 个需求`,
      ].filter(Boolean),
      summary: stripMarkdownPreview(rel.notes_md || "") || "暂无版本说明。",
    };
  }
  if (mention.type === "repository") {
    const repo = await apiFetch<Repository>(`/api/repositories/${id}`);
    let aiSummary = "";
    if (repo.ai_summary_json) {
      try {
        const parsed = JSON.parse(repo.ai_summary_json) as {
          summary?: string;
          overview?: string;
          description?: string;
        };
        aiSummary = parsed.summary || parsed.overview || parsed.description || "";
      } catch {
        aiSummary = "";
      }
    }
    return {
      title: repo.alias || mention.label,
      statusLabel: repo.review_enabled ? "参与审查" : "普通仓库",
      statusTone: repo.review_enabled ? "active" : "muted",
      meta: [
        repo.commit_compare_branch ? `基线：${repo.commit_compare_branch}` : "",
        repo.remote_url ? repo.remote_url.replace(/^https?:\/\//, "").slice(0, 42) : "",
      ].filter(Boolean),
      summary: stripMarkdownPreview(aiSummary) || "暂无仓库摘要，可在仓库页生成。",
    };
  }
  return {
    title: mention.label,
    statusLabel: "团队成员",
    statusTone: "muted",
    meta: [`标识：${mention.id}`],
    summary: "在团队协作中引用了该成员。",
  };
}

export function MentionHoverCard({
  mention,
  anchorRect,
  href,
  onMouseEnter,
  onMouseLeave,
}: {
  mention: ChatMention;
  anchorRect: DOMRect;
  href: string | null;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: anchorRect.left,
    top: anchorRect.bottom + 8,
  });

  const previewQuery = useQuery({
    queryKey: ["mention-preview", mention.type, mention.id],
    queryFn: () => fetchMentionPreview(mention),
    staleTime: 60_000,
    retry: false,
  });

  useLayoutEffect(() => {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const width = Math.min(340, vw - 24);
    const height = cardRef.current?.offsetHeight || 160;
    const left = Math.max(12, Math.min(anchorRect.left, vw - width - 12));
    const preferAbove = anchorRect.bottom + height + 16 > vh && anchorRect.top > height + 16;
    const top = preferAbove
      ? Math.max(12, anchorRect.top - height - 8)
      : Math.min(vh - height - 12, anchorRect.bottom + 8);
    setCoords({ left, top });
  }, [anchorRect, previewQuery.data, previewQuery.isError]);

  const data = previewQuery.data;

  return createPortal(
    <div
      ref={cardRef}
      className="mention-preview-card"
      role="tooltip"
      style={{ left: coords.left, top: coords.top }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="mention-preview-head">
        <span className={`mention-preview-type is-${mention.type}`}>
          <MentionIcon type={mention.type} />
          <span>{TYPE_LABEL[mention.type]}</span>
        </span>
        {data ? (
          <span className={`mention-preview-status is-${data.statusTone}`}>
            {data.statusLabel}
          </span>
        ) : null}
      </div>
      <div className="mention-preview-title">{data?.title || mention.label}</div>
      {previewQuery.isLoading ? (
        <p className="mention-preview-summary is-muted">正在加载摘要…</p>
      ) : previewQuery.isError ? (
        <p className="mention-preview-summary is-muted">
          该引用对象可能已被删除或暂时无法加载。
        </p>
      ) : data ? (
        <>
          {data.meta.length > 0 ? (
            <div className="mention-preview-meta">
              {data.meta.map((item, idx) => (
                <span key={idx}>{item}</span>
              ))}
            </div>
          ) : null}
          <p className="mention-preview-summary">{data.summary}</p>
        </>
      ) : null}
      {href ? (
        <div className="mention-preview-foot">
          <span>点击跳转到详情页</span>
          <ArrowUpRight size={12} aria-hidden="true" />
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

/**
 * 可点击跳转详情 + 悬浮懒加载预览主要内容的引用徽章。
 */
export function MentionEntityChip({ mention }: { mention: ChatMention }) {
  const chipRef = useRef<HTMLElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);

  const href = mentionHref(mention);

  const clearTimers = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => () => clearTimers(), []);

  const scheduleOpen = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (anchorRect) return;
    openTimerRef.current = window.setTimeout(() => {
      const rect = chipRef.current?.getBoundingClientRect();
      if (rect) setAnchorRect(rect);
    }, 160);
  };

  const scheduleClose = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    closeTimerRef.current = window.setTimeout(() => {
      setAnchorRect(null);
    }, 120);
  };

  const content = <>@{mention.label}</>;

  return (
    <>
      {href ? (
        <Link
          ref={(el) => {
            chipRef.current = el;
          }}
          to={href}
          className="chat-mention-tag-inline is-interactive"
          onMouseEnter={scheduleOpen}
          onMouseLeave={scheduleClose}
          onFocus={scheduleOpen}
          onBlur={scheduleClose}
          onClick={() => {
            clearTimers();
            setAnchorRect(null);
          }}
        >
          {content}
        </Link>
      ) : (
        <span
          ref={(el) => {
            chipRef.current = el;
          }}
          className="chat-mention-tag-inline is-interactive"
          onMouseEnter={scheduleOpen}
          onMouseLeave={scheduleClose}
        >
          {content}
        </span>
      )}
      {anchorRect ? (
        <MentionHoverCard
          mention={mention}
          anchorRect={anchorRect}
          href={href}
          onMouseEnter={() => {
            if (closeTimerRef.current !== null) {
              window.clearTimeout(closeTimerRef.current);
              closeTimerRef.current = null;
            }
          }}
          onMouseLeave={scheduleClose}
        />
      ) : null}
    </>
  );
}
