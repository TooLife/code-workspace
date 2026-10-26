import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./notifications.css";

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
type Options = { sticky?: boolean; actions?: NoticeAction[] };
let nextId = 0;
let notices: Notice[] = [];
const listeners = new Set<() => void>();
const seen = new Map<unknown, number>();
const publish = () => listeners.forEach((listener) => listener());
export function notify(
  message: ReactNode,
  kind: Kind = "success",
  key: unknown = message,
  options: Options = {},
) {
  const now = Date.now();
  const index = notices.findIndex((item) => item.key === key);
  if (index >= 0) {
    // Sticky notices are republished as their condition changes; update in place, never duplicate.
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
  notices = [...notices, { id: ++nextId, message, kind, key, ...options }].slice(-5);
  publish();
}
function dismiss(id: number) {
  notices = notices.filter((item) => item.id !== id);
  publish();
}
/** Remove a notice by its dedupe key, so a resolved condition cannot leave a stale prompt. */
export function dismissNotice(key: unknown) {
  if (!notices.some((item) => item.key === key)) return;
  notices = notices.filter((item) => item.key !== key);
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
  return createPortal(
    <section className="app-toast-viewport" aria-label="操作通知">
      {items.map((item) => (
        <Toast key={item.id} item={item} />
      ))}
    </section>,
    document.body,
  );
}
