import {
  ArrowUpCircle,
  ChevronDown,
  ChevronRight,
  FileText,
  GitBranch,
  LayoutGrid,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Search,
  Settings,
  SquarePen,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { useChatSessions, useDeleteChatSession, useRenameChatSession } from "../api/chat.ts";
import { useReleases, useRepositories, useRequirements, useWorkspaces } from "../api/hooks.ts";
import { isUpdateJobActive, useLocalSettings, useSystemUpdateStatus } from "../api/local.ts";
import type { Release, WorkspaceDefinition } from "../api/types.ts";
import {
  hasDraftContent,
  NEW_CHAT_DRAFT_KEY,
  removeChatTab,
  useChatWorkspaceState,
} from "../lib/chat-draft-store.ts";
import {
  SessionRunningBadge,
  SessionRunningSpinner,
  useRunningChatSessions,
} from "./SessionRunningIndicator.tsx";
import { SystemUpdateDialog } from "./SystemUpdateDialog.tsx";
import { ToastViewport } from "./Ui.tsx";

const SIDEBAR_STORAGE_KEY = "cwm.sidebar.collapsed";

function archivedRequirementIds(releases: Release[] | undefined) {
  return new Set(
    (releases ?? [])
      .filter((release) => release.archived_at)
      .flatMap((release) => release.requirement_ids ?? []),
  );
}

function isOpenWorkspace(item: WorkspaceDefinition, archivedRequirements: Set<string>) {
  return (
    !item.archived_at && !(item.requirement_id && archivedRequirements.has(item.requirement_id))
  );
}

function initialCollapsed() {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function AppShell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const workspaces = useWorkspaces(100);
  const requirements = useRequirements(100);
  const repositories = useRepositories(100);
  const releases = useReleases(100);
  const localSettings = useLocalSettings();
  const updateStatus = useSystemUpdateStatus();

  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [chatsExpanded, setChatsExpanded] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [chatSearch, setChatSearch] = useState("");
  const [editingId, setEditingId] = useState("");
  const [editingTitle, setEditingTitle] = useState("");

  const chatSessions = useChatSessions(chatSearch);
  const renameSession = useRenameChatSession();
  const deleteSession = useDeleteChatSession();
  const chatWorkspace = useChatWorkspaceState();
  const { runningIds } = useRunningChatSessions();
  const hasNewChatDraft = hasDraftContent(chatWorkspace.drafts[NEW_CHAT_DRAFT_KEY]);
  const hasAnyRunningSession = runningIds.size > 0;

  const archivedRequirements = archivedRequirementIds(releases.data?.items);
  const openWorkspaceCount = (workspaces.data?.items ?? []).filter((item) =>
    isOpenWorkspace(item, archivedRequirements),
  ).length;
  const openRequirementCount = (requirements.data?.items ?? []).filter(
    (item) => !archivedRequirements.has(item.id) && !item.cancelled_at,
  ).length;
  const openReleaseCount = (releases.data?.items ?? []).filter((item) => !item.archived_at).length;

  const onWorkbench = location.pathname.startsWith("/workspaces");
  const onChat = location.pathname === "/" || location.pathname.startsWith("/chat");
  const activeChatId = location.pathname.startsWith("/chat/")
    ? location.pathname.slice("/chat/".length).split("/")[0]
    : "";

  function toggleCollapsed() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore storage restrictions
      }
      return next;
    });
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleCollapsed();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  function commitRename(id: string) {
    const title = editingTitle.trim();
    setEditingId("");
    if (!title) return;
    renameSession.mutate({ id, title });
  }

  const aiReady = Boolean(localSettings.data?.ai?.model && localSettings.data?.ai?.apiKeySet);
  const sessions = chatSessions.data?.items ?? [];
  const updateData = updateStatus.data;
  const updateJobRunning = isUpdateJobActive(updateData?.job);
  const showUpdateTrigger = Boolean(updateData && (updateData.hasUpdate || updateJobRunning));
  const updateTargetLabel =
    updateData?.job && updateJobRunning
      ? `正在更新 ${updateData.job.targetTag}`
      : updateData?.latestRelease?.tagName || "";

  return (
    <div className={"app-shell sidebar-shell" + (collapsed ? " is-collapsed" : "")}>
      <header className="mobile-bar">
        <button
          type="button"
          className="sidebar-icon-btn"
          aria-label="打开导航菜单"
          onClick={() => setMobileOpen(true)}
        >
          <Menu size={18} />
        </button>
        <Link className="brand" to="/chat">
          <span className="brand-mark">CW</span>
          <span>Code Workspace</span>
        </Link>
        <div className="mobile-bar-actions">
          {showUpdateTrigger ? (
            <button
              type="button"
              className="sidebar-icon-btn sidebar-update-mobile-btn"
              aria-label={`发现新版本 ${updateTargetLabel}`}
              title={
                updateJobRunning ? updateTargetLabel : `发现新版本 ${updateTargetLabel} · 点击更新`
              }
              onClick={() => setUpdateDialogOpen(true)}
            >
              <ArrowUpCircle size={17} />
              <i className="sidebar-update-dot" aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="sidebar-icon-btn"
            aria-label="新建对话"
            onClick={() => navigate("/chat", { state: { fresh: Date.now() } })}
          >
            <SquarePen size={17} />
          </button>
        </div>
      </header>

      {mobileOpen ? (
        <div className="sidebar-mobile-backdrop" onClick={() => setMobileOpen(false)} />
      ) : null}

      <aside
        className={"app-sidebar" + (collapsed ? " collapsed" : "") + (mobileOpen ? " open" : "")}
        aria-label="Workspace navigation"
      >
        <div className="sidebar-header">
          <Link className="sidebar-brand" to="/chat" title="Code Workspace">
            <span className="brand-mark">CW</span>
            {!collapsed ? <span className="sidebar-brand-name">Code Workspace</span> : null}
          </Link>
          <button
            type="button"
            className="sidebar-icon-btn sidebar-collapse-btn"
            aria-label={collapsed ? "展开侧边栏" : "折叠侧边栏"}
            aria-expanded={!collapsed}
            title={collapsed ? "展开侧边栏 (⌘B)" : "折叠侧边栏 (⌘B)"}
            onClick={toggleCollapsed}
          >
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
          <button
            type="button"
            className="sidebar-icon-btn sidebar-mobile-close"
            aria-label="关闭导航菜单"
            onClick={() => setMobileOpen(false)}
          >
            <X size={17} />
          </button>
        </div>

        <div className="sidebar-primary-actions">
          <button
            type="button"
            className={
              "sidebar-nav-item sidebar-new-chat" + (onChat && !activeChatId ? " active" : "")
            }
            title={hasNewChatDraft ? "新对话（有未发送草稿）" : "新建对话"}
            onClick={() => navigate("/chat")}
          >
            <SquarePen size={16} />
            {!collapsed ? <span>新建对话</span> : null}
            {hasNewChatDraft ? <i className="sidebar-draft-dot" aria-label="有未发送草稿" /> : null}
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="工作台">
          <NavLink
            to="/workspaces"
            className={"sidebar-nav-item" + (onWorkbench ? " active" : "")}
            title="工作台"
          >
            <LayoutGrid size={16} />
            {!collapsed ? <span>工作台</span> : null}
            {workspaces.data ? <small>{openWorkspaceCount}</small> : null}
          </NavLink>
          <NavLink
            to="/requirements"
            className={({ isActive }) => "sidebar-nav-item" + (isActive ? " active" : "")}
            title="需求"
          >
            <FileText size={16} />
            {!collapsed ? <span>需求</span> : null}
            {requirements.data ? <small>{openRequirementCount}</small> : null}
          </NavLink>
          <NavLink
            to="/versions"
            className={({ isActive }) => "sidebar-nav-item" + (isActive ? " active" : "")}
            title="版本"
          >
            <Tag size={16} />
            {!collapsed ? <span>版本</span> : null}
            {releases.data ? <small>{openReleaseCount}</small> : null}
          </NavLink>
          <NavLink
            to="/repositories"
            className={({ isActive }) => "sidebar-nav-item" + (isActive ? " active" : "")}
            title="仓库"
          >
            <GitBranch size={16} />
            {!collapsed ? <span>仓库</span> : null}
            {repositories.data ? <small>{repositories.data.total}</small> : null}
          </NavLink>
        </nav>

        {!collapsed ? (
          <section className="sidebar-chats" aria-label="历史对话">
            <div className="sidebar-section-header">
              <button
                type="button"
                className="sidebar-section-toggle"
                aria-expanded={chatsExpanded}
                onClick={() => setChatsExpanded((value) => !value)}
              >
                {chatsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>历史对话</span>
              </button>
              <button
                type="button"
                className="sidebar-icon-btn"
                aria-label="搜索对话"
                title="搜索对话"
                onClick={() => {
                  setChatsExpanded(true);
                  setSearchOpen((value) => {
                    if (value) setChatSearch("");
                    return !value;
                  });
                }}
              >
                <Search size={14} />
              </button>
            </div>
            {chatsExpanded && searchOpen ? (
              <div className="sidebar-chat-search">
                <input
                  aria-label="搜索历史对话"
                  placeholder="搜索历史对话…"
                  value={chatSearch}
                  autoFocus
                  onChange={(event) => setChatSearch(event.target.value)}
                />
              </div>
            ) : null}
            {chatsExpanded ? (
              <div className="sidebar-chat-list">
                {sessions.length ? (
                  sessions.map((session) => {
                    const isActive = activeChatId === session.id;
                    const isRunning = runningIds.has(session.id);
                    if (editingId === session.id) {
                      return (
                        <form
                          key={session.id}
                          className="sidebar-chat-rename"
                          onSubmit={(event) => {
                            event.preventDefault();
                            commitRename(session.id);
                          }}
                        >
                          <input
                            aria-label="重命名对话"
                            value={editingTitle}
                            autoFocus
                            onChange={(event) => setEditingTitle(event.target.value)}
                            onBlur={() => commitRename(session.id)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") setEditingId("");
                            }}
                          />
                        </form>
                      );
                    }
                    return (
                      <div
                        key={session.id}
                        className={
                          "sidebar-chat-row" +
                          (isActive ? " active" : "") +
                          (isRunning ? " is-running" : "")
                        }
                        data-running={isRunning ? "true" : undefined}
                      >
                        <Link
                          className="sidebar-chat-link"
                          to={`/chat/${session.id}`}
                          title={isRunning ? `${session.title}（进行中）` : session.title}
                        >
                          {isRunning ? <SessionRunningSpinner size={13} /> : null}
                          <span>{session.title}</span>
                        </Link>
                        {isRunning ? <SessionRunningBadge /> : null}
                        <div className="sidebar-chat-actions">
                          <button
                            type="button"
                            aria-label={"重命名 " + session.title}
                            title="重命名"
                            onClick={() => {
                              setEditingId(session.id);
                              setEditingTitle(session.title);
                            }}
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            aria-label={"删除 " + session.title}
                            title="删除"
                            onClick={() => {
                              deleteSession.mutate(session.id, {
                                onSuccess: () => {
                                  removeChatTab(session.id);
                                  if (isActive) navigate("/chat", { replace: true });
                                },
                              });
                            }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="sidebar-chat-empty">
                    {chatSearch.trim() ? "没有匹配的对话" : "还没有对话记录"}
                  </p>
                )}
              </div>
            ) : null}
          </section>
        ) : (
          <div className="sidebar-collapsed-spacer">
            <Link
              to="/chat"
              className={"sidebar-nav-item" + (onChat ? " active" : "")}
              title={hasAnyRunningSession ? "历史对话（有会话进行中）" : "历史对话"}
              aria-label={hasAnyRunningSession ? "历史对话（有会话进行中）" : "历史对话"}
            >
              <MessageSquare size={16} />
              {hasAnyRunningSession ? (
                <i className="sidebar-running-dot" aria-hidden="true" />
              ) : null}
            </Link>
          </div>
        )}

        <div className="sidebar-footer">
          {showUpdateTrigger ? (
            <button
              type="button"
              className="sidebar-nav-item sidebar-update-trigger"
              aria-label={
                updateJobRunning
                  ? updateTargetLabel
                  : `发现新版本 ${updateTargetLabel}，点击自动安装并重启`
              }
              title={
                updateJobRunning
                  ? updateTargetLabel
                  : `发现新版本 ${updateTargetLabel} · 点击自动安装并重启`
              }
              onClick={() => setUpdateDialogOpen(true)}
            >
              <ArrowUpCircle size={16} />
              {!collapsed ? (
                <>
                  <span>{updateJobRunning ? "正在更新" : "发现新版本"}</span>
                  <span className="sidebar-update-pill">
                    {updateJobRunning ? updateData?.job?.targetTag || "进行中" : updateTargetLabel}
                  </span>
                </>
              ) : (
                <i className="sidebar-update-dot" aria-hidden="true" />
              )}
            </button>
          ) : null}
          <NavLink
            to="/settings"
            className={({ isActive }) =>
              "sidebar-nav-item sidebar-settings-link" + (isActive ? " active" : "")
            }
            title={aiReady ? `设置 · ${localSettings.data?.ai?.model}` : "设置 · 未配置 AI 模型"}
          >
            <Settings size={16} />
            {!collapsed ? (
              <>
                <span>设置</span>
                <span className={"sidebar-ai-pill" + (aiReady ? " ready" : "")}>
                  {aiReady ? localSettings.data?.ai?.model : "未配模型"}
                </span>
              </>
            ) : (
              <i className={"sidebar-ai-dot" + (aiReady ? " ready" : "")} />
            )}
          </NavLink>
        </div>
      </aside>

      <main className={"app-main" + (onChat ? " is-chat-view" : "")}>{children}</main>
      {updateData ? (
        <SystemUpdateDialog
          open={updateDialogOpen}
          status={updateData}
          onClose={() => setUpdateDialogOpen(false)}
        />
      ) : null}
      <ToastViewport />
    </div>
  );
}
