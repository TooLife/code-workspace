import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import { Link } from "react-router-dom";
import { useExecuteActionCard, type ChatActionCard } from "../../api/chat.ts";

type DiffChangeItem = {
  label?: string;
  before?: string;
  after?: string;
};

export function ChatSystemControlReceiptCard({ card }: { card: ChatActionCard }) {
  const execute = useExecuteActionCard();
  const preview = card.preview || {};
  const result = card.result || {};
  const appliedSummary =
    typeof preview.applied_summary === "string" && preview.applied_summary
      ? preview.applied_summary
      : card.title;
  const undoLabel =
    typeof preview.undo_label === "string" && preview.undo_label
      ? preview.undo_label
      : "撤销此变更";
  const href =
    typeof result.href === "string" && result.href
      ? result.href
      : typeof preview.href === "string"
        ? preview.href
        : "";
  const category = typeof preview.category === "string" ? preview.category : "系统控制";
  const undone = card.status === "succeeded";
  const busy = execute.isPending || card.status === "executing";
  const errorText =
    card.error_message || (execute.error instanceof Error ? execute.error.message : "");

  return (
    <article
      className={`chat-action-card chat-system-receipt is-${undone ? "succeeded" : "applied"}`}
      aria-label={`即时生效回执：${card.title}`}
    >
      <div className="chat-system-receipt-main">
        <span className="chat-system-receipt-badge">
          <CheckCircle2 size={13} />
          {undone ? "已撤销" : "已实时生效"}
        </span>
        <span className="chat-system-receipt-category">{category}</span>
        <span className="chat-system-receipt-text">
          {undone && typeof result.summary === "string" && result.summary
            ? result.summary
            : appliedSummary}
        </span>
      </div>
      <div className="chat-system-receipt-actions">
        {!undone ? (
          <button
            type="button"
            className="chat-system-undo-btn"
            disabled={busy}
            onClick={() => execute.mutate({ cardId: card.id, payload: card.payload })}
          >
            {busy ? <Loader2 size={12} className="chat-step-spin" /> : <RotateCcw size={12} />}
            {busy ? "撤销中…" : undoLabel}
          </button>
        ) : null}
        {href ? (
          <Link className="chat-card-link" to={href}>
            查看设置 <ArrowRight size={12} />
          </Link>
        ) : null}
      </div>
      {errorText ? (
        <p className="chat-card-error" role="alert">
          {errorText}
        </p>
      ) : null}
    </article>
  );
}

export function ChatSystemControlBody({
  preview,
  result,
  status,
}: {
  preview: Record<string, unknown>;
  result: Record<string, unknown>;
  status: ChatActionCard["status"];
}) {
  const category = typeof preview.category === "string" ? preview.category : "系统控制";
  const operationLabel =
    typeof preview.operation_label === "string" ? preview.operation_label : "系统操作";
  const summary = typeof preview.summary === "string" ? preview.summary : "";
  const riskNote = typeof preview.risk_note === "string" ? preview.risk_note : "";
  const changes: DiffChangeItem[] = Array.isArray(preview.changes)
    ? (preview.changes as DiffChangeItem[])
    : [];
  const resultSummary = typeof result.summary === "string" ? result.summary : "";

  return (
    <div className="chat-system-control-body">
      <div className="chat-system-control-meta">
        <span className="chat-system-control-pill">
          <SlidersHorizontal size={12} />
          {category}
        </span>
        <span className="chat-system-control-op">{operationLabel}</span>
      </div>
      {summary ? <p className="chat-card-meta">{summary}</p> : null}
      {changes.length > 0 ? (
        <ul className="chat-system-diff-list">
          {changes.map((item, idx) => (
            <li key={`${item.label || "change"}-${idx}`} className="chat-system-diff-row">
              <span className="chat-system-diff-label">{item.label || "变更项"}</span>
              <span className="chat-system-diff-before">{item.before || "—"}</span>
              <ArrowRight size={12} className="chat-system-diff-arrow" aria-hidden="true" />
              <strong className="chat-system-diff-after">{item.after || "—"}</strong>
            </li>
          ))}
        </ul>
      ) : null}
      {riskNote ? (
        <div className="chat-card-warning" role="note">
          <AlertTriangle size={14} />
          <span>{riskNote}</span>
        </div>
      ) : null}
      {status === "succeeded" && resultSummary ? (
        <p className="chat-card-meta">
          <strong>执行结果：</strong>
          {resultSummary}
        </p>
      ) : null}
    </div>
  );
}
