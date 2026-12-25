import { AtSign, ChevronDown, FileText, FolderKanban, Tag } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ChatMention } from "../../api/chat.ts";
import type { SessionArtifactEntity, SessionArtifactKind } from "../../lib/session-artifacts.ts";

/** 单行最多展示胶囊数：超限时让位给「更多 +N」保证严格单行不折行。 */
const MAX_VISIBLE_NO_OVERFLOW = 4;
const MAX_VISIBLE_WITH_OVERFLOW = 3;

const KIND_LABEL: Record<SessionArtifactKind, string> = {
  requirement: "需求",
  workspace: "Workspace",
  release: "版本",
};

function ArtifactKindIcon({ kind }: { kind: SessionArtifactKind }) {
  if (kind === "requirement") {
    return <FileText size={12} className="chat-artifact-icon is-requirement" aria-hidden="true" />;
  }
  if (kind === "workspace") {
    return (
      <FolderKanban size={12} className="chat-artifact-icon is-workspace" aria-hidden="true" />
    );
  }
  return <Tag size={12} className="chat-artifact-icon is-release" aria-hidden="true" />;
}

function truncateArtifactLabel(label: string, maxUnits = 15): string {
  const clean = label.trim();
  let units = 0;
  for (const ch of clean) {
    units += ch.charCodeAt(0) <= 0x7f ? 0.58 : 1;
  }
  if (units <= maxUnits) return clean;
  let out = "";
  let acc = 0;
  const limit = maxUnits - 1;
  for (const ch of clean) {
    const w = ch.charCodeAt(0) <= 0x7f ? 0.58 : 1;
    if (acc + w > limit) break;
    out += ch;
    acc += w;
  }
  return `${out.trimEnd()}…`;
}

/**
 * 仅在 `/chat/:id` 对话页输入框正上方展示的单行有效产物胶囊栏：
 * 仅收敛本会话真实产出且仍有效的需求、Workspace、版本，单击直达详情页，悬停支持一键 `@引用`。
 */
export function ChatSessionArtifactsBar({
  items,
  onMentionEntity,
}: {
  items: SessionArtifactEntity[];
  onMentionEntity?: (mention: ChatMention) => void;
}) {
  const navigate = useNavigate();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (!moreRef.current?.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [moreOpen]);

  if (items.length === 0) return null;

  const hasOverflow = items.length > MAX_VISIBLE_NO_OVERFLOW;
  const visibleCount = hasOverflow ? MAX_VISIBLE_WITH_OVERFLOW : MAX_VISIBLE_NO_OVERFLOW;
  const visible = items.slice(0, visibleCount);
  const overflow = items.slice(visibleCount);

  return (
    <div
      className="glass-session-pills-bar chat-artifacts-bar"
      role="navigation"
      aria-label="本会话有效产物"
    >
      <div className="glass-session-pills-row">
        {visible.map((item) => {
          const kindText = KIND_LABEL[item.kind];
          return (
            <div key={`${item.kind}:${item.id}`} className={`chat-artifact-pill is-${item.kind}`}>
              <button
                type="button"
                className="chat-artifact-pill-main"
                aria-label={`打开 ${kindText}：${item.label}`}
                title={`${kindText} · ${item.label}（${item.actionLabel}，点击查看详情）`}
                onClick={() => navigate(item.href)}
              >
                <ArtifactKindIcon kind={item.kind} />
                <span className="chat-artifact-pill-label">
                  {truncateArtifactLabel(item.label)}
                </span>
              </button>
              {onMentionEntity ? (
                <button
                  type="button"
                  className="chat-artifact-pill-mention"
                  aria-label={`引用 ${item.label} 到输入框`}
                  title={`@引用 ${item.label}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onMentionEntity(item.mention)}
                >
                  <AtSign size={11} />
                </button>
              ) : null}
            </div>
          );
        })}

        {overflow.length > 0 ? (
          <div className="glass-session-more-anchor" ref={moreRef}>
            <button
              type="button"
              className={"glass-session-pill is-more" + (moreOpen ? " is-open" : "")}
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              onClick={() => setMoreOpen((v) => !v)}
            >
              <span>更多 +{overflow.length}</span>
              <ChevronDown size={12} />
            </button>

            {moreOpen ? (
              <div
                className="glass-session-more-popover"
                role="menu"
                aria-label="更多本会话有效产物"
              >
                {overflow.map((item) => {
                  const kindText = KIND_LABEL[item.kind];
                  return (
                    <div key={`${item.kind}:${item.id}`} className="chat-artifact-more-row">
                      <button
                        type="button"
                        role="menuitem"
                        className="glass-session-more-item"
                        aria-label={`打开 ${kindText}：${item.label}`}
                        onClick={() => {
                          setMoreOpen(false);
                          navigate(item.href);
                        }}
                      >
                        <ArtifactKindIcon kind={item.kind} />
                        <span className="glass-session-more-title">{item.label}</span>
                        <small className="chat-artifact-more-action">{item.actionLabel}</small>
                      </button>
                      {onMentionEntity ? (
                        <button
                          type="button"
                          className="chat-artifact-more-mention"
                          aria-label={`引用 ${item.label} 到输入框`}
                          title={`@引用 ${item.label}`}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            setMoreOpen(false);
                            onMentionEntity(item.mention);
                          }}
                        >
                          <AtSign size={12} />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
