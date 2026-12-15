import { Check, Copy, Minus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ModalPortal } from "../../components/Ui.tsx";
import {
  formatTokenCount,
  renderContextUsageMarkdown,
  type ContextCategoryEntry,
  type ContextCategoryId,
  type ContextUsageSnapshot,
} from "../../lib/context-usage.ts";

function gaugeTone(percentFull: number): "normal" | "warn" | "danger" {
  if (percentFull >= 85) return "danger";
  if (percentFull >= 65) return "warn";
  return "normal";
}

export function ContextUsageTrigger({
  snapshot,
  open,
  onToggle,
}: {
  snapshot: ContextUsageSnapshot;
  open: boolean;
  onToggle: () => void;
}) {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const filled = Math.min(100, Math.max(0, snapshot.percentFull));
  const dashOffset = circumference * (1 - filled / 100);
  const tone = gaugeTone(snapshot.percentFull);

  return (
    <button
      type="button"
      className={`chat-ctx-trigger is-${tone}` + (open ? " is-open" : "")}
      aria-label="上下文用量"
      aria-expanded={open}
      title={`Context Usage: ~${formatTokenCount(snapshot.usedTokens)} / ${formatTokenCount(snapshot.contextLimit)} Tokens (${snapshot.percentLabel} Full)`}
      onClick={onToggle}
    >
      <svg className="chat-ctx-ring" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle className="chat-ctx-ring-track" cx="8" cy="8" r={radius} />
        <circle
          className="chat-ctx-ring-fill"
          cx="8"
          cy="8"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
        />
      </svg>
      <span className="chat-ctx-trigger-pct">{snapshot.percentLabel}</span>
    </button>
  );
}

function SegmentedBar({
  categories,
  hoveredId,
  onHover,
  large = false,
}: {
  categories: ContextCategoryEntry[];
  hoveredId: ContextCategoryId | null;
  onHover: (id: ContextCategoryId | null) => void;
  large?: boolean;
}) {
  const activeSegments = categories.filter((item) => item.inWindow && item.tokens > 0);
  return (
    <div
      className={"chat-ctx-bar" + (large ? " is-large" : "")}
      role="img"
      aria-label="上下文 Token 分布条"
    >
      {activeSegments.map((item) => {
        const widthPct = Math.min(100, Math.max(0.4, item.percentOfLimit));
        const dimmed = hoveredId !== null && hoveredId !== item.id;
        return (
          <span
            key={item.id}
            className={`chat-ctx-seg is-${item.id}` + (dimmed ? " is-dimmed" : "")}
            style={{ width: `${widthPct}%` }}
            title={`${item.label}: ${formatTokenCount(item.tokens)} tokens (${item.percentOfLimit.toFixed(1)}%)`}
            onMouseEnter={() => onHover(item.id)}
            onMouseLeave={() => onHover(null)}
          />
        );
      })}
    </div>
  );
}

