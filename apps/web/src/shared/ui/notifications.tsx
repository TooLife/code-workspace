import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./notifications.css";

type Kind = "success" | "error" | "warning";
type Notice = { id: number; message: ReactNode; kind: Kind; key?: unknown };
let nextId = 0;
let notices: Notice[] = [];
const listeners = new Set<() => void>();
const seen = new Map<unknown, number>();
const publish = () => listeners.forEach((listener) => listener());
export function notify(message: ReactNode, kind: Kind = "success", key: unknown = message) {
  const now = Date.now();
  if (now - (seen.get(key) || 0) < 1500) return;
  seen.set(key, now);
  for (const [entry, time] of seen) if (now - time > 10000) seen.delete(entry);
  notices = [...notices, { id: ++nextId, message, kind, key }].slice(-5);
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
    if (hovered || focused) return;
    const start = Date.now();
    const timer = window.setTimeout(() => dismiss(item.id), remaining);
    return () => {
      window.clearTimeout(timer);
      setRemaining((value) => Math.max(0, value - (Date.now() - start)));
    };
  }, [hovered, focused, item.id]);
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
      <div className="app-toast-message">{item.message}</div>
      <button type="button" aria-label="关闭提示" onClick={() => dismiss(item.id)}>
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
