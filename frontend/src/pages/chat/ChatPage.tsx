import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  Calendar,
  Clock,
  FilePlus2,
  FolderGit2,
  GitBranchPlus,
  MoreHorizontal,
  Plus,
  SearchCode,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  streamAgentTurn,
  useAgentContextMeta,
  useAgentSkills,
  useChatSession,
  useChatSessions,
  useCreateChatSession,
  useDeleteChatSession,
  useRenameChatSession,
  type AgentSkillSummary,
  type ChatActionCard,
  type ChatMention,
  type ChatMessage,
  type ChatStep,
  type ChatTurnUsage,
} from "../../api/chat.ts";
import { ApiClientError } from "../../api/client.ts";
import { useLocalSettings } from "../../api/local.ts";
import type { ChatHandoffState } from "../../lib/agent-handoff.ts";
import {
  clearChatDraft,
  EMPTY_CHAT_DRAFT,
  ensureChatTab,
  hasDraftContent,
  NEW_CHAT_DRAFT_KEY,
  removeChatTab,
  replaceChatTab,
  setChatDraft,
  useChatWorkspaceState,
} from "../../lib/chat-draft-store.ts";
import { buildContextUsageSnapshot } from "../../lib/context-usage.ts";
import { WorkbenchFrame } from "../workbench/WorkbenchPage.tsx";
import { ChatActionCardView } from "./ChatActionCard.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import {
  ChatContextUsageCard,
  ContextUsageReportModal,
  ContextUsageTrigger,
} from "./ChatContextUsage.tsx";
import { ChatMarkdown, CopyMessageButton } from "./ChatMarkdown.tsx";
import { ChatStepTimeline } from "./ChatStepTimeline.tsx";
import { AgentXRayDrawer } from "./xray/AgentXRayDrawer.tsx";

const XRAY_OPEN_STORAGE_KEY = "cwm.chat.xray.open";

