import { Check, ChevronDown, ChevronRight, Copy, Image as ImageIcon, Loader2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { ChatAttachment } from "../../../api/chat.ts";
import type { AgentXRayEvent } from "../../../api/xray.ts";
import { ChatImageLightbox } from "../ChatImageLightbox.tsx";
import { XRaySourceBadge } from "./XRayJsonTree.tsx";

type WireImageMeta = {
  attachmentId?: string;
  filename?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  base64Chars?: number;
};

type WireContentPart =
  | { type: "text"; text?: string }
  | {
      type: "image_url";
      image_url?: {
        url?: string;
        detail?: string;
        _meta?: WireImageMeta;
      };
    };

type WireMessage = {
  role: string;
  content: string | WireContentPart[];
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
};

function resolveWireImageSrc(url?: string, meta?: WireImageMeta): string {
  const raw = (url || "").trim();
  if (raw.startsWith("attachment://")) {
    const id = raw.slice("attachment://".length).trim();
    if (id) return `/api/chats/attachments/${encodeURIComponent(id)}`;
  }
  if (meta?.attachmentId) {
    return `/api/chats/attachments/${encodeURIComponent(meta.attachmentId)}`;
  }
  if (raw.startsWith("data:image/") || raw.startsWith("/api/chats/attachments/")) {
    return raw;
  }
  return "";
}

function summarizeWireMessageChars(msg: WireMessage): number {
  const base =
    typeof msg.content === "string"
      ? msg.content.length
      : Array.isArray(msg.content)
        ? msg.content.reduce(
            (sum, part) => sum + (part.type === "text" ? (part.text || "").length : 0),
            0,
          )
        : 0;
  const toolsChars = msg.tool_calls?.length
    ? JSON.stringify({ tool_calls: msg.tool_calls }).length
    : 0;
  return base + toolsChars;
}

const ATTACHMENT_MODE_LABEL: Record<string, string> = {
  vision_summary_reused: "复用落库视觉解析（0 重复解析）",
  vision_backfilled: "历史补解析并落库",
  image_low_fallback: "历史原图低清兜底",
  placeholder_only: "历史图片元信息占位",
};

type WireRoundGroup = {
  key: string;
  agentId: string;
  roundLabel: string;
  request?: AgentXRayEvent;
  responses: AgentXRayEvent[];
  prevMessageCount: number;
};

function CopyRawButton({ text, label = "复制" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="xray-mini-btn"
      onClick={() => {
        if (!navigator.clipboard?.writeText) return;
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? "已复制" : label}</span>
    </button>
  );
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function readRequestMessages(event?: AgentXRayEvent): WireMessage[] {
  if (!event) return [];
  const body = event.data.body as { messages?: unknown } | undefined;
  return Array.isArray(body?.messages) ? (body.messages as WireMessage[]) : [];
}

function buildWireGroups(events: AgentXRayEvent[]): WireRoundGroup[] {
  const groups: WireRoundGroup[] = [];
  const lastCountByAgent = new Map<string, number>();

  for (const event of events) {
    if (event.kind === "llm_request") {
      const msgs = readRequestMessages(event);
      const prevCount = lastCountByAgent.get(event.agentId) ?? 0;
      lastCountByAgent.set(event.agentId, msgs.length);
      const roundLabel =
        event.data.synthesis === true
          ? "兜底合成"
          : event.round !== undefined
            ? `Round ${event.round}`
            : `Seq #${event.seq}`;
      groups.push({
        key: `${event.agentId}-${event.seq}`,
        agentId: event.agentId,
        roundLabel,
        request: event,
        responses: [],
        prevMessageCount: prevCount,
      });
    } else if (event.kind === "llm_response") {
      const matching = [...groups]
        .reverse()
        .find(
          (g) =>
            g.agentId === event.agentId &&
            (event.round === undefined ||
              g.request?.round === undefined ||
              g.request.round === event.round),
        );
      if (matching) {
        matching.responses.push(event);
      } else {
        groups.push({
          key: `resp-${event.agentId}-${event.seq}`,
          agentId: event.agentId,
          roundLabel: event.round !== undefined ? `Round ${event.round}` : `Seq #${event.seq}`,
          responses: [event],
          prevMessageCount: 0,
        });
      }
    }
  }
  return groups;
}

export function XRayWireInspector({
  events,
  loadingSeqs,
  onLoadFullEvent,
}: {
  events: AgentXRayEvent[];
  loadingSeqs: Record<number, boolean>;
  onLoadFullEvent: (seq: number) => void;
}) {
  const [expandedContexts, setExpandedContexts] = useState<Record<string, boolean>>({});
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedRounds, setExpandedRounds] = useState<Record<string, boolean>>({});
  const [lightbox, setLightbox] = useState<{ images: ChatAttachment[]; index: number } | null>(
    null,
  );

  const contextEvents = useMemo(
    () => events.filter((item) => item.kind === "context_assembled"),
    [events],
  );
  const agentStarts = useMemo(() => events.filter((item) => item.kind === "agent_start"), [events]);
  const wireGroups = useMemo(() => buildWireGroups(events), [events]);

  return (
    <div className="xray-section-stack">
      {contextEvents.map((contextEvent, ctxIdx) => {
        const ctxKey = String(contextEvent.seq);
        const isContextOpen = expandedContexts[ctxKey] ?? ctxIdx === 0;
        const contextHistory = Array.isArray(contextEvent.data.history)
          ? (contextEvent.data.history as Array<{
              index: number;
              role: string;
              inWindow: boolean;
              trimmedByWindow: boolean;
              hasActionCards: boolean;
              injectedActionCardsText?: string;
              attachmentCount?: number;
              attachmentMode?: string;
              content: string;
              tokensEstimated?: number;
            }>)
          : [];
        const systemParts = (contextEvent.data.systemParts ?? null) as {
          systemBase?: string;
          rules?: string;
          mentions?: string;
          skillIndexPrompt?: string;
          inlineSkillPrompt?: string;
          compactedMemoryBlock?: string;
        } | null;

        return (
          <section className="xray-card" key={contextEvent.seq}>
            <button
              type="button"
              className="xray-card-head-btn"
              aria-expanded={isContextOpen}
              onClick={() => setExpandedContexts((prev) => ({ ...prev, [ctxKey]: !isContextOpen }))}
            >
              <span className="xray-card-head-left">
                {isContextOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span className="xray-tag is-context">Context Assembled</span>
                <strong>{contextEvent.title}</strong>
                {contextEvent.source ? (
                  <XRaySourceBadge source={contextEvent.source} compact />
                ) : null}
              </span>
              <span className="xray-meta-inline">
                Seq #{contextEvent.seq} · {formatBytes(contextEvent.payloadBytes)}
              </span>
            </button>

            {isContextOpen ? (
              <div className="xray-card-body">
                {contextEvent.deferred ? (
                  <div className="xray-deferred-banner">
                    <span>
                      该事件正文较大（{formatBytes(contextEvent.payloadBytes)}），点击拉取 100%
                      原始字节。
                    </span>
                    <button
                      type="button"
                      className="xray-mini-btn is-primary"
                      disabled={Boolean(loadingSeqs[contextEvent.seq])}
                      onClick={() => onLoadFullEvent(contextEvent.seq)}
                    >
                      {loadingSeqs[contextEvent.seq] ? (
                        <Loader2 size={11} className="chat-step-spin" />
                      ) : null}
                      <span>加载完整原始正文</span>
                    </button>
                  </div>
                ) : (
                  <>
                    {systemParts ? (
                      <div className="xray-subblock-grid">
                        <div className="xray-code-block">
                          <div className="xray-code-head">
                            <span>System Base</span>
                            <CopyRawButton text={systemParts.systemBase || ""} />
                          </div>
                          <pre>{systemParts.systemBase || "（空）"}</pre>
                        </div>
                        <div className="xray-code-block">
                          <div className="xray-code-head">
                            <span>Core Rules</span>
                            <CopyRawButton text={systemParts.rules || ""} />
                          </div>
                          <pre>{systemParts.rules || "（空）"}</pre>
                        </div>
                        {systemParts.skillIndexPrompt ? (
                          <div className="xray-code-block">
                            <div className="xray-code-head">
                              <span>Skill 渐进披露索引（Skill Index Prompt）</span>
                              <CopyRawButton text={systemParts.skillIndexPrompt} />
                            </div>
                            <pre>{systemParts.skillIndexPrompt}</pre>
                          </div>
                        ) : null}
                        {systemParts.inlineSkillPrompt ? (
                          <div className="xray-code-block">
                            <div className="xray-code-head">
                              <span>已注入 Inline Skill 全文</span>
                              <CopyRawButton text={systemParts.inlineSkillPrompt} />
                            </div>
                            <pre>{systemParts.inlineSkillPrompt}</pre>
                          </div>
                        ) : null}
                        {systemParts.compactedMemoryBlock ? (
                          <div className="xray-code-block">
                            <div className="xray-code-head">
                              <span>已压缩历史记忆块（Compacted Memory）</span>
                              <CopyRawButton text={systemParts.compactedMemoryBlock} />
                            </div>
                            <pre>{systemParts.compactedMemoryBlock}</pre>
                          </div>
                        ) : null}
                        {systemParts.mentions ? (
                          <div className="xray-code-block">
                            <div className="xray-code-head">
                              <span>@ 引用上下文</span>
                              <CopyRawButton text={systemParts.mentions} />
                            </div>
                            <pre>{systemParts.mentions}</pre>
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div className="xray-code-block">
                        <div className="xray-code-head">
                          <span>原始上下文载荷</span>
                          <CopyRawButton text={JSON.stringify(contextEvent.data, null, 2)} />
                        </div>
                        <pre>{JSON.stringify(contextEvent.data, null, 2)}</pre>
                      </div>
                    )}

                    {contextHistory.length > 0 ? (
                      <div className="xray-code-block">
                        <div className="xray-code-head">
                          <span>
                            完整会话历史与滑动窗口裁剪（共 {contextHistory.length} 条 · 窗口内{" "}
                            {contextHistory.filter((h) => h.inWindow).length} 条 · 已滑出{" "}
                            {contextHistory.filter((h) => h.trimmedByWindow).length} 条）
                          </span>
                        </div>
                        <div className="xray-history-list">
                          {contextHistory.map((item) => (
                            <div
                              key={item.index}
                              className={
                                "xray-history-item" + (item.trimmedByWindow ? " is-trimmed" : "")
                              }
                            >
                              <div className="xray-history-item-head">
                                <span className="xray-badge">#{item.index + 1}</span>
                                <span className="xray-badge">{item.role}</span>
                                <span
                                  className={"xray-badge " + (item.inWindow ? "is-ok" : "is-warn")}
                                >
                                  {item.inWindow ? "进入本次窗口" : "已滑出窗口（未发送给模型）"}
                                </span>
                                {item.hasActionCards ? (
                                  <span className="xray-badge is-accent">含隐藏卡片状态回写</span>
                                ) : null}
                                {item.attachmentCount && item.attachmentCount > 0 ? (
                                  <span className="xray-badge">
                                    图片 ×{item.attachmentCount}
                                    {item.attachmentMode &&
                                    ATTACHMENT_MODE_LABEL[item.attachmentMode]
                                      ? ` · ${ATTACHMENT_MODE_LABEL[item.attachmentMode]}`
                                      : ""}
                                  </span>
                                ) : null}
                                {typeof item.tokensEstimated === "number" ? (
                                  <span className="xray-meta-inline">
                                    ~{item.tokensEstimated} tokens
                                  </span>
                                ) : null}
                              </div>
                              <pre>{item.content}</pre>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
          </section>
        );
      })}

      {agentStarts.map((startEvent) => {
        const tools = Array.isArray(startEvent.data.tools) ? startEvent.data.tools : [];
        const isOpen = Boolean(expandedTools[String(startEvent.seq)]);
        const toolsJson = JSON.stringify(tools, null, 2);
        return (
          <section className="xray-card" key={startEvent.seq}>
            <button
              type="button"
              className="xray-card-head-btn"
              aria-expanded={isOpen}
              onClick={() =>
                setExpandedTools((prev) => ({
                  ...prev,
                  [String(startEvent.seq)]: !prev[String(startEvent.seq)],
                }))
              }
            >
              <span className="xray-card-head-left">
                {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span className="xray-tag is-tool">Tool Schemas</span>
                <strong>
                  {startEvent.agentId} · 注册工具定义（{tools.length} 个 Function Calling Schema）
                </strong>
                {startEvent.source ? <XRaySourceBadge source={startEvent.source} compact /> : null}
              </span>
              <span className="xray-meta-inline">
                Seq #{startEvent.seq} · {formatBytes(startEvent.payloadBytes)}
              </span>
            </button>
            {isOpen ? (
              <div className="xray-card-body">
                {startEvent.deferred ? (
                  <div className="xray-deferred-banner">
                    <span>完整工具定义较大，点击拉取 100% 原始 JSON Schema。</span>
                    <button
                      type="button"
                      className="xray-mini-btn is-primary"
                      disabled={Boolean(loadingSeqs[startEvent.seq])}
                      onClick={() => onLoadFullEvent(startEvent.seq)}
                    >
                      加载完整 Tool Schemas
                    </button>
                  </div>
                ) : (
                  <div className="xray-code-block">
                    <div className="xray-code-head">
                      <span>完整 tools[] 定义（0 截断）</span>
                      <CopyRawButton text={toolsJson} />
                    </div>
                    <pre>{toolsJson}</pre>
                  </div>
                )}
              </div>
            ) : null}
          </section>
        );
      })}

      {wireGroups.length === 0 ? (
        <div className="xray-empty">当前档案尚未采集到 LLM 报文事件。</div>
      ) : (
        wireGroups.map((group, idx) => {
          const isOpen = expandedRounds[group.key] ?? idx === wireGroups.length - 1;
          const req = group.request;
          const messages = readRequestMessages(req);
          const headers = (req?.data.headers ?? null) as Record<string, string> | null;
          const reqUrl = typeof req?.data.url === "string" ? req.data.url : "";
          const reqEstTokens =
            typeof req?.data.estimatedPromptTokens === "number"
              ? req.data.estimatedPromptTokens
              : undefined;
          const forced = Boolean(req?.data.forced || req?.data.forceAnswer);

          const primaryResp = group.responses[group.responses.length - 1];
          const respUsage = (primaryResp?.data.usage ?? null) as {
            promptTokens?: number;
            completionTokens?: number;
            estimatedCompletionTokens?: number;
          } | null;

          return (
            <section className="xray-card" key={group.key}>
              <button
                type="button"
                className="xray-card-head-btn"
                aria-expanded={isOpen}
                onClick={() => setExpandedRounds((prev) => ({ ...prev, [group.key]: !isOpen }))}
              >
                <span className="xray-card-head-left">
                  {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span className="xray-tag is-wire">{group.agentId}</span>
                  <strong>{group.roundLabel}</strong>
                  {forced ? <span className="xray-badge is-danger">强制无工具收口</span> : null}
                </span>
                <span className="xray-meta-inline">
                  {messages.length ? `${messages.length} msgs` : ""}
                  {messages.length && group.prevMessageCount > 0
                    ? ` (+${Math.max(0, messages.length - group.prevMessageCount)})`
                    : ""}
                  {respUsage?.promptTokens !== undefined
                    ? ` · 实测 ${respUsage.promptTokens} in`
                    : reqEstTokens !== undefined
                      ? ` · 估算 ~${reqEstTokens} in`
                      : ""}
                  {respUsage?.completionTokens !== undefined
                    ? ` / ${respUsage.completionTokens} out`
                    : ""}
                  {primaryResp?.durationMs
                    ? ` · ${(primaryResp.durationMs / 1000).toFixed(1)}s`
                    : ""}
                </span>
              </button>

              {isOpen ? (
                <div className="xray-card-body">
                  {req ? (
                    <div className="xray-wire-pane">
                      <div className="xray-wire-pane-title">
                        <span>→ HTTP 请求（Seq #{req.seq}）</span>
                        {reqUrl ? <code>POST {reqUrl}</code> : null}
                        {req.source ? <XRaySourceBadge source={req.source} compact /> : null}
                        {typeof req.data.timeoutMs === "number" ? (
                          <span className="xray-meta-inline">timeout {req.data.timeoutMs}ms</span>
                        ) : null}
                      </div>

                      {req.deferred ? (
                        <div className="xray-deferred-banner">
                          <span>本轮请求体较大（{formatBytes(req.payloadBytes)}）。</span>
                          <button
                            type="button"
                            className="xray-mini-btn is-primary"
                            disabled={Boolean(loadingSeqs[req.seq])}
                            onClick={() => onLoadFullEvent(req.seq)}
                          >
                            加载 100% 原始请求体
                          </button>
                        </div>
                      ) : (
                        <>
                          {headers ? (
                            <div className="xray-code-block">
                              <div className="xray-code-head">
                                <span>Request Headers（原始未剥离）</span>
                                <CopyRawButton text={JSON.stringify(headers, null, 2)} />
                              </div>
                              <pre>{JSON.stringify(headers, null, 2)}</pre>
                            </div>
                          ) : null}

                          <div className="xray-code-block">
                            <div className="xray-code-head">
                              <span>
                                Request messages[]（共 {messages.length} 条 · 其中{" "}
                                {Math.max(0, messages.length - group.prevMessageCount)}{" "}
                                条为本轮新增）
                              </span>
                              <CopyRawButton
                                text={JSON.stringify(req.data.body ?? {}, null, 2)}
                                label="复制完整 Body"
                              />
                            </div>
                            <div className="xray-msg-stack">
                              {messages.map((msg, msgIdx) => {
                                const isNew = msgIdx >= group.prevMessageCount;
                                const parts = Array.isArray(msg.content) ? msg.content : null;
                                const textBlocks = parts
                                  ? parts
                                      .filter(
                                        (part): part is { type: "text"; text?: string } =>
                                          part.type === "text",
                                      )
                                      .map((part) => part.text || "")
                                      .join("\n")
                                  : typeof msg.content === "string"
                                    ? msg.content
                                    : "";
                                const imageParts = parts
                                  ? parts.filter(
                                      (
                                        part,
                                      ): part is {
                                        type: "image_url";
                                        image_url?: {
                                          url?: string;
                                          detail?: string;
                                          _meta?: WireImageMeta;
                                        };
                                      } => part.type === "image_url",
                                    )
                                  : [];
                                const msgText =
                                  textBlocks +
                                  (msg.tool_calls?.length
                                    ? (textBlocks ? "\n" : "") +
                                      JSON.stringify({ tool_calls: msg.tool_calls }, null, 2)
                                    : "");
                                const charCount = summarizeWireMessageChars(msg);
                                return (
                                  <div
                                    key={msgIdx}
                                    className={"xray-wire-msg" + (isNew ? " is-new" : "")}
                                  >
                                    <div className="xray-wire-msg-head">
                                      <span className={`xray-role-badge is-${msg.role}`}>
                                        [{msgIdx}] {msg.role}
                                      </span>
                                      {msg.tool_call_id ? (
                                        <code className="xray-inline-code">
                                          tool_call_id={msg.tool_call_id}
                                        </code>
                                      ) : null}
                                      {isNew ? (
                                        <span className="xray-badge is-accent">本轮新增</span>
                                      ) : (
                                        <span className="xray-badge">沿用上轮重发</span>
                                      )}
                                      {imageParts.length > 0 ? (
                                        <span className="xray-badge">
                                          多模态图片 ×{imageParts.length}
                                        </span>
                                      ) : null}
                                      <span className="xray-meta-inline">{charCount} 字符</span>
                                    </div>
                                    {imageParts.length > 0 ? (
                                      <div className="xray-wire-images">
                                        {imageParts.map((part, imgIdx) => {
                                          const meta = part.image_url?._meta;
                                          const src = resolveWireImageSrc(
                                            part.image_url?.url,
                                            meta,
                                          );
                                          const filename =
                                            meta?.filename ||
                                            (meta?.attachmentId
                                              ? `attachment-${meta.attachmentId.slice(0, 8)}`
                                              : `image-${imgIdx + 1}`);
                                          const detailTag = part.image_url?.detail || "auto";
                                          const dims =
                                            meta?.width && meta?.height
                                              ? `${meta.width}×${meta.height}`
                                              : "";
                                          return (
                                            <div key={imgIdx} className="xray-wire-image-item">
                                              {src ? (
                                                <button
                                                  type="button"
                                                  className="xray-wire-image-thumb"
                                                  aria-label={`预览报文图片 ${filename}`}
                                                  onClick={() =>
                                                    setLightbox({
                                                      images: [
                                                        {
                                                          id:
                                                            meta?.attachmentId || `wire-${imgIdx}`,
                                                          filename,
                                                          mime_type: meta?.mimeType || "image/png",
                                                          size_bytes: meta?.sizeBytes || 0,
                                                          width: meta?.width || 0,
                                                          height: meta?.height || 0,
                                                          url: src,
                                                        },
                                                      ],
                                                      index: 0,
                                                    })
                                                  }
                                                >
                                                  <img src={src} alt={filename} />
                                                </button>
                                              ) : (
                                                <span className="xray-wire-image-thumb is-empty">
                                                  <ImageIcon size={16} />
                                                </span>
                                              )}
                                              <div className="xray-wire-image-meta">
                                                <strong>{filename}</strong>
                                                <span>
                                                  detail={detailTag}
                                                  {dims ? ` · ${dims}` : ""}
                                                  {meta?.sizeBytes
                                                    ? ` · ${formatBytes(meta.sizeBytes)}`
                                                    : ""}
                                                </span>
                                                <code>{part.image_url?.url || ""}</code>
                                              </div>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    ) : null}
                                    {msgText || imageParts.length === 0 ? (
                                      <pre>{msgText || "（空字符串）"}</pre>
                                    ) : null}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}

                  {group.responses.map((resp) => {
                    const thinking =
                      typeof resp.data.thinking === "string" ? resp.data.thinking : "";
                    const content = typeof resp.data.content === "string" ? resp.data.content : "";
                    const toolCalls = Array.isArray(resp.data.toolCalls) ? resp.data.toolCalls : [];
                    const finishReason =
                      typeof resp.data.finishReason === "string" ? resp.data.finishReason : "";
                    const errText = typeof resp.data.error === "string" ? resp.data.error : "";
                    const usage = (resp.data.usage ?? null) as {
                      promptTokens?: number;
                      completionTokens?: number;
                      estimatedCompletionTokens?: number;
                    } | null;

                    return (
                      <div className="xray-wire-pane is-response" key={resp.seq}>
                        <div className="xray-wire-pane-title">
                          <span>← 网关响应（Seq #{resp.seq}）</span>
                          {resp.source ? <XRaySourceBadge source={resp.source} compact /> : null}
                          {typeof resp.data.status === "number" ? (
                            <span
                              className={
                                "xray-badge " + (resp.data.ok === false ? "is-danger" : "is-ok")
                              }
                            >
                              HTTP {resp.data.status}
                            </span>
                          ) : null}
                          {finishReason ? (
                            <span className="xray-badge">finish_reason={finishReason}</span>
                          ) : null}
                          {typeof resp.data.sseChunkCount === "number" ? (
                            <span className="xray-meta-inline">
                              SSE {resp.data.sseChunkCount} chunks
                            </span>
                          ) : null}
                          {usage ? (
                            <span className="xray-meta-inline">
                              usage: in={usage.promptTokens ?? "N/A"} / out=
                              {usage.completionTokens ?? "N/A"}
                              {usage.estimatedCompletionTokens !== undefined
                                ? ` (est out ~${usage.estimatedCompletionTokens})`
                                : ""}
                            </span>
                          ) : null}
                        </div>

                        {resp.deferred ? (
                          <div className="xray-deferred-banner">
                            <span>本轮响应体较大（{formatBytes(resp.payloadBytes)}）。</span>
                            <button
                              type="button"
                              className="xray-mini-btn is-primary"
                              disabled={Boolean(loadingSeqs[resp.seq])}
                              onClick={() => onLoadFullEvent(resp.seq)}
                            >
                              加载 100% 原始响应体
                            </button>
                          </div>
                        ) : (
                          <>
                            {errText ? (
                              <div className="xray-code-block is-error">
                                <div className="xray-code-head">
                                  <span>错误详情</span>
                                </div>
                                <pre>{errText}</pre>
                              </div>
                            ) : null}
                            {thinking ? (
                              <div className="xray-code-block is-thinking">
                                <div className="xray-code-head">
                                  <span>
                                    Thinking / reasoning_content（{thinking.length} 字符）
                                  </span>
                                  <CopyRawButton text={thinking} />
                                </div>
                                <pre>{thinking}</pre>
                              </div>
                            ) : null}
                            {content ? (
                              <div className="xray-code-block">
                                <div className="xray-code-head">
                                  <span>Content 正文（{content.length} 字符）</span>
                                  <CopyRawButton text={content} />
                                </div>
                                <pre>{content}</pre>
                              </div>
                            ) : null}
                            {toolCalls.length > 0 ? (
                              <div className="xray-code-block is-tool">
                                <div className="xray-code-head">
                                  <span>tool_calls（{toolCalls.length} 个调用指令）</span>
                                  <CopyRawButton text={JSON.stringify(toolCalls, null, 2)} />
                                </div>
                                <pre>{JSON.stringify(toolCalls, null, 2)}</pre>
                              </div>
                            ) : null}
                            {!errText && !thinking && !content && toolCalls.length === 0 ? (
                              <div className="xray-code-block">
                                <pre>{JSON.stringify(resp.data, null, 2)}</pre>
                              </div>
                            ) : null}
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </section>
          );
        })
      )}
      {lightbox ? (
        <ChatImageLightbox
          images={lightbox.images}
          activeIndex={lightbox.index}
          onClose={() => setLightbox(null)}
          onNavigate={(nextIndex) =>
            setLightbox((prev) => (prev ? { ...prev, index: nextIndex } : null))
          }
        />
      ) : null}
    </div>
  );
}
