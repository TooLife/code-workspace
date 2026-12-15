import { AlertTriangle, RotateCcw } from "lucide-react";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

export type IconName = "grid" | "repo" | "search" | "arrow";

export function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, ReactNode> = {
    grid: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
      </>
    ),
    repo: (
      <>
        <path d="M5 3v14M19 7v14M5 17c0-3 2-5 5-5h4c3 0 5-2 5-5" />
        <circle cx="5" cy="4" r="2" />
        <circle cx="19" cy="20" r="2" />
      </>
    ),
    search: (
      <>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-4-4" />
      </>
    ),
    arrow: <path d="M5 12h14M14 7l5 5-5 5" />,
  };
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

export function ScheduleCalendar() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <rect x="4" y="5" width="16" height="16" rx="3" />
      <path d="M8 3v4m8-4v4M4 11h16m-12 5h3" />
    </svg>
  );
}

export function SettingsSymbol({ name }: { name: "bell" }) {
  const paths = {
    bell: <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4M12 2v1" />,
  };
  return (
    <span className="settings-symbol" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paths[name]}
      </svg>
    </span>
  );
}

export function Search({
  value,
  onChange,
  placeholder,
  ariaLabel,
  showShortcut = false,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  showShortcut?: boolean;
}) {
  return (
    <label className="search">
      <Icon name="search" />
      <input
        aria-label={ariaLabel}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
      {showShortcut ? <kbd>⌘ K</kbd> : null}
    </label>
  );
}

export function Empty({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="empty">
      <span aria-hidden="true">+</span>
      <h3>{title}</h3>
      <p>{detail}</p>
    </div>
  );
}

function errorReason(error: unknown, fallback: string) {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return fallback;
}

export function ErrorState({
  title,
  error,
  detail = "请确认本机客户端与服务端连接正常后重试。",
  onRetry,
  action,
  compact = false,
}: {
  title: string;
  error?: unknown;
  detail?: string;
  onRetry?: () => void;
  action?: ReactNode;
  compact?: boolean;
}) {
  const reason = errorReason(error, detail);
  return (
    <div className={"error-state" + (compact ? " is-compact" : "")} role="alert">
      <div className="error-state-body">
        <span className="error-state-icon" aria-hidden="true">
          <AlertTriangle size={compact ? 14 : 16} />
        </span>
        <div className="error-state-copy">
          <strong>{title}</strong>
          <p>{reason}</p>
        </div>
      </div>
      {onRetry || action ? (
        <div className="error-state-actions">
          {onRetry ? (
            <button type="button" onClick={onRetry}>
              <RotateCcw size={13} />
              <span>重新加载</span>
            </button>
          ) : null}
          {action}
        </div>
      ) : null}
    </div>
  );
}

export function NotFoundState({
  title,
  detail = "该记录可能已被删除，或当前访问链接已失效。",
  backTo,
  backLabel,
}: {
  title: string;
  detail?: string;
  backTo: string;
  backLabel: string;
}) {
  return (
    <div className="empty not-found-state">
      <h3>{title}</h3>
      <p>{detail}</p>
      <Link className="button-link" to={backTo}>
        {backLabel}
      </Link>
    </div>
  );
}

export function SoftPath({ text, className }: { text: string; className?: string }) {
  const parts = text.split("/");
  return (
    <code className={className ? "soft-path " + className : "soft-path"} title={text}>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? (
            <>
              /<wbr />
            </>
          ) : null}
          {part}
        </Fragment>
      ))}
    </code>
  );
}

export function formatStamp(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatShortStamp(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function ArchivedNotice({
  archivedAt,
  cancelledAt,
  restoreLabel = "前往归档中心恢复",
}: {
  archivedAt?: string | null;
  cancelledAt?: string | null;
  restoreLabel?: string;
}) {
  const timestamp = cancelledAt || archivedAt;
  if (!timestamp) return null;
  return (
    <div className="archive-notice">
      <span>
        <strong>{cancelledAt ? "需求取消" : "已归档"}</strong>
        当前为只读历史内容 · {formatStamp(timestamp)}
      </span>
      <Link to="/versions/archives">
        {restoreLabel} <Icon name="arrow" />
      </Link>
    </div>
  );
}

type Kind = "success" | "error" | "warning";
export type NoticeAction = { label: string; onPress: () => void };
type Notice = {
  id: number;
  message: ReactNode;
  kind: Kind;
  key?: unknown;
  sticky?: boolean;
  actions?: NoticeAction[];
};
type NoticeOptions = { sticky?: boolean; actions?: NoticeAction[] };
let nextNoticeId = 0;
let notices: Notice[] = [];
const listeners = new Set<() => void>();
const seen = new Map<unknown, number>();
const publish = () => listeners.forEach((listener) => listener());

export function notify(
  message: ReactNode,
  kind: Kind = "success",
  key: unknown = message,
  options: NoticeOptions = {},
) {
  const now = Date.now();
  const index = notices.findIndex((item) => item.key === key);
  if (index >= 0) {
    notices = notices.map((item, position) =>
      position === index
        ? { ...item, message, kind, sticky: options.sticky, actions: options.actions }
        : item,
    );
    publish();
    return;
  }
  if (now - (seen.get(key) || 0) < 1500) return;
  seen.set(key, now);
  for (const [entry, time] of seen) if (now - time > 10000) seen.delete(entry);
  notices = [...notices, { id: ++nextNoticeId, message, kind, key, ...options }].slice(-5);
  publish();
}

function dismiss(id: number) {
  notices = notices.filter((item) => item.id !== id);
  publish();
}

export function ToastMessage({ children, kind = "success" }: { children: ReactNode; kind?: Kind }) {
  useEffect(() => {
    notify(children, kind);
  }, [children, kind]);
  return null;
}

function Toast({ item }: { item: Notice }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [remaining, setRemaining] = useState(item.kind === "success" ? 4000 : 8000);
  useEffect(() => {
    if (item.sticky || hovered || focused) return;
    const start = Date.now();
    const timer = window.setTimeout(() => dismiss(item.id), remaining);
    return () => {
      window.clearTimeout(timer);
      setRemaining((value) => Math.max(0, value - (Date.now() - start)));
    };
  }, [hovered, focused, item.id, item.sticky]);
  return (
    <div
      className={"app-toast app-toast-" + item.kind}
      role={item.kind === "error" ? "alert" : "status"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <span className="app-toast-dot" />
      <div className="app-toast-body">
        <div className="app-toast-message">{item.message}</div>
        {item.actions?.length ? (
          <div className="app-toast-actions">
            {item.actions.map((action) => (
              <button
                key={action.label}
                type="button"
                className="app-toast-action"
                onClick={() => {
                  dismiss(item.id);
                  action.onPress();
                }}
              >
                {action.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="app-toast-close"
        aria-label="关闭提示"
        onClick={() => dismiss(item.id)}
      >
        ×
      </button>
    </div>
  );
}

export function ModalPortal({ children }: { children: ReactNode }) {
  if (typeof document === "undefined") return <>{children}</>;
  return createPortal(children, document.body);
}

export function ToastViewport() {
  const [items, setItems] = useState(notices);
  useEffect(() => {
    const listener = () => setItems([...notices]);
    listeners.add(listener);
    listener();
    return () => {
      listeners.delete(listener);
    };
  }, []);
  if (typeof document === "undefined") return null;
  return createPortal(
    <section className="app-toast-viewport" aria-label="操作通知">
      {items.map((item) => (
        <Toast key={item.id} item={item} />
      ))}
    </section>,
    document.body,
  );
}