function readInitialXRayOpen(): boolean {
  try {
    return window.localStorage?.getItem(XRAY_OPEN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

const STARTER_PROMPTS: Array<{
  icon: typeof FilePlus2;
  title: string;
  desc: string;
  prompt: string;
  skillId?: string;
}> = [
  {
    icon: FilePlus2,
    title: "创建需求",
    desc: "自然语言描述目标与验收项，自动整理需求卡片",
    prompt:
      "帮我新建一个需求，编号 #35001，标题「订单限流策略」，验收项：支持动态调整限流阈值、触发限流时返回清晰提示",
  },
  {
    icon: FolderGit2,
    title: "需求生成 Workspace",
    desc: "根据已有需求自动生成本机或虚拟 Workspace",
    prompt: "帮我查看当前需求列表，并为其中一个需求生成本地 Workspace",
  },
  {
    icon: Calendar,
    title: "需求排期",
    desc: "自动预览版本号顺延变化，确认后安排发布日期",
    prompt: "帮我查一下当前待排期的需求，并预览安排到下周五的版本号变化",
  },
  {
    icon: SearchCode,
    title: "全链路代码检索",
    desc: "跨本机仓库追踪业务流转、接口契约与源码坐标",
    prompt: "帮我检索并梳理预包装商品在 ERP 系统中不同模块间的全链路流程",
    skillId: "code-search",
  },
  {
    icon: GitBranchPlus,
    title: "添加仓库",
    desc: "校验 HTTPS / SSH 仓库地址，可选登记后克隆到本机",
    prompt: "帮我查看当前已登记的仓库列表",
  },
];

type LiveDraft = {
  userContent: string;
  userMentions: ChatMention[];
  assistantContent: string;
  steps: ChatStep[];
  pendingProposals: Array<{
    intent: ChatActionCard["intent"];
    title: string;
    payload: Record<string, unknown>;
    preview: Record<string, unknown>;
  }>;
  error: string;
};

export function ChatPage() {
  const { id: paramId = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const localSettings = useLocalSettings();
  const contextMeta = useAgentContextMeta(paramId);
  const skillsQuery = useAgentSkills();
  const sessionsQuery = useChatSessions();
  const sessionQuery = useChatSession(paramId);
  const createSession = useCreateChatSession();
  const renameSession = useRenameChatSession();
  const deleteSession = useDeleteChatSession();

  const workspaceState = useChatWorkspaceState();
  const draftKey = paramId || NEW_CHAT_DRAFT_KEY;
  const activeDraft = workspaceState.drafts[draftKey] ?? EMPTY_CHAT_DRAFT;
  const openTabs = workspaceState.openTabs;
  const input = activeDraft.input;
  const mentions = activeDraft.mentions;
  const selectedSkill: AgentSkillSummary | null = useMemo(() => {
    if (!activeDraft.skillId) return null;
    return (skillsQuery.data?.items ?? []).find((item) => item.id === activeDraft.skillId) ?? null;
  }, [activeDraft.skillId, skillsQuery.data]);
  const [streaming, setStreaming] = useState(false);
  const [live, setLive] = useState<LiveDraft | null>(null);
  const [liveSkillJob, setLiveSkillJob] = useState<{
    jobId: string;
    skillId: string;
    longRunning: boolean;
  } | null>(null);
  const [liveUsage, setLiveUsage] = useState<ChatTurnUsage | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [xrayOpen, setXrayOpen] = useState<boolean>(readInitialXRayOpen);
  const [selectedXRayRunId, setSelectedXRayRunId] = useState("");
  const [liveXRayRunId, setLiveXRayRunId] = useState("");
  const [focusXRayMessageId, setFocusXRayMessageId] = useState("");

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  function setInput(next: string) {
    setChatDraft(draftKey, (prev) => ({ ...prev, input: next }));
  }

  function setMentions(next: ChatMention[]) {
    setChatDraft(draftKey, (prev) => ({ ...prev, mentions: next }));
  }

  function setSelectedSkill(skill: AgentSkillSummary | null) {
    setChatDraft(draftKey, (prev) => ({ ...prev, skillId: skill?.id || "" }));
  }

  useEffect(() => {
    if (paramId) {
      ensureChatTab(paramId);
    }
  }, [paramId]);

  useEffect(() => {
    setHistoryOpen(false);
    setMenuOpen(false);
    setRenaming(false);
    setLiveUsage(null);
    setSelectedXRayRunId("");
    setFocusXRayMessageId("");
  }, [paramId, location.key]);

  function updateXRayOpen(next: boolean) {
    setXrayOpen(next);
    try {
      window.localStorage?.setItem(XRAY_OPEN_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }

  useEffect(() => {
    const handoff = location.state as ChatHandoffState | null;
    if (
      !handoff ||
      (!handoff.prefillSkillId && !handoff.prefillMentions?.length && !handoff.prefillInput)
    ) {
      return;
    }
    const nextMentions = handoff.prefillMentions?.length
      ? handoff.prefillMentions.filter((item, idx, arr) => {
          const key = `${item.type}:${item.id}`;
          return arr.findIndex((other) => `${other.type}:${other.id}` === key) === idx;
        })
      : null;
    setChatDraft(draftKey, (prev) => ({
      input: handoff.prefillInput !== undefined ? handoff.prefillInput : prev.input,
      mentions: nextMentions ?? prev.mentions,
      skillId: handoff.prefillSkillId || prev.skillId,
    }));
    navigate(location.pathname, { replace: true, state: null });
  }, [draftKey, location.pathname, location.state, navigate]);

  useEffect(() => {
    if (!contextOpen || reportOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [contextOpen, reportOpen]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [
    sessionQuery.data?.messages.length,
    live?.assistantContent,
    live?.steps.length,
    live?.pendingProposals.length,
  ]);

  const allSessions = sessionsQuery.data?.items ?? [];
  const activeSession = sessionQuery.data;
  const messages: ChatMessage[] = paramId ? (activeSession?.messages ?? []) : [];
  const aiConfigured = Boolean(
    localSettings.data?.ai?.baseUrl &&
    localSettings.data?.ai?.model &&
    localSettings.data?.ai?.apiKeySet,
  );
  const contextSnapshot = useMemo(
    () =>
      buildContextUsageSnapshot({
        meta: contextMeta.data,
        fallbackModel: localSettings.data?.ai?.model || "",
        messages,
        live,
        draftInput: input,
        draftMentions: mentions,
        liveUsage,
      }),
    [contextMeta.data, localSettings.data?.ai?.model, messages, live, input, mentions, liveUsage],
  );

  function closeTab(tabId: string) {
    const remainingPersisted = openTabs.filter((id) => id !== tabId && id !== NEW_CHAT_DRAFT_KEY);
    removeChatTab(tabId);
    if (tabId === NEW_CHAT_DRAFT_KEY) {
      if (!paramId && remainingPersisted.length > 0) {
        navigate(`/chat/${remainingPersisted[remainingPersisted.length - 1]}`, { replace: true });
      }
      return;
    }
    if (tabId === paramId) {
      const fallback = remainingPersisted[remainingPersisted.length - 1];
      navigate(fallback ? `/chat/${fallback}` : "/chat", { replace: true });
    }
  }

  async function handleSend(
    overrideText?: string,
    options?: {
      preserveMentions?: boolean;
      skillId?: string | null;
      skill?: AgentSkillSummary | null;
    },
  ) {
    const rawContent = (overrideText ?? input).trim();
    const activeSkillId =
      options && ("skillId" in options || "skill" in options)
        ? (options.skillId ?? options.skill?.id ?? "")
        : overrideText !== undefined
          ? ""
          : (selectedSkill?.id ?? "");
    if ((!rawContent && !activeSkillId) || streaming) return;
    const content = activeSkillId
      ? rawContent.startsWith(`/${activeSkillId}`)
        ? rawContent
        : rawContent
          ? `/${activeSkillId} ${rawContent}`
          : `/${activeSkillId}`
      : rawContent;
    const currentMentions =
      overrideText !== undefined && !options?.preserveMentions ? [] : mentions;
    clearChatDraft(draftKey);
    setLiveSkillJob(null);
    setStreaming(true);
    setLive({
      userContent: content,
      userMentions: currentMentions,
      assistantContent: "",
      steps: [],
      pendingProposals: [],
      error: "",
    });

    const controller = new AbortController();
    abortRef.current = controller;

    let sessionId = paramId;
    try {
      if (!sessionId) {
        const created = await createSession.mutateAsync("新对话");
        sessionId = created.id;
        replaceChatTab(NEW_CHAT_DRAFT_KEY, created.id);
        navigate(`/chat/${created.id}`, { replace: true });
      }

      await streamAgentTurn(
        sessionId,
        {
          content,
          mentions: currentMentions,
          ...(activeSkillId ? { skill: { id: activeSkillId } } : {}),
        },
        {
          onTitleUpdated: () => {
            void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
          },
          onXRayRun: (runId) => {
            setLiveXRayRunId(runId);
            setSelectedXRayRunId(runId);
            setFocusXRayMessageId("");
          },
          onSkillJob: (job) => {
            setLiveSkillJob(job);
          },
          onStepStart: (step) => {
            setLive((prev) => (prev ? { ...prev, steps: [...prev.steps, step] } : prev));
          },
          onStepUpdate: (step) => {
            setLive((prev) =>
              prev
                ? {
                    ...prev,
                    steps: prev.steps.map((item) => (item.id === step.id ? step : item)),
                  }
                : prev,
            );
          },
          onStepDone: (step) => {
            setLive((prev) =>
              prev
                ? {
                    ...prev,
                    steps: prev.steps.map((item) => (item.id === step.id ? step : item)),
                  }
                : prev,
            );
          },
          onTextDelta: (delta) => {
            setLive((prev) =>
              prev ? { ...prev, assistantContent: prev.assistantContent + delta } : prev,
            );
          },
          onActionCard: (proposal) => {
            setLive((prev) =>
              prev ? { ...prev, pendingProposals: [...prev.pendingProposals, proposal] } : prev,
            );
          },
          onUsage: (usage) => {
            setLiveUsage(usage);
          },
          onPersisted: () => {
            void queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
            void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
            void queryClient.invalidateQueries({ queryKey: ["agent-context-meta", sessionId] });
            void queryClient.invalidateQueries({ queryKey: ["agent-xray-runs"] });
            void queryClient.invalidateQueries({ queryKey: ["agent-xray-run"] });
          },
          onError: (message) => {
            setLive((prev) => (prev ? { ...prev, error: message } : prev));
          },
        },
        controller.signal,
      );
      await queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
      await queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
      setLive(null);
    } catch (failure) {
      if (controller.signal.aborted) {
        await queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
        setLive(null);
      } else {
        const message =
          failure instanceof ApiClientError
            ? failure.message
            : failure instanceof Error
              ? failure.message
              : "发送消息失败";
        setLive((prev) => (prev ? { ...prev, error: message } : null));
      }
    } finally {
      abortRef.current = null;
      setLiveSkillJob(null);
      setStreaming(false);
    }
  }

  function handleStop() {
    abortRef.current?.abort();
  }

  function startNewTab() {
    setLive(null);
    setLiveSkillJob(null);
    navigate("/chat");
  }

  const hasNewDraft = hasDraftContent(workspaceState.drafts[NEW_CHAT_DRAFT_KEY]);
  const tabItems = openTabs
    .filter((id) => id !== NEW_CHAT_DRAFT_KEY)
    .map((id) => {
      const summary = allSessions.find((item) => item.id === id);
      if (summary) return summary;
      if (activeSession && activeSession.id === id) return activeSession;
      return {
        id,
        title: "对话",
        pinned: false,
        last_message_at: null,
        created_at: "",
        updated_at: "",
      };
    })
    .filter((item, idx, arr) => arr.findIndex((other) => other.id === item.id) === idx);
  const showNewDraftTab = !paramId || hasNewDraft;

  return (
    <WorkbenchFrame>
      <section className="chat-page">
        <header className="chat-topbar">
          <div className="chat-tabs" role="tablist" aria-label="已打开的对话">
            {tabItems.map((tab) => {
              const isActive = tab.id === paramId;
              return (
                <div
                  key={tab.id}
                  className={"chat-tab" + (isActive ? " active" : "")}
                  role="tab"
                  aria-selected={isActive}
                >
                  <button
                    type="button"
                    className="chat-tab-trigger"
                    title={tab.title}
                    onClick={() => navigate(`/chat/${tab.id}`)}
                  >
                    <span>{tab.title}</span>
                  </button>
                  {tabItems.length > 1 || hasNewDraft ? (
                    <button
                      type="button"
                      className="chat-tab-close"
                      aria-label={"关闭标签 " + tab.title}
                      onClick={() => closeTab(tab.id)}
                    >
                      <X size={12} />
                    </button>
                  ) : null}
                </div>
              );
            })}
            {showNewDraftTab ? (
              <div
                className={
                  "chat-tab" + (!paramId ? " active" : "") + (hasNewDraft ? " has-draft" : "")
                }
                role="tab"
                aria-selected={!paramId}
              >
                <button
                  type="button"
                  className="chat-tab-trigger"
                  title={hasNewDraft ? "新对话（含未发送内容）" : "新对话"}
                  onClick={() => navigate("/chat")}
                >
                  <span>新对话</span>
                  {hasNewDraft ? (
                    <i className="chat-tab-draft-dot" aria-label="未发送草稿" />
                  ) : null}
                </button>
                {hasNewDraft ? (
                  <button
                    type="button"
                    className="chat-tab-close"
                    aria-label="关闭标签 新对话"
                    title="清空未发送的新对话草稿"
                    onClick={() => closeTab(NEW_CHAT_DRAFT_KEY)}
                  >
                    <X size={12} />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="chat-topbar-actions">
            <button
              type="button"
              className={"chat-xray-toggle" + (xrayOpen ? " is-open" : "")}
              aria-label="打开或关闭 Agent 全量透视台"
              aria-pressed={xrayOpen}
              title="Agent 全量透视台（0 隐藏 · 0 过滤）"
              onClick={() => updateXRayOpen(!xrayOpen)}
            >
              <Activity size={14} />
              <span>透视台</span>
            </button>
            <button
              type="button"
              className="chat-icon-btn"
              aria-label="新标签对话"
              title="新建对话"
              onClick={startNewTab}
            >
              <Plus size={15} />
            </button>
            <div className="chat-popover-anchor">
              <button
                type="button"
                className="chat-icon-btn"
                aria-label="最近对话"
                title="最近对话"
                aria-expanded={historyOpen}
                onClick={() => {
                  setMenuOpen(false);
                  setHistoryOpen((v) => !v);
                }}
              >
                <Clock size={15} />
              </button>
              {historyOpen ? (
                <div className="chat-dropdown" role="menu">
                  <div className="chat-dropdown-title">最近对话</div>
                  {allSessions.length ? (
                    allSessions.slice(0, 12).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        className={item.id === paramId ? "active" : undefined}
                        onClick={() => {
                          setHistoryOpen(false);
                          navigate(`/chat/${item.id}`);
                        }}
                      >
                        <span>{item.title}</span>
                      </button>
                    ))
                  ) : (
                    <p className="chat-dropdown-empty">暂无历史对话</p>
                  )}
                </div>
              ) : null}
            </div>
            {paramId ? (
              <div className="chat-popover-anchor">
                <button
                  type="button"
                  className="chat-icon-btn"
                  aria-label="更多操作"
                  title="更多操作"
                  aria-expanded={menuOpen}
                  onClick={() => {
                    setHistoryOpen(false);
                    setMenuOpen((v) => !v);
                  }}
                >
                  <MoreHorizontal size={15} />
                </button>
                {menuOpen ? (
                  <div className="chat-dropdown" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        setRenameValue(activeSession?.title || "");
                        setRenaming(true);
                      }}
                    >
                      重命名对话
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="is-danger"
                      onClick={() => {
                        setMenuOpen(false);
                        deleteSession.mutate(paramId, {
                          onSuccess: () => closeTab(paramId),
                        });
                      }}
                    >
                      <Trash2 size={13} />
                      <span>删除当前对话</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </header>

        {renaming && paramId ? (
          <form
            className="chat-rename-bar"
            onSubmit={(event) => {
              event.preventDefault();
              const title = renameValue.trim();
              setRenaming(false);
              if (title) renameSession.mutate({ id: paramId, title });
            }}
          >
            <input
              aria-label="修改对话标题"
              value={renameValue}
              autoFocus
              onChange={(event) => setRenameValue(event.target.value)}
            />
            <button type="button" onClick={() => setRenaming(false)}>
              取消
            </button>
            <button type="submit" className="primary">
              保存
            </button>
          </form>
        ) : null}

        {localSettings.data && !aiConfigured ? (
          <div className="chat-setup-banner" role="status">
            <AlertTriangle size={15} />
            <span>尚未配置本机 AI 模型与密钥，配置后即可开启对话意图识别。</span>
            <Link to="/settings">前往设置配置 →</Link>
          </div>
        ) : null}

        <div className="chat-workspace-split">
          <div className="chat-main-pane">
            <div className="chat-scroll" ref={scrollRef}>
              <div className="chat-stream">
                {messages.length === 0 && !live ? (
                  <div className="chat-welcome">
                    <div className="chat-welcome-badge">
                      <Sparkles size={15} />
                      <span>Code Workspace Agent</span>
                    </div>
                    <h1>用对话驱动需求、工作台与发布排期</h1>
                    <p>
                      描述你的研发任务或输入 <code>@</code>{" "}
                      引用已有实体。查询自动完成，写操作会先给出可编辑确认卡片，确认后再落库或挂载本机目录。
                    </p>
                    <div className="chat-starter-grid">
                      {STARTER_PROMPTS.map((item) => {
                        const StarterIcon = item.icon;
                        return (
                          <button
                            key={item.title}
                            type="button"
                            className="chat-starter-card"
                            onClick={() => {
                              setChatDraft(draftKey, (prev) => ({
                                ...prev,
                                input: item.prompt,
                                skillId: item.skillId || prev.skillId,
                              }));
                            }}
                          >
                            <div className="chat-starter-head">
                              <StarterIcon size={15} />
                              <strong>{item.title}</strong>
                            </div>
                            <span>{item.desc}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {messages.map((msg) => (
                  <div key={msg.id} className={`chat-turn is-${msg.role}`}>
                    {msg.role === "user" ? (
                      <div className="chat-user-bubble">
                        {msg.mentions?.length ? (
                          <div className="chat-user-mentions">
                            {msg.mentions.map((item) => (
                              <span
                                className="chat-mention-tag-inline"
                                key={`${item.type}-${item.id}`}
                              >
                                @{item.label}
                              </span>
                            ))}
                          </div>
                        ) : null}
                        <p>{msg.content_md}</p>
                      </div>
                    ) : (
                      <div className="chat-assistant-block">
                        <ChatStepTimeline steps={msg.steps || []} />
                        {msg.content_md ? (
                          <>
                            <ChatMarkdown content={msg.content_md} />
                            <div className="chat-msg-actions">
                              <CopyMessageButton content={msg.content_md} />
                              <button
                                type="button"
                                className="chat-msg-xray-btn"
                                aria-label="透视该条回复的完整运行档案"
                                onClick={() => {
                                  setSelectedXRayRunId("");
                                  setFocusXRayMessageId(msg.id);
                                  updateXRayOpen(true);
                                }}
                              >
                                <Activity size={12} />
                                <span>透视</span>
                              </button>
                            </div>
                          </>
                        ) : null}
                        {msg.error_message ? (
                          <p className="chat-turn-error" role="alert">
                            {msg.error_message}
                          </p>
                        ) : null}
                        {(msg.action_cards ?? []).map((card) => (
                          <ChatActionCardView key={card.id} card={card} />
                        ))}
                      </div>
                    )}
                  </div>
                ))}

                {live ? (
                  <>
                    <div className="chat-turn is-user">
                      <div className="chat-user-bubble">
                        {live.userMentions.length ? (
                          <div className="chat-user-mentions">
                            {live.userMentions.map((item) => (
                              <span
                                className="chat-mention-tag-inline"
                                key={`${item.type}-${item.id}`}
                              >
                                @{item.label}
                              </span>
                            ))}
                          </div>
                        ) : null}
                        <p>{live.userContent}</p>
                      </div>
                    </div>
                    <div className="chat-turn is-assistant">
                      <div className="chat-assistant-block">
                        <ChatStepTimeline steps={live.steps} streaming={streaming} />
                        {liveSkillJob?.longRunning ? (
                          <p className="chat-skill-job-note" role="status">
                            正在后台执行 <code>/{liveSkillJob.skillId}</code>
                            （长耗时独立任务，切换页面不会中断，完成后结果会自动落库）
                          </p>
                        ) : null}
                        {live.assistantContent ? (
                          <ChatMarkdown content={live.assistantContent} />
                        ) : !live.steps.length && !live.error ? (
                          <p className="chat-thinking-placeholder">正在思考…</p>
                        ) : null}
                        {live.pendingProposals.map((proposal, idx) => (
                          <div key={idx} className="chat-action-card is-pending is-preview-live">
                            <header className="chat-action-card-header">
                              <strong>{proposal.title}</strong>
                              <span className="chat-action-status is-pending">
                                {proposal.intent === "task_plan" ? "任务计划生成中…" : "生成中…"}
                              </span>
                            </header>
                          </div>
                        ))}
                        {live.error ? (
                          <p className="chat-turn-error" role="alert">
                            {live.error}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </>
                ) : null}
              </div>
            </div>

            <footer className="chat-footer">
              <ChatComposer
                value={input}
                mentions={mentions}
                selectedSkill={selectedSkill}
                streaming={streaming}
                disabled={createSession.isPending}
                contextTrigger={
                  <ContextUsageTrigger
                    snapshot={contextSnapshot}
                    open={contextOpen}
                    onToggle={() => setContextOpen((v) => !v)}
                  />
                }
                contextPopover={
                  contextOpen ? (
                    <ChatContextUsageCard
                      snapshot={contextSnapshot}
                      onCollapse={() => setContextOpen(false)}
                      onOpenReport={() => setReportOpen(true)}
                    />
                  ) : null
                }
                onDismissContext={
                  contextOpen && !reportOpen ? () => setContextOpen(false) : undefined
                }
                onChange={setInput}
                onMentionsChange={setMentions}
                onSkillChange={setSelectedSkill}
                onQuickAction={({ text, skillId, skill }) =>
                  void handleSend(text, { preserveMentions: true, skillId, skill })
                }
                onSend={() => void handleSend()}
                onStop={handleStop}
              />
            </footer>
          </div>
          <AgentXRayDrawer
            open={xrayOpen}
            sessionId={paramId}
            selectedRunId={selectedXRayRunId}
            liveRunId={liveXRayRunId}
            focusMessageId={focusXRayMessageId}
            onSelectRunId={(runId) => {
              setFocusXRayMessageId("");
              setSelectedXRayRunId(runId);
            }}
            onClose={() => updateXRayOpen(false)}
          />
        </div>
        <ContextUsageReportModal
          open={reportOpen}
          snapshot={contextSnapshot}
          onClose={() => setReportOpen(false)}
        />
      </section>
    </WorkbenchFrame>
  );
}