export function ChatContextUsageCard({
  snapshot,
  onCollapse,
  onOpenReport,
  onCompact,
  compacting,
}: {
  snapshot: ContextUsageSnapshot;
  onCollapse: () => void;
  onOpenReport: () => void;
  onCompact?: () => void;
  compacting?: boolean;
}) {
  const [hoveredId, setHoveredId] = useState<ContextCategoryId | null>(null);

  return (
    <section className="chat-ctx-card" aria-label="Context Usage">
      <header className="chat-ctx-card-head">
        <div className="chat-ctx-card-title-group">
          <span className="chat-ctx-card-title">Context Usage</span>
          <button type="button" className="chat-ctx-report-link" onClick={onOpenReport}>
            View Report
          </button>
          {onCompact ? (
            <button
              type="button"
              className="chat-ctx-report-link"
              disabled={compacting || snapshot.totalMessages < 3}
              onClick={onCompact}
            >
              {compacting ? "压缩中…" : "压缩上下文"}
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="chat-ctx-collapse-btn"
          aria-label="收起上下文用量"
          title="收起"
          onClick={onCollapse}
        >
          <Minus size={14} />
        </button>
      </header>

      <div className="chat-ctx-summary-row">
        <span className="chat-ctx-full">{snapshot.percentLabel} Full</span>
        <span className="chat-ctx-totals">
          ~{formatTokenCount(snapshot.usedTokens)} / {formatTokenCount(snapshot.contextLimit)}{" "}
          Tokens
        </span>
      </div>

      <SegmentedBar categories={snapshot.categories} hoveredId={hoveredId} onHover={setHoveredId} />

      <ul className="chat-ctx-list">
        {snapshot.categories.map((item) => {
          const highlighted = hoveredId === item.id;
          return (
            <li
              key={item.id}
              className={"chat-ctx-row" + (highlighted ? " is-highlighted" : "")}
              onMouseEnter={() => setHoveredId(item.id)}
              onMouseLeave={() => setHoveredId(null)}
            >
              <span className="chat-ctx-row-left">
                <span className={`chat-ctx-swatch is-${item.id}`} aria-hidden="true" />
                <span className="chat-ctx-row-label">{item.label}</span>
              </span>
              <span className="chat-ctx-row-val">{formatTokenCount(item.tokens)}</span>
            </li>
          );
        })}
      </ul>

      {snapshot.compactedUptoSeq > 0 ? (
        <div className="chat-ctx-calibrated">
          已压缩前 {snapshot.compactedUptoSeq} 条早期消息为滚动记忆（支持 `/compact` 随时刷新）
        </div>
      ) : null}
      {snapshot.lastTurnUsage?.last_prompt_tokens ? (
        <div className="chat-ctx-calibrated">
          最近一轮网关实测输入 {formatTokenCount(snapshot.lastTurnUsage.last_prompt_tokens)} Tokens
          · 输出 {formatTokenCount(snapshot.lastTurnUsage.total_completion_tokens || 0)} Tokens（
          {snapshot.lastTurnUsage.rounds} 轮）
        </div>
      ) : null}
    </section>
  );
}

type ReportTab = "categories" | "messages" | "prompts";

export function ContextUsageReportModal({
  open,
  snapshot,
  onClose,
  onCompact,
  compacting,
}: {
  open: boolean;
  snapshot: ContextUsageSnapshot;
  onClose: () => void;
  onCompact?: () => void;
  compacting?: boolean;
}) {
  const [tab, setTab] = useState<ReportTab>("categories");
  const [hoveredId, setHoveredId] = useState<ContextCategoryId | null>(null);
  const [sortBySize, setSortBySize] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const sortedMessages = sortBySize
    ? [...snapshot.messages].sort((a, b) => b.totalTokens - a.totalTokens)
    : snapshot.messages;

  async function handleCopyReport() {
    const markdown = renderContextUsageMarkdown(snapshot);
    try {
      await navigator.clipboard?.writeText(markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard restrictions
    }
  }

  return (
    <ModalPortal>
      <div
        className="chat-ctx-modal-backdrop"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          className="chat-ctx-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Context Usage Report"
        >
          <header className="chat-ctx-modal-head">
            <div className="chat-ctx-modal-title-wrap">
              <h2>Context Usage Report</h2>
              <span className="chat-ctx-model-pill">{snapshot.model}</span>
            </div>
            <div className="chat-ctx-modal-actions">
              {onCompact ? (
                <button
                  type="button"
                  className="chat-ctx-copy-btn"
                  disabled={compacting || snapshot.totalMessages < 3}
                  onClick={onCompact}
                >
                  <span>{compacting ? "压缩中…" : "立即压缩上下文"}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="chat-ctx-copy-btn"
                onClick={() => void handleCopyReport()}
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied ? "已复制报告" : "复制报告"}</span>
              </button>
              <button
                type="button"
                className="chat-icon-btn"
                aria-label="关闭报告"
                onClick={onClose}
              >
                <X size={16} />
              </button>
            </div>
          </header>

          <div className="chat-ctx-modal-body">
            <div className="chat-ctx-kpi-grid">
              <div className="chat-ctx-kpi">
                <span className="chat-ctx-kpi-label">窗口占用</span>
                <strong>{snapshot.percentLabel} Full</strong>
                <small>
                  ~{formatTokenCount(snapshot.usedTokens)} /{" "}
                  {formatTokenCount(snapshot.contextLimit)} Tokens
                </small>
              </div>
              <div className="chat-ctx-kpi">
                <span className="chat-ctx-kpi-label">上下文窗口上限</span>
                <strong>{formatTokenCount(snapshot.contextLimit)}</strong>
                <small>
                  {snapshot.contextLimitSource === "known_model"
                    ? `按模型 ${snapshot.model} 识别`
                    : "默认 128K 估算上限"}
                </small>
              </div>
              <div className="chat-ctx-kpi">
                <span className="chat-ctx-kpi-label">最近一轮网关实测</span>
                <strong>
                  {snapshot.lastTurnUsage?.last_prompt_tokens
                    ? `${formatTokenCount(snapshot.lastTurnUsage.last_prompt_tokens)} in`
                    : "待采集"}
                </strong>
                <small>
                  {snapshot.lastTurnUsage?.last_prompt_tokens
                    ? `输出 ${formatTokenCount(snapshot.lastTurnUsage.total_completion_tokens || 0)} · ${snapshot.lastTurnUsage.rounds} 轮`
                    : "发送一轮对话后记录网关 usage"}
                </small>
              </div>
              <div className="chat-ctx-kpi">
                <span className="chat-ctx-kpi-label">滑动对话窗口</span>
                <strong>
                  {snapshot.inWindowMessages} / {snapshot.historyWindowMessages} 条
                </strong>
                <small>
                  {snapshot.trimmedMessages > 0
                    ? `${snapshot.trimmedMessages} 条更早消息已滑出`
                    : snapshot.draftTokens > 0
                      ? `含当前输入草稿 ~${formatTokenCount(snapshot.draftTokens)}`
                      : "全部消息均在窗口内"}
                </small>
              </div>
            </div>

            <div className="chat-ctx-modal-bar-box">
              <div className="chat-ctx-summary-row">
                <span className="chat-ctx-full">{snapshot.percentLabel} Full</span>
                <span className="chat-ctx-totals">
                  ~{formatTokenCount(snapshot.usedTokens)} /{" "}
                  {formatTokenCount(snapshot.contextLimit)} Tokens
                </span>
              </div>
              <SegmentedBar
                categories={snapshot.categories}
                hoveredId={hoveredId}
                onHover={setHoveredId}
                large
              />
            </div>

            <div className="chat-ctx-modal-tabs" role="tablist" aria-label="报告视图">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "categories"}
                className={tab === "categories" ? "active" : undefined}
                onClick={() => setTab("categories")}
              >
                分类明细
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "messages"}
                className={tab === "messages" ? "active" : undefined}
                onClick={() => setTab("messages")}
              >
                对话消息 ({snapshot.totalMessages})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "prompts"}
                className={tab === "prompts" ? "active" : undefined}
                onClick={() => setTab("prompts")}
              >
                系统、Skills 与工具 (
                {snapshot.skills.length + snapshot.tools.length + snapshot.mcpTools.length})
              </button>
            </div>

            {tab === "categories" ? (
              <div className="chat-ctx-table-wrap">
                <table className="chat-ctx-table">
                  <thead>
                    <tr>
                      <th>分类</th>
                      <th>说明</th>
                      <th className="is-num">条目</th>
                      <th className="is-num">Tokens</th>
                      <th className="is-num">占窗口</th>
                      <th className="is-num">占已用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.categories.map((cat) => (
                      <tr
                        key={cat.id}
                        className={hoveredId === cat.id ? "is-highlighted" : undefined}
                        onMouseEnter={() => setHoveredId(cat.id)}
                        onMouseLeave={() => setHoveredId(null)}
                      >
                        <td>
                          <span className="chat-ctx-row-left">
                            <span className={`chat-ctx-swatch is-${cat.id}`} aria-hidden="true" />
                            <span className="chat-ctx-row-label">{cat.label}</span>
                          </span>
                        </td>
                        <td className="chat-ctx-desc-cell">{cat.description}</td>
                        <td className="is-num">{cat.itemCount}</td>
                        <td className="is-num">
                          <strong>{formatTokenCount(cat.tokens)}</strong>
                        </td>
                        <td className="is-num">{cat.percentOfLimit.toFixed(1)}%</td>
                        <td className="is-num">
                          {cat.inWindow ? `${cat.percentOfUsed.toFixed(1)}%` : "窗口外"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            {tab === "messages" ? (
              <div className="chat-ctx-section">
                <div className="chat-ctx-section-toolbar">
                  <span>
                    展示本会话全部消息的 Token 占比，窗口最多携带最近{" "}
                    {snapshot.historyWindowMessages} 条。
                  </span>
                  <button
                    type="button"
                    className="chat-ctx-sort-btn"
                    onClick={() => setSortBySize((v) => !v)}
                  >
                    {sortBySize ? "按时间顺序" : "按占用降序"}
                  </button>
                </div>
                {sortedMessages.length ? (
                  <div className="chat-ctx-table-wrap">
                    <table className="chat-ctx-table">
                      <thead>
                        <tr>
                          <th className="is-num">#</th>
                          <th>角色</th>
                          <th>状态</th>
                          <th>摘要</th>
                          <th className="is-num">正文</th>
                          <th className="is-num">工具/思考</th>
                          <th className="is-num">合计</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedMessages.map((msg) => (
                          <tr key={msg.id}>
                            <td className="is-num">{msg.seq}</td>
                            <td>{msg.role === "user" ? "用户" : "助手"}</td>
                            <td>
                              <span
                                className={
                                  "chat-ctx-window-tag " + (msg.inWindow ? "is-in" : "is-trimmed")
                                }
                              >
                                {msg.isLive
                                  ? "进行中"
                                  : msg.compacted
                                    ? "已压缩"
                                    : msg.inWindow
                                      ? "窗口内"
                                      : "已滑出"}
                              </span>
                            </td>
                            <td className="chat-ctx-desc-cell">{msg.snippet}</td>
                            <td className="is-num">{formatTokenCount(msg.contentTokens)}</td>
                            <td className="is-num">{formatTokenCount(msg.traceTokens)}</td>
                            <td className="is-num">
                              <strong>{formatTokenCount(msg.totalTokens)}</strong>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="chat-ctx-empty">当前对话尚无消息，发送消息后会实时统计各轮占用。</p>
                )}
              </div>
            ) : null}

            {tab === "prompts" ? (
              <div className="chat-ctx-section">
                <div className="chat-ctx-prompt-block">
                  <div className="chat-ctx-prompt-head">
                    <span className="chat-ctx-row-left">
                      <span className="chat-ctx-swatch is-system" aria-hidden="true" />
                      <strong>System prompt</strong>
                    </span>
                    <span className="chat-ctx-row-val">
                      {formatTokenCount(
                        snapshot.categories.find((c) => c.id === "system")?.tokens || 0,
                      )}{" "}
                      Tokens
                    </span>
                  </div>
                  <pre>{snapshot.systemPreview || "加载系统提示中…"}</pre>
                </div>

                {snapshot.compactionSummary ? (
                  <div className="chat-ctx-prompt-block">
                    <div className="chat-ctx-prompt-head">
                      <span className="chat-ctx-row-left">
                        <span className="chat-ctx-swatch is-compacted" aria-hidden="true" />
                        <strong>Compacted memory（覆盖前 {snapshot.compactedUptoSeq} 条）</strong>
                      </span>
                    </div>
                    <pre>{snapshot.compactionSummary}</pre>
                  </div>
                ) : null}

                <div className="chat-ctx-prompt-block">
                  <div className="chat-ctx-prompt-head">
                    <span className="chat-ctx-row-left">
                      <span className="chat-ctx-swatch is-rules" aria-hidden="true" />
                      <strong>Rules</strong>
                    </span>
                    <span className="chat-ctx-row-val">
                      {formatTokenCount(
                        snapshot.categories.find((c) => c.id === "rules")?.tokens || 0,
                      )}{" "}
                      Tokens
                    </span>
                  </div>
                  <pre>{snapshot.rulesPreview || "加载规则中…"}</pre>
                </div>

                {snapshot.skills.length > 0 ? (
                  <div className="chat-ctx-table-wrap">
                    <table className="chat-ctx-table">
                      <thead>
                        <tr>
                          <th>Skill 命令</th>
                          <th>名称</th>
                          <th>模式</th>
                          <th>状态</th>
                          <th className="is-num">SKILL.md Tokens</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snapshot.skills.map((skill) => (
                          <tr key={skill.id}>
                            <td>
                              <code>/{skill.id}</code>
                            </td>
                            <td>{skill.name}</td>
                            <td>{skill.mode === "isolated" ? "独立子执行" : "内联注入"}</td>
                            <td>
                              <span
                                className={
                                  "chat-ctx-window-tag " + (skill.active ? "is-in" : "is-indexed")
                                }
                              >
                                {skill.active ? "本会话已调用" : "常驻目录索引"}
                              </span>
                            </td>
                            <td className="is-num">
                              <strong>{formatTokenCount(skill.tokens)}</strong>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}

                <div className="chat-ctx-table-wrap">
                  <table className="chat-ctx-table">
                    <thead>
                      <tr>
                        <th>工具名称</th>
                        <th>中文标签</th>
                        <th>类型</th>
                        <th className="is-num">Schema 字符</th>
                        <th className="is-num">Tokens</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...snapshot.tools, ...snapshot.mcpTools]
                        .sort((a, b) => b.tokens - a.tokens)
                        .map((tool) => (
                          <tr key={tool.name}>
                            <td>
                              <code>{tool.name}</code>
                            </td>
                            <td>{tool.label}</td>
                            <td>{tool.kind === "mcp" ? `MCP · ${tool.server_name}` : "Tool"}</td>
                            <td className="is-num">{tool.chars}</td>
                            <td className="is-num">
                              <strong>{formatTokenCount(tool.tokens)}</strong>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
