import {DeviceControl,SharedSettings,SharedMount,SettingsSymbol,useSettingsAccess} from "./SharedMode";
import { WorkspaceCommits } from "./WorkspaceCommits";
import { NewVersionDialog, VersionList, ScheduleRequirementDialog, SplitVersionDialog, PublishVersionDialog, VersionNumberingSettings, ReleaseDateField } from "./ReleasePlanning";
import { IntegrityReport, reviewLabel, uncoveredRequirementText, type ReportAnalysis } from "./IntegrityReport";
import { notify, ToastMessage } from "./notifications";
import { useEffect, useRef, useMemo, useState, type FormEvent, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, NavLink, Navigate, Route, Routes, useNavigate, useParams } from "react-router-dom";
import { api, formatTime, isSharedMode, selectedDevice } from "./api";

type RepoRef = { commitCompareBranch?: string; repositoryId?: string; alias: string; branch: string; fromBranch?: string; fromRef?: string; fromMode?: string; mode?: string; folderPath?: string; pathExists?: boolean };
type Workspace = { deviceOnline?: boolean; archivedAt?: string | null; kind?: "local" | "virtual"; id: string; slug: string; filePath: string; description: string; mtimeMs: number; requirementKey?: string | null; requirementTitle?: string | null; requirementId?: string; repositories: RepoRef[]; requirement?: Requirement | null };
type Repository = { commitCompareBranch?: string; id: string; alias: string; path: string; subpath: string; remoteUrl?: string; reviewEnabled?: number | boolean; branches?: string[]; hasUnknownBranch?: boolean; requirements?: Requirement[] };
type Acceptance = { id: string; content: string; checkedAt: string | null; checkedBy?: string };
type RequirementWorkspaceLink = { deviceOnline?: boolean; id: string; slug: string; description?: string; kind?: "local" | "virtual"; filePath?: string; repositories?: RepoRef[] };
type Requirement = { archivedAt?: string | null; versions?: Array<{ id: string; name: string; releaseDate?: string | null; publishedAt?: string | null }>; id: string; key: string; title: string; contentMd: string; updatedAt: string; workspaceId?: string; workspaceSlug?: string; workspaceKind?: "local" | "virtual"; workspace?: Workspace | null; workspaces?: RequirementWorkspaceLink[]; repositoryCount?: number; acceptanceCount?: number; repositories: Array<RepoRef & { repositoryId: string }>; acceptanceItems: Acceptance[] };
type Version = { publishedAt?: string | null; scheduleOrder?: number; archivedAt?: string | null; releaseDate?: string | null; id: string; name: string; notesMd: string; updatedAt: string; requirementCount?: number; auditResult?: string; requirements?: Requirement[]; repositories?: Repository[]; latestAudit?: { result: string; created_at: string } | null };
type Job = { id: string; state: string; logs: string[]; result?: unknown; error?: string; input?: { slug?: string } };
const JOB_DONE = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
function jobStateLabel(state: string) {
  return ({ pending: "排队中", running: "进行中", succeeded: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断" } as Record<string, string>)[state] || state;
}
type Settings = { parentFolder: string; activeParent: string; catalogFile: string; workspaceSources: string[]; restartRequired: boolean; tools: { vscode: string; cursor: string; idea: string; claude: string; codex: string; cursorCli: string; opencode: string }; paths: { database: string; reports: string; backups: string; workspaces: string } };

function query<T>(key: string[], url: string, enabled = true) {
  return useQuery({ queryKey: key, queryFn: () => api<T>(url), enabled });
}

function Icon({ name }: { name: "grid" | "file" | "tag" | "repo" | "search" | "arrow" | "plus" | "settings" }) {
  const paths = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
    file: <><path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5M9 12h6M9 16h6"/></>,
    tag: <><path d="M20 13 13 20 3 10V3h7z"/><circle cx="8" cy="8" r="1.5"/></>,
    repo: <><path d="M5 3v14M19 7v14M5 17c0-3 2-5 5-5h4c3 0 5-2 5-5"/><circle cx="5" cy="4" r="2"/><circle cx="19" cy="20" r="2"/></>,
    search: <><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></>,
    arrow: <><path d="M5 12h14M14 7l5 5-5 5"/></>,
    plus: <><path d="M12 5v14M5 12h14"/></>,
    settings: <><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1z"/></>,
  };
  return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">{paths[name]}</svg>;
}

function SoftPath({ text }: { text: string }) {
  const parts = text.split("/");
  return <code className="soft-path" title={text}>{parts.map((part, index) => <span key={index}>{index > 0 ? "/" : ""}{part}<wbr /></span>)}</code>;
}

function parentDirectory(filePath: string): string {
  const separator = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (separator < 0) return "";
  if (separator === 0 || (separator === 2 && /^[A-Za-z]:/.test(filePath))) return filePath.slice(0, separator + 1);
  return filePath.slice(0, separator);
}

function Shell({ children }: { children: ReactNode }) {
  const workspaces = query<Workspace[]>(["workspaces"], "/workspaces");
  const requirements = query<Requirement[]>(["requirements"], "/requirements");
  const versions = query<Version[]>(["versions"], "/versions");
  const repositories = query<Repository[]>(["repositories"], "/repositories");
  const nav = [
    ["/workspaces", "工作台", "grid", workspaces.data?.length],
    ["/requirements", "需求", "file", requirements.data?.length],
    ["/versions", "版本", "tag", versions.data?.length],
    ["/repositories", "仓库", "repo", repositories.data?.length],
    ["/settings", "设置", "settings", undefined],
  ] as const;
  return <div className="app-shell"><header className={"topbar"+(isSharedMode()?" shared-topbar":"")}><Link className="brand" to="/versions"><span className="brand-mark">CW</span><span>Code Workspace</span></Link><nav>{nav.map(([to, label, icon, count]) => <NavLink key={to} to={to} className={({ isActive }) => isActive ? "active" : ""}><Icon name={icon}/><span>{label}</span>{count !== undefined && <small>{count}</small>}</NavLink>)}</nav>{isSharedMode() ? <DeviceControl/> : <div className="local-pill"><i/> 本地工作台</div>}</header><main>{children}</main></div>;
}

function Empty({ title, detail }: { title: string; detail: string }) { return <div className="empty"><span>+</span><h3>{title}</h3><p>{detail}</p></div>; }
function ErrorState({ error }: { error: unknown }) { useEffect(() => { notify(error instanceof Error ? error.message : "加载失败", "error", error); }, [error]); return null; }
function Search({ value, onChange, placeholder, showShortcut = true }: { value: string; onChange: (value: string) => void; placeholder: string; showShortcut?: boolean }) { return <label className="search"><Icon name="search"/><input value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder}/>{showShortcut && <kbd>⌘ K</kbd>}</label>; }

function PathPicker({ name, defaultValue = "", placeholder, removable = false, onRemove }: { name: string; defaultValue?: string; placeholder?: string; removable?: boolean; onRemove?: () => void }) {
  const [value, setValue] = useState(defaultValue);
  const picker = useMutation({
    mutationFn: () => api<{ path: string } | undefined>("/dialogs/select-directory", {
      method: "POST",
      body: JSON.stringify({ initialPath: value || undefined }),
    }),
    onSuccess: (selection) => { if (selection?.path) setValue(selection.path); },
  });
  return <div className="path-picker-wrap"><div className="path-picker"><input name={name} value={value} onChange={(event) => setValue(event.target.value)} placeholder={placeholder}/>{removable && <button className="path-remove" type="button" onClick={onRemove} aria-label="移除路径">×</button>}<button className="path-select" type="button" onClick={() => picker.mutate()} disabled={picker.isPending}>{picker.isPending ? "选择中" : "选择目录"}</button></div>{picker.error && <small className="path-picker-error">{picker.error.message}，也可以直接输入路径</small>}</div>;
}

function WorkspaceSourcesPicker({ sources }: { sources: string[] }) {
  const [items, setItems] = useState(() => (sources.length ? sources : [""]).map((value, index) => ({ id: `${index}-${value}`, value })));
  return <div className="path-picker-list">{items.map((item) => <PathPicker key={item.id} name="workspaceSources" defaultValue={item.value} placeholder="选择目录或输入 .code-workspace 文件路径" removable={items.length > 1 || Boolean(item.value)} onRemove={() => setItems((current) => current.filter((entry) => entry.id !== item.id))}/>) }<button className="add-path" type="button" onClick={() => setItems((current) => [...current, { id: `${Date.now()}-${current.length}`, value: "" }])}><Icon name="plus"/> 添加路径</button></div>;
}

function WorkspaceList() {
  const navigate = useNavigate();
  const { data = [], isLoading, error } = query<Workspace[]>(["workspaces"], "/workspaces");
  const [search, setSearch] = useState("");
  const [jobId, setJobId] = useState("");
  const items = data;
  const filtered = useMemo(() => items.filter((item) => JSON.stringify(item).toLowerCase().includes(search.toLowerCase())), [items, search]);
  return <section className="page enter"><div className="workspace-list-heading"><CreateWorkspaceDialog onCreated={setJobId}/><Search showShortcut={false} value={search} onChange={setSearch} placeholder={isLoading ? "加载 Workspace…" : `搜索 ${data.length} 个 Workspace、需求、版本或仓库`}/></div>{error ? <ErrorState error={error}/> : isLoading ? <div className="skeleton-grid"/> : !jobId && filtered.length === 0 ? <Empty title="还没有 Workspace" detail="点击「创建 Workspace」选择仓库并生成本地目录，也可从设置导入已有 Workspace。"/> : <div className="workspace-grid">{jobId && <JobPanel variant="card" jobId={jobId} onDone={(job) => { const workspaceId = (job.result as { workspaceId?: string } | undefined)?.workspaceId; if (workspaceId) navigate("/workspaces/" + workspaceId); }}/>}{filtered.map((workspace, index) => <Link to={`/workspaces/${workspace.id}`} className="workspace-card" style={{ animationDelay: `${index * 35}ms` }} key={workspace.id}><div className="card-top workspace-card-heading"><h2 title={workspace.slug}>{workspace.slug}</h2><span className={"workspace-kind-badge " + (workspace.kind === "virtual" ? "virtual" : "local")}>{workspace.kind === "virtual" ? "虚拟" : isSharedMode() && !workspace.deviceOnline ? "本地 · 离线" : "本地"}</span></div><p className={workspace.description ? undefined : "is-empty"}>{workspace.description || "未添加说明"}</p><div className="workspace-card-badges"><span className={"workspace-requirement-badge " + (workspace.requirementId ? "linked" : "unlinked")} title={workspace.requirementId ? [workspace.requirementKey, workspace.requirementTitle].filter(Boolean).join(" · ") : "这个 Workspace 尚未关联需求"}><Icon name="file"/>{workspace.requirementId ? "已关联 · " + (workspace.requirementKey || "需求") : "未关联需求"}</span>{workspace.archivedAt && <span className="archive-label">已归档</span>}</div><footer><span>{formatTime(workspace.mtimeMs)}</span><strong>{workspace.repositories.length} 个仓库</strong></footer></Link>)}</div>}</section>;
}

const OPEN_TOOLS = [
  { id: "vscode", label: "VS Code", mark: "V" },
  { id: "cursor", label: "Cursor", mark: "C" },
  { id: "cursor-agent", label: "Cursor Agent", mark: "A" },
  { id: "idea", label: "IntelliJ IDEA", mark: "IJ" },
  { id: "codex", label: "Codex", mark: "CX" },
  { id: "claude", label: "Claude Code App", mark: "CL" },
  { id: "opencode", label: "OpenCode App", mark: "OC" },
  { id: "codex-cli", label: "Codex CLI", mark: ">_" },
  { id: "cursor-cli", label: "Cursor CLI", mark: ">_" },
  { id: "opencode-cli", label: "OpenCode CLI", mark: ">_" },
  { id: "claudecode-cli", label: "Claude Code CLI", mark: ">_" },
];

function LaunchControls({ workspace, mountIndex, compact = false }: { workspace: Workspace; mountIndex?: number; compact?: boolean }) {
  const [toolId, setToolId] = useState("vscode");
  const [expanded, setExpanded] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const target = mountIndex === undefined ? workspace.slug : workspace.repositories[mountIndex]?.alias || "仓库";
  const capabilities=useQuery({queryKey:["client-capabilities",selectedDevice()],queryFn:()=>api<{tools:string[];agents:string[]}>("/client-capabilities"),enabled:isSharedMode(),refetchInterval:30000});
  const choices=isSharedMode()?OPEN_TOOLS.filter(tool=>capabilities.data?.tools.includes(tool.id)):OPEN_TOOLS;
  const selected = choices.find((tool) => tool.id === toolId)||choices[0];
  const mutation = useMutation({ mutationFn: (ide: string) => api("/launches", { method: "POST", body: JSON.stringify({ workspaceId: workspace.id, mountIndex, ide, agent: "none" }) }) });
  useEffect(() => {
    if (!expanded) return;
    function outside(event: PointerEvent) { if (!root.current?.contains(event.target as Node)) setExpanded(false); }
    function escape(event: KeyboardEvent) { if (event.key === "Escape") { setExpanded(false); toggle.current?.focus(); } }
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [expanded]);
  function launch(id: string) { setToolId(id); setExpanded(false); toggle.current?.focus(); mutation.mutate(id); }
  if(!selected)return <span className="muted">{capabilities.isPending?"检测本机工具…":"未检测到可用工具"}</span>;
  return <div className={"open-control" + (compact ? " compact" : "")} ref={root}><div className="open-split"><button type="button" className="open-main" disabled={mutation.isPending} title={"使用 " + selected.label + " 打开 " + target} onClick={() => launch(selected.id)}><span className={"tool-mark tool-" + selected.id}>{selected.mark}</span><span>{mutation.isPending ? "打开中" : "打开"}</span></button><button type="button" ref={toggle} className="open-toggle" disabled={mutation.isPending} aria-label={"选择 " + target + " 的打开方式"} aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="m4 6 4 4 4-4"/></svg></button></div>{expanded && <div className="open-popover" aria-label="打开方式"><div className="open-popover-heading">打开方式</div>{choices.map((tool) => <button type="button" key={tool.id} className={toolId === tool.id ? "chosen" : ""} aria-pressed={toolId === tool.id} onClick={() => launch(tool.id)}><span className={"tool-mark tool-" + tool.id}>{tool.mark}</span><span>{tool.label}</span>{toolId === tool.id && <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m3 8 3 3 7-7"/></svg>}</button>)}</div>}{mutation.error && <ErrorState error={mutation.error}/>}</div>;
}

function DeleteWorkspaceDialog({ workspace }: { workspace: Workspace }) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const client = useQueryClient();
  const navigate = useNavigate();
  const deletion = useMutation({
    mutationFn: (discardChanges: boolean) => api<{ deleted?: boolean; requiresConfirmation?: boolean; warnings?: string[] }>("/workspaces/" + workspace.id, { method: "DELETE", body: JSON.stringify({ confirmation, discardChanges }) }),
    onSuccess: result => {
      if (result.requiresConfirmation) { setWarnings(result.warnings || []); return; }
      if (result.deleted) { setOpen(false); client.invalidateQueries(); navigate("/workspaces", { replace: true }); }
    },
  });
  return <Dialog.Root open={open} onOpenChange={value => { if (!deletion.isPending) { setOpen(value); setConfirmation(""); setWarnings([]); deletion.reset(); } }}>
    <Dialog.Trigger asChild><button className="repository-delete">删除 Workspace</button></Dialog.Trigger>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content">
      <Dialog.Title>删除 Workspace</Dialog.Title>
<Dialog.Description>{workspace.kind === "virtual" ? "删除虚拟 Workspace 记录，不影响关联需求。" : "删除 Workspace 及其本地目录。外部挂载仓库、Git 分支和关联需求会保留。发现本地修改、未推送提交或 stash 等内容时会二次提醒，确认后仍可删除。"}</Dialog.Description>
      {workspace.kind !== "virtual" && <p style={{ overflowWrap: "anywhere" }}>清理目录：{workspace.filePath.replace(/[/\\][^/\\]+$/, "")}<br/><small>独立克隆仓库的 Git 数据将备份至工作台的 .workbench/deleted-workspace-git。</small></p>}
      <label>输入 {workspace.slug} 确认<input value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" disabled={deletion.isPending}/></label>
      {deletion.error && <ErrorState error={deletion.error}/>}
      {warnings.length > 0 && <div role="alert" style={{ overflowWrap: "anywhere" }}><strong>删除前请确认以下风险</strong>{warnings.map(warning => <p key={warning}>{warning}</p>)}<p>这些工作文件不会备份，删除后无法通过 Git 恢复。确定丢弃并继续吗？</p></div>}
      <div className="dialog-actions"><Dialog.Close asChild><button disabled={deletion.isPending}>取消</button></Dialog.Close><button className="repository-delete" disabled={deletion.isPending || confirmation !== workspace.slug} onClick={() => deletion.mutate(warnings.length > 0)}>{deletion.isPending ? "删除中…" : warnings.length ? "确认风险并继续删除" : "确认删除"}</button></div>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>;
}

type AgentSessionStatus = "unknown" | "processing" | "completed" | "waiting" | "interrupted" | "failed";
const SESSION_STATUS_LABELS: Record<AgentSessionStatus, string> = { unknown: "未知", processing: "处理中", completed: "已完成", waiting: "等待操作", interrupted: "已中断", failed: "失败" };
type AgentSession = { status: AgentSessionStatus; id: string; tool: "cursor" | "claude" | "codex" | "opencode"; title: string; cwd: string; updatedAt: string };
const AGENT_LABELS: Record<AgentSession["tool"], string> = { cursor: "Cursor", claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

function agentSessionMessage(virtual: boolean, embedded: boolean, loading: boolean, count: number): string | undefined {
  if (virtual) return embedded ? "虚拟 Workspace 暂无本地会话" : "虚拟 Workspace 没有本地目录，不能关联 Agent 会话。";
  if (loading) return "正在查找会话…";
  if (!count) return embedded ? "暂无会话" : "还没有落在这个 Workspace 目录上的会话。";
}
function AgentSessionList({ workspaceId, virtual, embedded = false }: { workspaceId: string; virtual: boolean; embedded?: boolean }) {
  const sessions = useQuery({ queryKey: ["agent-sessions", workspaceId], queryFn: () => api<{ linked: boolean; sessions: AgentSession[] }>("/workspaces/" + workspaceId + "/agent-sessions"), enabled: !virtual, refetchInterval: 5000 });
  const open = useMutation({ mutationFn: (item: AgentSession) => api("/workspaces/" + workspaceId + "/agent-sessions/open", { method: "POST", body: JSON.stringify({ tool: item.tool, id: item.id }) }) });
  const [expanded, setExpanded] = useState(false);
  const items = sessions.data?.sessions ?? [];
  const shown = embedded && !expanded ? items.slice(0, 4) : items;
  const rest = items.length - shown.length;
  const message = sessions.error ? undefined : agentSessionMessage(virtual, embedded, sessions.isLoading, items.length);
  const body = sessions.error ? <ErrorState error={sessions.error}/> : message ? <p className="workspace-session-empty">{message}</p> : <div className="workspace-sessions">{shown.map((item) => <div className="workspace-session-row" key={item.tool + ":" + item.id}>
    <button type="button" className="workspace-session" disabled={open.isPending && open.variables?.tool === item.tool && open.variables?.id === item.id} title={item.title + " · 在 " + AGENT_LABELS[item.tool] + " 中打开"} onClick={() => open.mutate(item)}><span className="session-tool">{AGENT_LABELS[item.tool]}</span><span><strong>{item.title}</strong><small>{formatTime(item.updatedAt)}</small></span></button>
    <span className={"session-status " + (item.status ?? "unknown")} title="自动读取 Agent 最新一轮会话状态；已完成表示本轮回复结束">{SESSION_STATUS_LABELS[item.status ?? "unknown"]}</span>
  </div>)}{rest > 0 && <button type="button" className="requirement-session-more" onClick={() => setExpanded(true)}>还有 {rest} 个会话</button>}{open.error && <ErrorState error={open.error}/>}</div>;
  if (!embedded) return body;
  const count = !virtual && !sessions.isLoading && !sessions.error ? String(items.length) : "";
  return <div className="requirement-session-block"><div className="requirement-session-label">Agent 会话{count && <span>{count}</span>}</div>{body}</div>;
}

function WorkspaceDetail() {
  const { id = "" } = useParams();
  const { data, error } = query<Workspace>(["workspace", id], "/workspaces/" + id);
  if (error) return <section className="page"><ErrorState error={error}/></section>;
  if (!data) return <section className="page"><div className="skeleton detail"/></section>;
  const virtual = data.kind === "virtual";
  return <section className="page enter workspace-detail-page">
    <ArchivedNotice archivedAt={data.archivedAt}/>
    <div className="workspace-breadcrumb"><Link to="/workspaces">工作台</Link><span>/</span><span>{data.slug}</span></div>
    <header className="workspace-detail-header">
      <div className="workspace-detail-identity"><span className="workspace-detail-symbol"><Icon name="grid"/></span><div>
        <h1>{data.slug}</h1><p>{data.description || "未添加说明"}</p>
        {!virtual && data.filePath && <div className="workspace-config-path"><SoftPath text={parentDirectory(data.filePath)}/></div>}
        <div className="workspace-detail-meta"><span>{data.repositories.length} 个仓库</span><span className="meta-divider"/><span>{virtual ? "虚拟 Workspace" : "本地 Workspace"}</span></div>
      </div></div>
      <div className="workspace-actions"><DeleteWorkspaceDialog workspace={isSharedMode()?{...data,kind:"virtual"}:data}/>{isSharedMode() && <SharedMount workspace={data}/>} {virtual ? !data.archivedAt && !isSharedMode() && <MaterializeWorkspace workspace={data}/> : <LaunchControls workspace={data}/>}</div>
    </header>
    <section className="workspace-requirement-section">
      <h2>关联需求</h2>
      {data.requirement ? <Link className="workspace-requirement-link" to={"/requirements/" + data.requirement.id}><span>{data.requirement.key}</span><strong>{data.requirement.title}</strong><Icon name="arrow"/></Link> : <p>尚未关联需求</p>}
      {!data.requirement && !data.archivedAt && <BindWorkspaceDialog workspaceId={data.id}/>}
    </section>
    <section className="workspace-agents-panel">
      <div className="workspace-section-heading"><h2>Agent 会话</h2></div>
      <AgentSessionList key={data.id} workspaceId={data.id} virtual={virtual}/>
    </section>
    <article className="workspace-repositories-panel">
      <div className="workspace-section-heading"><h2>仓库挂载 <small>{data.repositories.length}</small></h2>{!data.archivedAt && <EditWorkspaceDialog workspace={data}/>}</div>
      {data.repositories.length === 0 && <div className="workspace-repositories-empty">暂无挂载仓库，点击“编辑 Workspace”添加。</div>}
      {data.repositories.map((repo, index) => <div className="workspace-mount" key={repo.alias + index}>
        <div className="workspace-mount-main">
          <span className={"mount-symbol" + (virtual ? " virtual" : "")}><Icon name="repo"/></span>
          <div className="mount-content">
            <div className="mount-title"><strong>{repo.alias}:</strong><code className="mount-branch-name">{repo.branch || "未记录分支"}</code>{!virtual && <span className="mount-mode">{repo.fromMode}</span>}<span className={"mount-status " + (virtual ? "virtual" : repo.pathExists ? "available" : "missing")}>{virtual ? "虚拟" : repo.pathExists ? "本地" : "路径缺失"}</span></div>
          </div>
          {!virtual && <LaunchControls workspace={data} mountIndex={index} compact/>}
        </div>
        {!virtual && <WorkspaceCommits key={data.id + ":" + repo.alias + ":" + repo.branch + ":" + repo.fromBranch + ":" + repo.folderPath + ":" + repo.commitCompareBranch} workspaceId={data.id} mountIndex={index} compareBranch={repo.commitCompareBranch || "production"} mountKey={repo.alias + ":" + repo.branch + ":" + repo.fromBranch + ":" + repo.folderPath + ":" + repo.commitCompareBranch}/>}
      </div>)}
    </article>
  </section>;
}

type WorkspaceSelectionDraft = { repositoryId: string; branch: string; mode: string; fromRef: string; branchAction?: "existing" | "create" };
function WorkspaceRepositoryPicker({ repositories, loading, drafts, mountedRepositories = [], activeId, busy, search, setSearch, setActiveId, select, headingAction }: { repositories: Repository[]; loading: boolean; drafts: WorkspaceSelectionDraft[]; mountedRepositories?: RepoRef[]; activeId: string; busy: boolean; search: string; setSearch: (value: string) => void; setActiveId: (value: string) => void; select: (repo: Repository, checked: boolean) => void; headingAction?: ReactNode }) {
 const repos = { data: repositories, isLoading: loading };
 return <aside className="we-picker"><div className="we-picker-heading"><span>仓库</span><span className="we-picker-meta">{headingAction}<NewRepositoryDialog embedded trigger={<button type="button" className="we-recognize-toggle" disabled={busy}>新增</button>}/></span></div><input className="we-search" aria-label="搜索仓库" placeholder="搜索仓库名称" value={search} onChange={(event) => setSearch(event.target.value)}/><div className="we-repo-list">{repos.data?.filter((repo) => repo.alias.toLowerCase().includes(search.toLowerCase())).map((repo) => {
    const checked = drafts.some((draft) => draft.repositoryId === repo.id);
    const current = mountedRepositories.find((item) => item.repositoryId === repo.id);
    return <div className={"we-repo-option" + (activeId === repo.id ? " active" : "")} key={repo.id}><input type="checkbox" aria-label={"挂载 " + repo.alias} checked={checked} disabled={busy} onChange={(event) => select(repo, event.target.checked)}/><button type="button" disabled={busy} onClick={() => checked ? setActiveId(repo.id) : select(repo, true)}><strong>{repo.alias}</strong><small>{current ? "已挂载" : repo.path ? "可添加" : repo.remoteUrl ? "可从远程拉取" : "未配置本地来源"}</small></button></div>;
  })}{repos.isLoading && <p>正在加载仓库…</p>}</div></aside>;
}
function WorkspaceSelectionPreview({ drafts, repositories, mountedRepositories = [], activeId, busy, setActiveId, onRemove }: { drafts: WorkspaceSelectionDraft[]; repositories: Repository[]; mountedRepositories?: RepoRef[]; activeId: string; busy: boolean; setActiveId: (value: string) => void; onRemove: (id: string) => void }) {
 const repos = { data: repositories };
 return <section className="we-selection-preview" aria-label="已选择的仓库"><div className="we-preview-heading"><span>已选择 <small>{drafts.length}</small></span><small>点击条目继续配置</small></div><div className="we-preview-list">{drafts.map((draft) => { const repo = repos.data?.find((item) => item.id === draft.repositoryId); const original = mountedRepositories.find((item) => item.repositoryId === draft.repositoryId); return <div className={"we-preview-row" + (activeId === draft.repositoryId ? " active" : "")} key={draft.repositoryId}><button className="we-preview-config" type="button" disabled={busy} onClick={() => setActiveId(draft.repositoryId)}><strong>{repo?.alias || draft.repositoryId}</strong><span className="we-preview-branch"><code>{draft.branch || "待填写分支"}</code>{draft.branchAction === "create" && <small>From: {draft.fromRef || "待填写"}</small>}</span><span className={"we-preview-mode " + draft.mode}>{draft.mode === "worktree" ? "Worktree" : "Checkout"}{original && original.fromMode !== draft.mode && <small>转换</small>}</span></button><button type="button" className="we-preview-remove" aria-label={"移除 " + (repo?.alias || draft.repositoryId)} disabled={busy} onClick={() => onRemove(draft.repositoryId)}>×</button></div>; })}{!drafts.length && <p>尚未选择仓库</p>}</div></section>;
}

function EditWorkspaceDialog({ workspace }: { workspace: Workspace }) {
  const virtual = isSharedMode() || workspace.kind === "virtual";
  type Draft = { repositoryId: string; branch: string; mode: string; fromRef: string; branchAction: "existing" | "create" };
  const [open, setOpen] = useState(false);
  const [jobId, setJobId] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [search, setSearch] = useState("");
  const [activeId, setActiveId] = useState("");
  const repos = query<Repository[]>(["repositories"], "/repositories");
  const client = useQueryClient();
  const mutation = useMutation({ mutationFn: (body: { repositories: Draft[]; slug: string; description: string }) => api<{ jobId: string }>("/workspaces/" + workspace.id + "/repositories", { method: "PUT", body: JSON.stringify(body) }), onSuccess: (job) => setJobId(job.jobId) });
  const job = useQuery({ queryKey: ["job", jobId], queryFn: () => api<Job>("/jobs/" + jobId), enabled: Boolean(jobId), refetchInterval: (query) => ["succeeded", "failed", "cancelled", "interrupted"].includes(query.state.data?.state || "") ? false : 1000 });
  const busy = mutation.isPending || Boolean(jobId && !["succeeded", "failed", "cancelled", "interrupted"].includes(job.data?.state || ""));
  const active = drafts.find((draft) => draft.repositoryId === activeId);
  const repository = repos.data?.find((repo) => repo.id === activeId);
  const mounted = workspace.repositories.find((repo) => repo.repositoryId === activeId);
  const removed = workspace.repositories.filter((repo) => !drafts.some((draft) => draft.repositoryId === repo.repositoryId));
  function update(changes: Partial<Draft>) { setDrafts((items) => items.map((item) => item.repositoryId === activeId ? { ...item, ...changes } : item)); }
  function select(repo: Repository, checked: boolean) {
    if (checked) {
      const mount = workspace.repositories.find((item) => item.repositoryId === repo.id);
      setDrafts((items) => [...items, { repositoryId: repo.id, branch: mount?.branch || "", mode: mount?.fromMode === "worktree" ? "worktree" : "checkout", fromRef: "", branchAction: "existing" }]);
      setActiveId(repo.id);
    } else { setDrafts((items) => items.filter((item) => item.repositoryId !== repo.id)); if (activeId === repo.id) setActiveId(drafts.find((item) => item.repositoryId !== repo.id)?.repositoryId || ""); }
  }
  return <Dialog.Root open={open} onOpenChange={(value) => {
    if (busy) return; setOpen(value);
    if (value) { const initial = workspace.repositories.flatMap((repo): Draft[] => repo.repositoryId ? [{ repositoryId: repo.repositoryId, branch: repo.branch, mode: repo.fromMode === "worktree" ? "worktree" : "checkout", fromRef: "", branchAction: "existing" }] : []); setDrafts(initial); setActiveId(initial[0]?.repositoryId || ""); setSearch(""); setJobId(""); mutation.reset(); }
  }}><Dialog.Trigger asChild><button type="button">编辑 Workspace</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content workspace-editor"><header className="we-header"><div><Dialog.Title>编辑 Workspace</Dialog.Title><Dialog.Description>选择挂载仓库，再配置创建方式与分支。</Dialog.Description></div><span>{workspace.slug}</span></header><form onSubmit={(event) => { event.preventDefault(); const form = new FormData(event.currentTarget); mutation.mutate({ repositories: drafts, slug: String(form.get("slug") || "").trim(), description: String(form.get("description") || "") }); }}><fieldset className="we-basics" disabled={busy}><label>Workspace 名称<input name="slug" defaultValue={workspace.slug} pattern={virtual ? undefined : "[A-Za-z0-9][A-Za-z0-9._-]{0,79}"} maxLength={80} required/><small>{isSharedMode() ? "仅保存名称，不重命名本机目录" : virtual ? "仅保存名称，不创建本地目录" : "支持字母、数字、点、下划线和短横线；不更改本地路径"}</small></label><label>描述<input name="description" defaultValue={workspace.description}/></label></fieldset><WorkspaceSelectionPreview drafts={drafts} repositories={repos.data || []} mountedRepositories={workspace.repositories} activeId={activeId} busy={busy} setActiveId={setActiveId} onRemove={(id) => { setDrafts((items) => items.filter((item) => item.repositoryId !== id)); if (activeId === id) setActiveId(drafts.find((item) => item.repositoryId !== id)?.repositoryId || ""); }}/><div className="we-body"><WorkspaceRepositoryPicker repositories={repos.data || []} loading={repos.isLoading} drafts={drafts} mountedRepositories={workspace.repositories} activeId={activeId} busy={busy} search={search} setSearch={setSearch} setActiveId={setActiveId} select={select}/><section className="we-config">{active && repository ? <><div className="we-config-heading"><Icon name="repo"/><div><h3>{repository.alias}</h3><p title={mounted?.folderPath || repository.path}>{isSharedMode() ? "保存时在当前设备创建目录并检出分支" : virtual ? "虚拟登记，保存无需本地仓库路径" : mounted?.folderPath || repository.path || (repository.remoteUrl ? "保存时从远程地址拉取" : "请先到仓库管理中配置本地来源")}</p></div></div><fieldset disabled={busy} className="we-fields"><label>挂载方式<select aria-label="挂载方式" value={active.mode} onChange={(event) => update({ mode: event.target.value })}><option value="checkout">Checkout · 独立仓库副本</option><option value="worktree">Worktree · 共享 Git 对象</option></select>{!virtual && mounted && active.mode !== mounted.fromMode && <small className="we-mode-warning">将创建新的挂载目录并替换引用，原目录保留。目标分支不能被其他 Worktree 占用。</small>}<small>{active.mode === "worktree" ? "共享源仓库的 Git 数据；目标分支不能被其他 Worktree 占用。" : "独立工作目录，不改变源仓库当前分支。"}</small></label>{mounted && <div className="we-current"><span>当前分支</span><code>{mounted.branch || "未记录"}</code><span>原 From Branch</span><code>{mounted.fromBranch || "未记录"}</code></div>}{!virtual && <label>分支操作<select value={active.branchAction} onChange={(event) => update({ branchAction: event.target.value as Draft["branchAction"], branch: "", fromRef: "" })}><option value="existing">使用已有分支</option><option value="create">创建新分支</option></select></label>}<label>{active.branchAction === "create" ? "新分支名称" : "目标分支"}<input value={active.branch} onChange={(event) => update({ branch: event.target.value })} placeholder="例如 feature/order-detail" required/></label>{active.branchAction === "create" && <label>From Branch <span className="we-required">必填</span><input value={active.fromRef} onChange={(event) => update({ fromRef: event.target.value })} placeholder="例如 origin/production" required/><small>新分支从这个分支或提交创建，不使用隐含的默认起点。</small></label>}</fieldset></> : <div className="we-empty"><Icon name="repo"/><h3>选择一个仓库</h3><p>勾选左侧仓库，配置它的挂载方式与分支。</p></div>}</section></div><div className="we-feedback">{removed.length > 0 && <p>将移除挂载：{removed.map((repo) => repo.alias).join("、")}。本地目录保留。</p>}{repos.error && <ErrorState error={repos.error}/>} {mutation.error && <ErrorState error={mutation.error}/>} {jobId && <JobPanel jobId={jobId} onDone={() => { setOpen(false); void client.invalidateQueries(); }}/>}</div><footer className="we-footer"><small>{isSharedMode() ? "更新共享登记，并在当前设备创建目录、执行 Git。其他设备的目录不会自动改动。" : virtual ? "仅更新虚拟登记信息，不创建本地资源或切换分支。" : "保留自定义配置；有未提交改动时停止切换分支。"}</small><div><Dialog.Close asChild><button type="button" disabled={busy}>关闭</button></Dialog.Close><button className="primary" disabled={busy || repos.isLoading || Boolean(repos.error) || drafts.some((draft) => !draft.branch.trim() || (draft.branchAction === "create" && !draft.fromRef.trim()))}>{busy ? "正在更新" : "保存修改"}</button></div></footer></form></Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function MaterializeWorkspace({ workspace }: { workspace: Workspace }) {
  if (isSharedMode()) return <SharedMount workspace={workspace}/>;
  const navigate = useNavigate();
  const [jobId, setJobId] = useState("");
  const [error, setError] = useState<unknown>(null);
  if (!workspace.requirement) return <span className="workspace-link-status virtual">请先关联需求再加载到本地</span>;
  const requirement: Requirement = { ...workspace.requirement, repositories: workspace.repositories.filter((repo) => repo.repositoryId).map((repo) => ({ ...repo, repositoryId: repo.repositoryId!, mode: "checkout" })) };
  async function finish() {
    try {
      const job = await api<{ result?: { workspaceId?: string } }>("/jobs/" + jobId);
      if (job.result?.workspaceId) navigate("/workspaces/" + job.result.workspaceId, { replace: true });
    } catch (cause) { setError(cause); }
  }
  return <div className="materialize-controls"><span className="workspace-link-status virtual">虚拟 Workspace</span><CreateWorkspaceDialog requirement={requirement} materialize sourceWorkspaceId={workspace.id} onCreated={setJobId}/>{jobId && <JobPanel jobId={jobId} onDone={finish}/>} {Boolean(error) && <ErrorState error={error}/>}</div>;
}

function ImportRequirementsDialog() {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Array<{ key: string; title: string }>>([]);
  const [invalid, setInvalid] = useState<string[]>([]);
  const [updateExisting, setUpdateExisting] = useState(false);
  const [versionId, setVersionId] = useState("");
  const requirements = query<Requirement[]>(["requirements"], "/requirements");
  const versions = query<Version[]>(["versions"], "/versions");
  const existing = new Set((requirements.data || []).map((r) => r.key));
  const mutation = useMutation({
    mutationFn: () => api<{ created: number; updated: number; skipped: number }>("/requirements/import", { method: "POST", body: JSON.stringify({ rows, updateExisting, versionId: versionId || undefined }) }),
    onSuccess: async (result) => { await client.invalidateQueries(); setRows([]); setText(""); setInvalid([]); setOpen(false); notify("导入完成：新增 " + result.created + " 条，更新 " + result.updated + " 条，跳过 " + result.skipped + " 条。", "success"); },
  });
  function parse() {
    const good: Array<{ key: string; title: string }> = [], bad: string[] = [];
    text.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      const match = line.trim().match(/^\\?#?(\d+)[\t ]+(.+)$/);
      if (match) good.push({ key: "#" + match[1], title: match[2].trim() });
      else {
        const title = line.trim().replace(/^待录入(?:[\t ]+|$)/, "").trim();
        if (title) good.push({ key: "DRAFT-" + crypto.randomUUID().slice(0, 12), title });
        else bad.push("第 " + (i + 1) + " 行：请填写需求标题");
      }
    });
    setRows(good); setInvalid(bad); mutation.reset();
  }
  return <Dialog.Root open={open} onOpenChange={(value) => { if (!mutation.isPending) setOpen(value); }}><Dialog.Trigger asChild><button type="button">批量导入</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content workspace-create-dialog"><Dialog.Title>批量导入需求</Dialog.Title><Dialog.Description>每行一条，支持“编号 + 标题”、“待录入 + 标题”或纯标题；无编号时生成临时编号，可稍后补录。</Dialog.Description><textarea aria-label="粘贴需求" rows={6} value={text} onChange={(e) => { setText(e.target.value); setRows([]); mutation.reset(); }} placeholder={'#31584\t交易平台-双平台合并询报价调整'} disabled={mutation.isPending}/><button type="button" onClick={parse} disabled={!text.trim() || mutation.isPending}>识别并预览</button>{invalid.length > 0 && <div className="error-box">以下行未识别，请修改原文后重新识别；也可只导入有效行。{invalid.map((line, index) => <div key={index}>{line}</div>)}</div>}{rows.length > 0 && <><p>识别 {rows.length} 条，确认前可修改内容。</p><div className="binding-options">{rows.map((row, index) => <div className="import-requirement-row" key={index}><input aria-label={'第 ' + (index + 1) + ' 条编号'} value={row.key} disabled={mutation.isPending} onChange={(e) => setRows((items) => items.map((item, i) => i === index ? { ...item, key: e.target.value } : item))}/><input aria-label={'第 ' + (index + 1) + ' 条标题'} value={row.title} disabled={mutation.isPending} onChange={(e) => setRows((items) => items.map((item, i) => i === index ? { ...item, title: e.target.value } : item))}/><small>{existing.has(row.key) ? (updateExisting ? '更新标题' : '已存在，跳过') : row.key.startsWith('DRAFT-') ? '待补编号' : '新增'}</small><button type="button" aria-label="移除此行" disabled={mutation.isPending} onClick={() => setRows((items) => items.filter((_, i) => i !== index))}>×</button></div>)}</div><label className="simple-option"><input type="checkbox" checked={updateExisting} disabled={mutation.isPending} onChange={(e) => setUpdateExisting(e.target.checked)}/>已有编号更新标题（保留内容、验收项和 Workspace）</label><label>关联版本（可选）<select value={versionId} disabled={mutation.isPending} onChange={(e) => setVersionId(e.target.value)}><option value="">不关联版本</option>{versions.data?.map((version) => <option value={version.id} key={version.id}>{version.name}</option>)}</select></label><small>每个需求只能关联一个版本；已属于其他版本时，导入会提示冲突且不保存。</small></>}{mutation.error && <ErrorState error={mutation.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button disabled={mutation.isPending}>关闭</button></Dialog.Close><button className="primary" disabled={!rows.length || mutation.isPending} onClick={() => mutation.mutate()}>{mutation.isPending ? "导入中" : "确认导入"}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function NewRequirementDialog() {
  const client = useQueryClient();
  const repos = query<Repository[]>(["repositories"], "/repositories");
  const [open, setOpen] = useState(false);
  const mutation = useMutation({ mutationFn: (body: unknown) => api<Requirement>("/requirements", { method: "POST", body: JSON.stringify(body) }), onSuccess: () => { client.invalidateQueries({ queryKey: ["requirements"] }); setOpen(false); } });
  function submit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const form = new FormData(event.currentTarget); const selected = repos.data?.filter((repo) => form.getAll("repositories").includes(repo.id)) ?? []; mutation.mutate({ key: form.get("key"), title: form.get("title"), contentMd: form.get("content"), acceptanceItems: String(form.get("acceptance") || "").split("\n").filter(Boolean).map((content) => ({ content })), repositories: selected.map((repo) => ({ repositoryId: repo.id, branch: String(form.get(`branch-${repo.id}`) || "main"), mode: "worktree" })) }); }
  return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Trigger asChild><button className="primary">新建需求</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content"><Dialog.Title>创建需求</Dialog.Title><Dialog.Description>需求只描述内容、验收和仓库映射，不包含优先级或进度。</Dialog.Description><form onSubmit={submit}><label>需求编号<input name="key" placeholder="REQ-105" required/></label><label>标题<input name="title" placeholder="例如：工作台启动桥接" required/></label><label>需求内容<textarea name="content" rows={5} placeholder="支持 Markdown"/></label><label>验收项<textarea name="acceptance" rows={3} placeholder="每行一项"/></label><fieldset><legend>关联仓库</legend>{repos.data?.map((repo) => <label className="repo-option" key={repo.id}><input type="checkbox" name="repositories" value={repo.id}/><span>{repo.alias}<small>{repo.path}</small></span><input name={`branch-${repo.id}`} defaultValue="main" aria-label={`${repo.alias} 分支`}/></label>)}</fieldset>{mutation.error && <ErrorState error={mutation.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button type="button">取消</button></Dialog.Close><button className="primary" disabled={mutation.isPending}>{mutation.isPending ? "创建中" : "创建需求"}</button></div></form></Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function VirtualWorkspaceDialog({ requirement, compact = false, createOnly = false, inline = false, onClose }: { requirement: Requirement; compact?: boolean; createOnly?: boolean; inline?: boolean; onClose?: () => void }) {
  type Draft = WorkspaceSelectionDraft;
  const client = useQueryClient();
  const virtualId = !createOnly && requirement.workspaceId && requirement.workspaceKind !== "local" ? requirement.workspaceId : "";
  const [open, setOpen] = useState(false);
  const visible = inline || open;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("");
  const [parseErrors, setParseErrors] = useState<string[]>([]);
  const [recognizeOpen, setRecognizeOpen] = useState(false);
  const [activeId, setActiveId] = useState("");
  const [jobId, setJobId] = useState("");
  const seeded = useRef(false);
  const repos = useQuery({ queryKey: ["repositories"], queryFn: () => api<Repository[]>("/repositories"), enabled: visible });
  const embedded = requirement.workspace?.kind === "virtual" ? requirement.workspace : undefined;
  const workspaceQuery = useQuery({ queryKey: ["workspace", virtualId], queryFn: () => api<Workspace>("/workspaces/" + virtualId), enabled: visible && Boolean(virtualId) && !embedded });
  const virtualWorkspace = embedded || (workspaceQuery.data?.kind === "virtual" ? workspaceQuery.data : undefined);
  const mutation = useMutation({
    mutationFn: () => {
      const repositories = drafts.map((draft) => ({ repositoryId: draft.repositoryId, branch: draft.branch.trim(), mode: draft.mode, branchAction: "existing" as const, fromRef: "" }));
      if (virtualId) return api<{ jobId: string }>("/workspaces/" + virtualId + "/repositories", { method: "PUT", body: JSON.stringify({ slug: name.trim(), description, repositories }) });
      return api("/requirements/" + requirement.id + "/virtual-workspace", { method: "POST", body: JSON.stringify({ name: name.trim(), description, repositories }) }).then(() => ({ jobId: "" }));
    },
    onSuccess: async (result) => { if (result.jobId) setJobId(result.jobId); else { await client.invalidateQueries(); setOpen(false); onClose?.(); } },
  });
  const job = useQuery({ queryKey: ["job", jobId], queryFn: () => api<Job>("/jobs/" + jobId), enabled: Boolean(jobId), refetchInterval: (query) => JOB_DONE.has(String(query.state.data?.state)) ? false : 1000 });
  const busy = mutation.isPending || Boolean(jobId && !JOB_DONE.has(String(job.data?.state)));
  const waitingWorkspace = Boolean(virtualId && !virtualWorkspace && (workspaceQuery.isLoading || workspaceQuery.isFetching));
  const active = drafts.find((draft) => draft.repositoryId === activeId);
  const repository = repos.data?.find((repo) => repo.id === activeId);
  useEffect(() => {
    if (!visible) { seeded.current = false; return; }
    if (virtualId && !virtualWorkspace) return;
    if (seeded.current) return;
    seeded.current = true;
    const initial = (virtualWorkspace?.repositories || []).flatMap((repo): Draft[] => repo.repositoryId ? [{ repositoryId: repo.repositoryId, branch: repo.branch || "", mode: repo.fromMode === "checkout" ? "checkout" : "worktree", fromRef: "", branchAction: "existing" }] : []);
    setDrafts(initial);
    setActiveId(initial[0]?.repositoryId || "");
    setName(virtualWorkspace?.slug || requirement.workspaceSlug || requirement.key);
    setDescription(virtualWorkspace?.description || "");
    setSearch("");
    setSource("");
    setParseErrors([]);
    setRecognizeOpen(false);
    setJobId("");
    mutation.reset();
  }, [visible, virtualId, virtualWorkspace, requirement.workspaceSlug, requirement.key, mutation]);
  function recognize() {
    const invalid: string[] = [];
    const matched: Array<{ repositoryId: string; branch: string }> = [];
    const branches = new Map<string, string>();
    source.split(/\r?\n/).forEach((line, index) => {
      const text = line.trim();
      if (!text) return;
      const match = text.match(/^([^\s():：（）]+)\s*(?:[（(]\s*([^()（）]+)\s*[)）]|[:：]\s*(.+))$/);
      if (!match) { invalid.push("第 " + (index + 1) + " 行无法识别：" + text); return; }
      const alias = match[1].trim(), branch = (match[2] || match[3]).trim();
      const registered = repos.data?.find((repo) => repo.alias === alias);
      if (!registered) { invalid.push(alias + " 不是已登记仓库，请从左侧列表选择"); return; }
      const previous = branches.get(registered.id);
      if (previous && previous !== branch) invalid.push(alias + " 出现多个分支，已使用 " + branch);
      branches.set(registered.id, branch);
      const at = matched.findIndex((item) => item.repositoryId === registered.id);
      if (at >= 0) matched[at] = { repositoryId: registered.id, branch }; else matched.push({ repositoryId: registered.id, branch });
    });
    setParseErrors(invalid);
    if (!matched.length) return;
    setDrafts((items) => {
      const next = [...items];
      for (const row of matched) {
        const index = next.findIndex((item) => item.repositoryId === row.repositoryId);
        if (index >= 0) next[index] = { ...next[index], branch: row.branch };
        else {
          const current = virtualWorkspace?.repositories.find((item) => item.repositoryId === row.repositoryId);
          next.push({ repositoryId: row.repositoryId, branch: row.branch, mode: current?.fromMode === "checkout" ? "checkout" : "worktree", fromRef: "", branchAction: "existing" });
        }
      }
      return next;
    });
    setActiveId(matched[0].repositoryId);
    if (!invalid.length) setRecognizeOpen(false);
  }
  function update(changes: Partial<Draft>) { setDrafts((items) => items.map((item) => item.repositoryId === activeId ? { ...item, ...changes } : item)); }
  function select(repo: Repository, checked: boolean) {
    if (!checked) { setDrafts((items) => items.filter((item) => item.repositoryId !== repo.id)); if (activeId === repo.id) setActiveId(drafts.find((item) => item.repositoryId !== repo.id)?.repositoryId || ""); return; }
    const current = virtualWorkspace?.repositories.find((item) => item.repositoryId === repo.id);
    setDrafts((items) => [...items, { repositoryId: repo.id, branch: current?.branch || "", mode: current?.fromMode === "checkout" ? "checkout" : "worktree", fromRef: "", branchAction: "existing" }]);
    setActiveId(repo.id);
  }
  const editing = Boolean(virtualId);
  const editor = <><header className="we-header"><div><Dialog.Title>{editing ? "编辑 Workspace" : "创建 Workspace"}</Dialog.Title><Dialog.Description>选择已有仓库并填写分支。只记录虚拟 Workspace，不创建本地目录、不拉取代码。</Dialog.Description></div>{editing && <span>{virtualWorkspace?.slug || requirement.workspaceSlug}</span>}</header><form onSubmit={(event) => { event.preventDefault(); mutation.mutate(); }}><fieldset className="we-basics" disabled={busy}><label>Workspace 名称<input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required/><small>仅保存名称，不创建本地目录</small></label><label>描述<input value={description} onChange={(event) => setDescription(event.target.value)}/></label></fieldset><WorkspaceSelectionPreview drafts={drafts} repositories={repos.data || []} mountedRepositories={virtualWorkspace?.repositories} activeId={activeId} busy={busy || waitingWorkspace} setActiveId={setActiveId} onRemove={(id) => { setDrafts((items) => items.filter((item) => item.repositoryId !== id)); if (activeId === id) setActiveId(drafts.find((item) => item.repositoryId !== id)?.repositoryId || ""); }}/><div className="we-body"><WorkspaceRepositoryPicker repositories={repos.data || []} loading={repos.isLoading || waitingWorkspace} drafts={drafts} mountedRepositories={virtualWorkspace?.repositories} activeId={activeId} busy={busy} search={search} setSearch={setSearch} setActiveId={setActiveId} select={select} headingAction={<><button type="button" className="we-recognize-toggle" disabled={busy} onClick={() => setRecognizeOpen(true)}>粘贴识别</button><Dialog.Root open={recognizeOpen} onOpenChange={setRecognizeOpen}><Dialog.Portal><Dialog.Overlay className="dialog-overlay we-recognize-overlay"/><Dialog.Content className="dialog-content we-recognize-dialog"><Dialog.Title>粘贴识别</Dialog.Title><Dialog.Description>每行一个已登记仓库和分支。识别后填入当前 Workspace，不会按名称新建仓库。</Dialog.Description><textarea aria-label="仓库与分支" rows={6} value={source} disabled={busy || repos.isLoading} onChange={(event) => { setSource(event.target.value); setParseErrors([]); }} placeholder={"supply-goods-ms(prod_zhh_20260909)\nms-price：feature/llc_prod_20260909"}/>{parseErrors.length > 0 && <div className="we-recognize-errors">{parseErrors.map((error, index) => <div key={index}>{error}</div>)}</div>}<div className="dialog-actions"><button type="button" disabled={busy} onClick={() => setRecognizeOpen(false)}>取消</button><button type="button" className="primary" disabled={busy || repos.isLoading || !source.trim()} onClick={recognize}>识别并预览</button></div></Dialog.Content></Dialog.Portal></Dialog.Root></>}/><section className="we-config">{active && repository ? <><div className="we-config-heading"><Icon name="repo"/><div><h3>{repository.alias}</h3><p>虚拟登记，保存无需本地仓库路径</p></div></div><fieldset disabled={busy} className="we-fields"><label>挂载方式<select aria-label="挂载方式" value={active.mode} onChange={(event) => update({ mode: event.target.value })}><option value="checkout">Checkout · 独立仓库副本</option><option value="worktree">Worktree · 共享 Git 对象</option></select><small>仅记录挂载方式，不会创建本地目录或切换分支。</small></label><label>目标分支<input value={active.branch} onChange={(event) => update({ branch: event.target.value })} placeholder="例如 feature/order-detail" required/></label></fieldset></> : <div className="we-empty"><Icon name="repo"/><h3>选择一个仓库</h3><p>勾选左侧已有仓库，再填写分支。</p></div>}</section></div><div className="we-feedback">{repos.error && <ErrorState error={repos.error}/>} {workspaceQuery.error && <ErrorState error={workspaceQuery.error}/>} {mutation.error && <ErrorState error={mutation.error}/>} {jobId && <JobPanel jobId={jobId} onDone={() => { setOpen(false); onClose?.(); void client.invalidateQueries(); }}/>}</div><footer className="we-footer"><small>只能选择仓库页中已登记的仓库，不会按名称新建仓库。</small><div><Dialog.Close asChild><button type="button" disabled={busy}>取消</button></Dialog.Close><button className="primary" disabled={busy || waitingWorkspace || repos.isLoading || Boolean(repos.error) || !name.trim() || !drafts.length || drafts.some((draft) => !draft.branch.trim())}>{busy ? "保存中" : editing ? "保存修改" : "确认绑定"}</button></div></footer></form></>;
  if (inline) return editor;
  return <Dialog.Root open={open} onOpenChange={(next) => { if (!busy) { setOpen(next); if (!next) setRecognizeOpen(false); } }}><Dialog.Trigger asChild><button type="button" className={compact ? "workspace-link-status binding-trigger " + (requirement.workspaceId ? "virtual" : "unlinked") : "quick-bind"} title={editing ? "编辑虚拟绑定" : "快速绑定仓库与分支"} aria-label={editing ? "虚拟关联，点击编辑绑定" : requirement.workspaces?.length ? "添加虚拟 Workspace" : "未关联，点击快速绑定"}>{compact ? (virtualId ? "虚拟关联" : "未关联") : (editing ? "编辑虚拟绑定" : requirement.workspaces?.length ? "添加虚拟 Workspace" : "快速绑定")}</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content workspace-editor">{editor}</Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function Requirements() {
  const { id } = useParams();
  if (id) return <RequirementDetail id={id}/>;
  return <RequirementsList/>;
}

function requirementMatches(item: Requirement, keyword: string) {
  if (!keyword) return true;
  const versions = (item.versions || []).flatMap((version) => [version.name, version.releaseDate || ""]);
  return [item.key, item.title, item.workspaceSlug || "", ...versions].join("\n").toLowerCase().includes(keyword);
}

function RequirementsList() {
  const { data = [], error } = query<Requirement[]>(["requirements"], "/requirements");
  const [search, setSearch] = useState("");
  const keyword = search.trim().toLowerCase();
  const items = useMemo(() => data.filter((item) => requirementMatches(item, keyword)), [data, keyword]);
  return <section className="page enter requirement-list-page"><div className="page-heading"><Search showShortcut={false} value={search} onChange={setSearch} placeholder="搜索编号、标题或 Workspace"/><div className="workspace-actions"><ImportRequirementsDialog/><NewRequirementDialog/></div></div>{error ? <ErrorState error={error}/> : <div className="list-panel">{items.length ? items.map((item) => <div className="requirement-list-entry" key={item.id}><div className="list-row"><Link className="key" to={'/requirements/' + item.id}>{item.key}</Link><div><Link className="requirement-title-link" to={'/requirements/' + item.id}><strong>{item.title}</strong></Link><span className="requirement-workspace-meta">{(item.workspaces?.length === 1 && item.workspaces[0].kind === "virtual") || !item.workspaces?.length ? <VirtualWorkspaceDialog requirement={item} compact/> : <span className="workspace-link-status linked">已关联</span>}<small className="requirement-workspace-name">{item.workspaces?.length ? item.workspaces.map((workspace) => workspace.slug).join("、") : "待创建或绑定 Workspace"}</small><small className="requirement-repository-count">· {item.repositoryCount ?? 0} 仓库</small></span></div><div className="requirement-schedule-actions"><ScheduleRequirementDialog requirement={item} tagTrigger/></div><Link className="requirement-detail-arrow" aria-label={'查看需求 ' + item.key} to={'/requirements/' + item.id}><Icon name="arrow"/></Link></div></div>) : <Empty title={keyword ? "没有匹配的需求" : "还没有需求"} detail={keyword ? "试试编号、标题、Workspace 或发布日期。" : "创建或导入需求后，可以快速绑定团队仓库与分支。"}/>}</div>}</section>;
}

function BindWorkspaceDialog({ requirementId, workspaceId }: { requirementId?: string; workspaceId?: string }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const choices = useQuery({ queryKey: [requirementId ? "workspaces" : "requirements"], queryFn: () => api<Array<Workspace & Requirement>>(requirementId ? "/workspaces" : "/requirements"), enabled: open });
  const mutation = useMutation({
    mutationFn: () => api("/requirements/" + (requirementId || selected) + "/workspace", { method: "PUT", body: JSON.stringify({ workspaceId: workspaceId || selected }) }),
    onSuccess: async () => { await client.invalidateQueries(); setOpen(false); },
  });
  const items = (choices.data || []).filter((item) => !(requirementId && item.requirementId) && JSON.stringify(item).toLowerCase().includes(search.toLowerCase()));
  return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Trigger asChild><button type="button">{requirementId ? "绑定已有 Workspace" : "关联需求"}</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content"><Dialog.Title>{requirementId ? "绑定已有 Workspace" : "关联已有需求"}</Dialog.Title><Dialog.Description>一个 Workspace 只属于一个需求，一个需求可以关联多个 Workspace。已有关联的 Workspace 不会出现在列表中。</Dialog.Description><input placeholder="搜索名称或编号" value={search} onChange={(e) => setSearch(e.target.value)}/><div className="binding-options">{items.map((item) => <label className="simple-option" key={item.id}><input type="radio" name="binding" checked={selected === item.id} onChange={() => setSelected(item.id)}/><span>{requirementId ? item.slug : item.key + " · " + item.title}<small>{requirementId ? item.filePath : item.workspaceSlug}</small></span></label>)}</div>{!items.length && <p>{requirementId ? "没有可绑定的 Workspace。已关联其他需求的 Workspace 不会出现。" : "没有可关联的需求。"}</p>}{choices.error && <ErrorState error={choices.error}/>} {mutation.error && <ErrorState error={mutation.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button>取消</button></Dialog.Close><button className="primary" disabled={!selected || mutation.isPending} onClick={() => mutation.mutate()}>{mutation.isPending ? "绑定中" : "确认绑定"}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function workspaceSlugFrom(requirement: Requirement) {
  const base = "requirement-" + (requirement.key.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/\.{2,}/g, "-").replace(/^requirements?-/, "").slice(0, 64) || "workspace");
  const used = new Set((requirement.workspaces || []).map((item) => item.slug));
  if (!used.has(base)) return base;
  let index = 2;
  while (used.has(base + "-" + index) && index < 100) index += 1;
  return base + "-" + index;
}

function draftsFromRequirement(requirement?: Requirement | null) {
  return (requirement?.repositories || []).map((repo) => ({ repositoryId: repo.repositoryId, branch: repo.branch || "", mode: repo.mode || "worktree", fromRef: repo.fromRef || "" }));
}

function OptionalRequirementField({ busy, selected, onPick, onClear }: { busy: boolean; selected: Requirement | null; onPick: (id: string) => void; onClear: () => void }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState("");
  const requirements = query<Requirement[]>(["requirements"], "/requirements");
  const items = (requirements.data || []).filter((item) => [item.key, item.title, item.workspaceSlug || ""].join(" ").toLowerCase().includes(search.toLowerCase()));
  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) return;
    setSearch("");
    setPicked(selected?.id || "");
  }
  return <>
    <div className="we-requirement-link">
      <button type="button" disabled={busy} onClick={() => changeOpen(true)}>{selected ? selected.key + " · " + selected.title : "选择需求"}</button>
      {selected && <button type="button" disabled={busy} onClick={onClear}>清除</button>}
    </div>
    <Dialog.Root open={open} onOpenChange={changeOpen}><Dialog.Portal><Dialog.Overlay className="dialog-overlay we-requirement-overlay"/><Dialog.Content className="dialog-content we-requirement-dialog">
      <Dialog.Title>选择需求</Dialog.Title>
      <Dialog.Description>创建后关联该需求。需求已有 Workspace 时会再增加一个，不改写已有仓库映射。可不选。</Dialog.Description>
      <input placeholder="搜索编号或标题" value={search} onChange={(event) => setSearch(event.target.value)} disabled={busy}/>
      <div className="binding-options">{items.map((item) => <label className="simple-option" key={item.id}><input type="radio" name="create-requirement" checked={picked === item.id} disabled={busy} onChange={() => setPicked(item.id)}/><span>{item.key} · {item.title}</span></label>)}</div>
      {!items.length && <p>{requirements.isLoading ? "加载需求…" : "没有可关联的需求。"}</p>}
      {requirements.error && <ErrorState error={requirements.error}/>}
      <div className="dialog-actions"><Dialog.Close asChild><button type="button">取消</button></Dialog.Close><button type="button" className="primary" disabled={!picked || busy} onClick={() => { onPick(picked); setOpen(false); }}>确认</button></div>
    </Dialog.Content></Dialog.Portal></Dialog.Root>
  </>;
}

function CreateWorkspaceDialog({ requirement, onCreated, materialize = false, sourceWorkspaceId, inline = false, onClose }: { requirement?: Requirement; onCreated: (jobId: string) => void; materialize?: boolean; sourceWorkspaceId?: string; inline?: boolean; onClose?: () => void }) {
  type Draft = WorkspaceSelectionDraft & { subpath?: string };
  const [open, setOpen] = useState(false);
  const repos = query<Repository[]>(["repositories"], "/repositories");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [activeId, setActiveId] = useState("");
  const [search, setSearch] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [linked, setLinked] = useState<Requirement | null>(null);
  const mutation = useMutation({
    mutationFn: (body: unknown) => api<{ jobId: string }>(requirement ? "/requirements/" + requirement.id + "/workspace" : "/workspaces", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: ({ jobId }) => { onCreated(jobId); setOpen(false); onClose?.(); },
  });
  const pick = useMutation({
    mutationFn: (id: string) => api<Requirement>("/requirements/" + id),
    onSuccess: (detail) => {
      setLinked(detail);
      setSlug((value) => value.trim() ? value : workspaceSlugFrom(detail));
      setDescription((value) => value.trim() ? value : detail.title);
      setDrafts((items) => items.length ? items : draftsFromRequirement(detail));
      setActiveId((current) => current || detail.repositories[0]?.repositoryId || "");
    },
  });
  const creating = mutation.isPending;
  const busy = creating;
  const expectedRepos = requirement || linked;
  const active = drafts.find((draft) => draft.repositoryId === activeId);
  const repository = repos.data?.find((repo) => repo.id === activeId);
  function reset(next: boolean) {
    if (creating) return;
    setOpen(next);
    if (!next) return;
    const initial = draftsFromRequirement(requirement);
    setDrafts(initial);
    setActiveId(initial[0]?.repositoryId || "");
    setSearch("");
    setSlug(requirement ? workspaceSlugFrom(requirement) : "");
    setDescription(requirement?.title || "");
    setLinked(null);
    mutation.reset();
    pick.reset();
  }
  const inlineReady = useRef(false);
  useEffect(() => {
    if (!inline || inlineReady.current) return;
    inlineReady.current = true;
    reset(true);
  }, [inline, requirement?.id]);
  function update(changes: Partial<Draft>) { setDrafts((items) => items.map((item) => item.repositoryId === activeId ? { ...item, ...changes } : item)); }
  function remove(id: string) { setDrafts((items) => items.filter((item) => item.repositoryId !== id)); if (activeId === id) setActiveId(drafts.find((item) => item.repositoryId !== id)?.repositoryId || ""); }
  function select(repo: Repository, checked: boolean) {
    if (!checked) { remove(repo.id); return; }
    const expected = expectedRepos?.repositories.find((item) => item.repositoryId === repo.id);
    setDrafts((items) => [...items, { repositoryId: repo.id, branch: expected?.branch || "", fromRef: expected?.fromRef || "", mode: expected?.mode || "worktree", subpath: repo.subpath || "" }]);
    setActiveId(repo.id);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    mutation.mutate({ ...(requirement ? { materialize, ...(materialize ? { sourceWorkspaceId } : {}) } : { requirementId: linked?.id }), slug: slug.trim(), description, repositories: drafts.map((draft) => ({ repositoryId: draft.repositoryId, branch: draft.branch.trim(), fromRef: draft.fromRef.trim(), mode: draft.mode, subpath: (draft.subpath ?? repos.data?.find((repo) => repo.id === draft.repositoryId)?.subpath ?? "").trim() })) });
  }
  const editor = <><header className="we-header"><div><Dialog.Title>{materialize ? "加载虚拟 Workspace 到本地" : "创建 Workspace"}</Dialog.Title><Dialog.Description>{materialize ? "确认仓库来源与分支，拉取远端后创建本地资源。保留需求关联及已有资源。" : "选择挂载仓库，再配置创建方式与分支。"}</Dialog.Description></div></header><form onSubmit={submit}>{!requirement && !materialize && <OptionalRequirementField busy={creating || pick.isPending} selected={linked} onPick={(id) => pick.mutate(id)} onClear={() => { setLinked(null); pick.reset(); }}/>}<fieldset className="we-basics" disabled={busy}><label>Workspace 名称<input name="slug" value={slug} onChange={(event) => setSlug(event.target.value)} pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,79}" required/><small>支持字母、数字、点、下划线和短横线</small></label><label>描述<input name="description" value={description} onChange={(event) => setDescription(event.target.value)}/></label></fieldset><WorkspaceSelectionPreview drafts={drafts.map((draft) => ({ ...draft, branch: draft.branch || (draft.mode === "checkout" ? draft.fromRef : ""), branchAction: draft.fromRef ? "create" : "existing" }))} repositories={repos.data || []} activeId={activeId} busy={busy} setActiveId={setActiveId} onRemove={remove}/><div className="we-body"><WorkspaceRepositoryPicker repositories={repos.data || []} loading={repos.isLoading} drafts={drafts} activeId={activeId} busy={busy} search={search} setSearch={setSearch} setActiveId={setActiveId} select={select}/><section className="we-config">{active && repository ? <><div className="we-config-heading"><Icon name="repo"/><div><h3>{repository.alias}</h3><p title={repository.path}>{repository.path || "请先到仓库管理中配置本地来源"}</p></div></div><fieldset disabled={busy} className="we-fields"><label>挂载方式<select aria-label="挂载方式" value={active.mode} onChange={(event) => update({ mode: event.target.value })}><option value="checkout">Checkout · 独立仓库副本</option><option value="worktree">Worktree · 共享 Git 对象</option></select><small>{active.mode === "worktree" ? "共享源仓库的 Git 数据；目标分支不能被其他 Worktree 占用。" : "独立工作目录，不改变源仓库当前分支。"}</small></label><label>目标分支<input value={active.branch} onChange={(event) => update({ branch: event.target.value })} placeholder="例如 feature/order-detail"/><small>Worktree 需填写目标分支；Checkout 留空时使用 From Branch。</small></label><label>From Branch<input value={active.fromRef} onChange={(event) => update({ fromRef: event.target.value })} placeholder="例如 origin/main"/></label><details className="we-advanced"><summary>高级选项</summary><label>Subpath<input value={active.subpath ?? repository.subpath ?? ""} onChange={(event) => update({ subpath: event.target.value })} placeholder="可选，相对目录"/><small>仅挂载仓库中的指定子目录。</small></label></details></fieldset></> : <div className="we-empty"><Icon name="repo"/><h3>选择一个仓库</h3><p>勾选左侧仓库，配置它的挂载方式与分支。</p></div>}</section></div><div className="we-feedback">{repos.error && <ErrorState error={repos.error}/>} {pick.error && <ErrorState error={pick.error}/>} {mutation.error && <ErrorState error={mutation.error}/>}</div><footer className="we-footer"><small>{materialize ? "未配置本地来源的仓库，请先到仓库管理中补全。" : requirement ? "创建后自动关联当前需求。该需求已有 Workspace 时会再增加一个。" : linked ? "创建后将与 " + linked.key + " 关联，不改写该需求已有仓库映射。" : "创建本地目录与 .code-workspace；不会自动关联需求，可稍后在详情中绑定。"}</small><div><Dialog.Close asChild><button type="button" disabled={busy}>取消</button></Dialog.Close><button className="primary" disabled={!drafts.length || creating || repos.isLoading || Boolean(repos.error)}>{creating ? "提交中" : materialize ? "确认加载到本地" : "创建 Workspace"}</button></div></footer></form></>;
  if (inline) return editor;
  return <Dialog.Root open={open} onOpenChange={reset}><Dialog.Trigger asChild><button className="primary">{materialize ? "加载到本地" : "创建 Workspace"}</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content workspace-editor workspace-creator">{editor}</Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function RequirementNumberDialog({ requirement }: { requirement: Requirement }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const mutation = useMutation({ mutationFn: () => api("/requirements/" + requirement.id, { method: "PATCH", body: JSON.stringify({ key: "#" + value.trim().replace(/^#/, "") }) }), onSuccess: async () => { await client.invalidateQueries(); setOpen(false); } });
  return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Trigger asChild><button type="button">补录编号</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content"><Dialog.Title>补录需求编号</Dialog.Title><Dialog.Description>替换临时编号，需求内容、Workspace 和版本关联均保留。</Dialog.Description><form onSubmit={(event) => { event.preventDefault(); mutation.mutate(); }}><label>正式编号<input value={value} onChange={(e) => setValue(e.target.value)} placeholder="#31584" pattern="#?[0-9]+" required/></label>{mutation.error && <ErrorState error={mutation.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button type="button">取消</button></Dialog.Close><button className="primary" disabled={mutation.isPending}>保存编号</button></div></form></Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function DeleteRequirementDialog({ requirement }: { requirement: Requirement }) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const client = useQueryClient();
  const navigate = useNavigate();
  const published = requirement.versions?.find((version) => version.publishedAt);
  const deletion = useMutation({
    mutationFn: () => api<{ deleted: boolean }>("/requirements/" + requirement.id, { method: "DELETE", body: JSON.stringify({ confirmation }) }),
    onSuccess: result => {
      if (result.deleted) { setOpen(false); client.invalidateQueries(); navigate("/requirements", { replace: true }); }
    },
  });
  return <Dialog.Root open={open} onOpenChange={value => { if (!deletion.isPending) { setOpen(value); setConfirmation(""); deletion.reset(); } }}>
    <Dialog.Trigger asChild><button className="repository-delete">删除需求</button></Dialog.Trigger>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content">
      <Dialog.Title>删除需求</Dialog.Title>
      <Dialog.Description>删除需求 {requirement.key} 及其验收项、预期仓库映射和版本关联。关联的本地 Workspace 会保留并解除绑定；虚拟 Workspace 会一并删除。</Dialog.Description>
      {published && <p role="alert">已发布批次 {published.name} 不能删除需求。</p>}
      <label>输入 {requirement.key} 确认<input value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" disabled={deletion.isPending || Boolean(published)}/></label>
      {deletion.error && <ErrorState error={deletion.error}/>}
      <div className="dialog-actions"><Dialog.Close asChild><button disabled={deletion.isPending}>取消</button></Dialog.Close><button className="repository-delete" disabled={deletion.isPending || Boolean(published) || confirmation !== requirement.key} onClick={() => deletion.mutate()}>{deletion.isPending ? "删除中…" : "确认删除"}</button></div>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>;
}

function AssociateWorkspaceDialog({ requirement, onCreated }: { requirement: Requirement; onCreated: (jobId: string) => void }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"existing" | "record" | "local">("existing");
  const [local, setLocal] = useState(false);
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const choices = useQuery({ queryKey: ["workspaces"], queryFn: () => api<Workspace[]>("/workspaces"), enabled: open && mode === "existing" });
  const bind = useMutation({
    mutationFn: () => api("/requirements/" + requirement.id + "/workspace", { method: "PUT", body: JSON.stringify({ workspaceId: selected }) }),
    onSuccess: async () => { await client.invalidateQueries(); setOpen(false); },
  });
  const items = (choices.data || []).filter((item) => !item.requirementId && JSON.stringify(item).toLowerCase().includes(search.toLowerCase()));
  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) return;
    setMode("existing");
    setLocal(false);
    setSelected("");
    setSearch("");
    bind.reset();
  }
  function chooseLocal(checked: boolean) {
    setLocal(checked);
    setMode(checked ? "local" : "record");
  }
  return <Dialog.Root open={open} onOpenChange={changeOpen}><Dialog.Trigger asChild><button type="button" className="primary">关联 Workspace</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className={mode === "existing" ? "dialog-content associate-workspace" : "dialog-content workspace-editor workspace-creator associate-workspace"}><div className="associate-switch" role="tablist" aria-label="关联方式"><button type="button" aria-pressed={mode === "existing"} onClick={() => setMode("existing")}>已有 Workspace</button><button type="button" aria-pressed={mode !== "existing"} onClick={() => setMode(local ? "local" : "record")}>新建</button>{mode !== "existing" && <label><input type="checkbox" checked={local} onChange={(event) => chooseLocal(event.target.checked)}/>创建本地目录</label>}</div>{mode === "existing" ? <><Dialog.Title>关联 Workspace</Dialog.Title><Dialog.Description>选择一个尚未关联需求的 Workspace。一个需求可以关联多个 Workspace。</Dialog.Description><input placeholder="搜索 Workspace" value={search} onChange={(event) => setSearch(event.target.value)}/><div className="binding-options">{items.map((item) => <label className="simple-option" key={item.id}><input type="radio" name="binding" checked={selected === item.id} onChange={() => setSelected(item.id)}/><span>{item.slug}<small>{item.kind === "virtual" ? "虚拟 Workspace" : item.filePath}</small></span></label>)}</div>{!items.length && <p>{choices.isLoading ? "加载 Workspace…" : "没有可绑定的 Workspace。可以改为新建。"}</p>}{choices.error && <ErrorState error={choices.error}/>}{bind.error && <ErrorState error={bind.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button type="button">取消</button></Dialog.Close><button type="button" className="primary" disabled={!selected || bind.isPending} onClick={() => bind.mutate()}>{bind.isPending ? "关联中" : "确认关联"}</button></div></> : mode === "record" ? <VirtualWorkspaceDialog requirement={requirement} createOnly inline onClose={() => setOpen(false)}/> : <CreateWorkspaceDialog requirement={requirement} inline onCreated={onCreated} onClose={() => setOpen(false)}/>}</Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function RequirementMountList({ repos, modeFor }: { repos: RepoRef[]; modeFor: (repo: RepoRef) => string }) {
  return <ul className="requirement-mount-list">{repos.map((repo, index) => <li key={(repo.repositoryId || repo.alias) + index} title={repo.fromRef ? "基线 " + repo.fromRef : undefined}><strong>{repo.alias}</strong><code>{repo.branch || "未记录分支"}</code><span className="repo-mode-pill">{modeFor(repo)}</span></li>)}</ul>;
}
function RequirementWorkspacePanel({ data, jobId }: { data: Requirement; jobId: string }) {
  const linked = data.workspaces?.length ? data.workspaces : data.workspace ? [data.workspace] : [];
  return <article className="panel requirement-workspace-panel">{jobId && <JobPanel variant="card" jobId={jobId}/>}{linked.length ? <><div className="panel-heading"><h3>关联 Workspace <small>{linked.length}</small></h3></div><div className="requirement-workspace-list">{linked.map((workspace) => {
    const repos = workspace.repositories || [];
    const description = workspace.description?.trim() || "未添加说明";
    return <section className="requirement-workspace-item" key={workspace.id}><div className="requirement-workspace-row"><div className="requirement-workspace-title"><strong title={workspace.slug}>{workspace.slug}</strong><span className={"workspace-kind-pill " + (workspace.kind === "virtual" ? "virtual" : "local")}>{workspace.kind === "virtual" ? "虚拟" : isSharedMode() && !workspace.deviceOnline ? "本地 · 离线" : "本地"}</span></div><Link to={"/workspaces/" + workspace.id}>查看 <Icon name="arrow"/></Link></div><p className="requirement-workspace-path" title={description}>{description}</p>{repos.length ? <RequirementMountList repos={repos} modeFor={(repo) => workspace.kind === "virtual" ? "虚拟" : repo.fromMode || repo.mode || "未记录模式"}/> : <p className="requirement-workspace-empty">暂无仓库挂载</p>}<AgentSessionList workspaceId={workspace.id} virtual={workspace.kind === "virtual"} embedded/></section>;
  })}</div>{data.repositories.length > 0 && <details className="expected-repositories"><summary>预期仓库映射 <span>{data.repositories.length}</span></summary><RequirementMountList repos={data.repositories} modeFor={(repo) => repo.mode || "未记录模式"}/></details>}</> : data.repositories.length ? <><div className="panel-heading"><h3>预期仓库映射 <small>{data.repositories.length}</small></h3></div><RequirementMountList repos={data.repositories} modeFor={(repo) => repo.mode || "未记录模式"}/></> : <><div className="panel-heading"><h3>关联 Workspace</h3></div><p>尚未关联 Workspace。可以从右上角关联已有 Workspace，或新建一个。</p></>}</article>;
}
function RequirementDetail({ id }: { id: string }) {
  const { data, error } = query<Requirement>(["requirement", id], "/requirements/" + id);
  const [jobId, setJobId] = useState("");
  if (error) return <ErrorState error={error}/>;
  if (!data) return <div className="skeleton detail"/>;
  return <section className="enter unified-detail requirement-detail requirement-focused"><ArchivedNotice archivedAt={data.archivedAt}/><div className="workspace-breadcrumb"><Link to="/requirements">需求</Link><span>/</span><span>{data.key}</span></div><div className="detail-hero"><div><div className="eyebrow">{data.key}{!data.archivedAt && data.key.startsWith("DRAFT-") && <RequirementNumberDialog requirement={data}/>}</div><h1>{data.title}</h1><div className="requirement-release-meta">{data.versions?.length ? data.versions.map((version) => <Link className="requirement-release-badge" key={version.id} to={"/versions/" + version.id}><Icon name="tag"/><strong>{version.name}</strong><span>{version.releaseDate ? "发布 " + version.releaseDate : "发布日期待定"}</span></Link>) : <Link className="requirement-release-unlinked" to="/versions/unscheduled">待排期</Link>}<span className="requirement-updated-at">更新于 {formatTime(data.updatedAt)}</span></div></div>{!data.archivedAt && <div className="workspace-actions"><AssociateWorkspaceDialog requirement={data} onCreated={setJobId}/><DeleteRequirementDialog requirement={data}/></div>}</div><div className="unified-main"><article className="panel prose"><div className="panel-heading"><h3>需求内容</h3></div><p>{data.contentMd || "尚未填写需求内容。"}</p></article><RequirementWorkspacePanel data={data} jobId={jobId}/></div></section>;
}

function Versions() {
  const { id } = useParams();
  return id ? <VersionDetail id={id}/> : <VersionList/>;
}
function UnscheduledVersion() {
  const { data, error, isLoading } = query<Requirement[]>(["requirements"], "/requirements");
  const [search, setSearch] = useState("");
  const [scheduled, setScheduled] = useState<{ id: string; name: string; key: string } | null>(null);
  const pending = (data || []).filter(item => !item.versions?.length);
  const items = pending.filter(item => [item.key, item.title, item.workspaceSlug].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  return <section className="page enter unified-detail unscheduled-detail"><div className="workspace-breadcrumb"><Link to="/versions">版本</Link><span>/</span><span>待排期</span></div><div className="detail-hero"><div><div className="eyebrow">系统默认分组</div><h1>待排期</h1><p>未关联版本的需求自动汇总于此。解除版本关联后，需求会重新回到这里。</p></div><NewVersionDialog/></div>{scheduled && <ToastMessage>{scheduled.key + " 已关联 " + scheduled.name}</ToastMessage>}<div className="unified-main"><article className="panel"><div className="panel-heading"><h3>待排期需求 <small>{pending.length}</small></h3><input className="unscheduled-search" aria-label="搜索待排期需求" placeholder="搜索编号、标题或 Workspace" value={search} onChange={event => setSearch(event.target.value)}/></div>{error ? <ErrorState error={error}/> : isLoading ? <p>正在加载需求…</p> : items.length ? items.map(item => <div className="unscheduled-row" key={item.id}><Link className="relation-card unscheduled-requirement" to={"/requirements/" + item.id}><div><b>{item.key}</b><span><strong>{item.title}</strong><small>{item.workspaceSlug ? "Workspace · " + item.workspaceSlug : "尚未关联 Workspace"} · {item.repositoryCount || 0} 个仓库</small></span></div><Icon name="arrow"/></Link><ScheduleRequirementDialog requirement={item} onScheduled={version => setScheduled({ ...version, key: item.key })}/></div>) : <Empty title={pending.length ? "没有匹配的需求" : "暂无待排期需求"} detail={pending.length ? "试试其他编号或关键词。" : "新建需求或解除版本关联后，会自动出现在这里。"}/>}</article></div></section>;
}

function JobPanel({ jobId, onDone, variant = "inline" }: { jobId: string; onDone?: (job: Job) => void; variant?: "inline" | "card" }) {
  const client = useQueryClient();
  const notified = useRef("");
  const logsRef = useRef<HTMLDivElement>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const { data, error } = useQuery({ queryKey: ["job", jobId], queryFn: () => api<Job>("/jobs/" + jobId), refetchInterval: (result) => JOB_DONE.has(String(result.state.data?.state)) ? false : 800 });
  const logs = data?.logs || [];
  useEffect(() => {
    if (data && JOB_DONE.has(data.state) && notified.current !== jobId) {
      notified.current = jobId;
      notify(data.error || logs.at(-1) || (data.state === "succeeded" ? "操作已完成" : "任务未完成"), data.state === "succeeded" ? "success" : "error", "job:" + jobId);
      if (data.state === "succeeded") { void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "job" }); onDone?.(data); }
    }
  }, [data, jobId, client, onDone, logs]);
  useEffect(() => { if (logsOpen && logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight; }, [logsOpen, logs]);
  if (data && JOB_DONE.has(data.state)) return null;
  const state = data?.state || "pending";
  const slug = data?.input?.slug || "正在创建";
  const progress = <button type="button" className="job-progress" aria-expanded={logsOpen} aria-controls={"job-logs-" + jobId} onClick={() => setLogsOpen((open) => !open)}><i className={state}/><strong>{jobStateLabel(state)}</strong><span>{logs.at(-1) || "等待开始"}</span><small>{logsOpen ? "收起日志" : "查看日志"}</small></button>;
  const details = logsOpen ? <div className="job-logs" id={"job-logs-" + jobId} ref={logsRef}>{logs.map((line, index) => <code key={index}>{line}</code>)}{data?.error && <p role="alert">{data.error}</p>}{!logs.length && !data?.error && <code>暂无日志</code>}</div> : null;
  if (variant === "card") return <article className={"workspace-card workspace-creating-card" + (logsOpen ? " logs-open" : "")}><div className="card-top workspace-card-heading"><h2 title={slug}>{slug}</h2><span className="workspace-kind-badge creating">创建中</span></div><p>正在准备本地仓库与分支</p>{progress}{details}{Boolean(error) && <ErrorState error={error}/>}</article>;
  return <article className="job-panel">{progress}{details}{Boolean(error) && <ErrorState error={error}/>}</article>;
}

function VersionRequirementsDialog({ version }: { version: Version }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const requirements = useQuery({ queryKey: ["requirements"], queryFn: () => api<Requirement[]>("/requirements"), enabled: open });
  const mutation = useMutation({
    mutationFn: () => api<Version>("/versions/" + version.id + "/requirements", { method: "PUT", body: JSON.stringify({ requirementIds: selected }) }),
    onSuccess: async (updated) => {
      client.setQueryData(["version", version.id], updated);
      await client.invalidateQueries();
      setOpen(false);
    },
  });
  function changeOpen(next: boolean) {
    if (mutation.isPending) return;
    if (next) { setSelected((version.requirements || []).map((item) => item.id)); setSearch(""); mutation.reset(); }
    setOpen(next);
  }
  const items = (requirements.data || []).filter((item) => !item.versions?.some(v => v.id !== version.id)).filter((item) => (item.key + " " + item.title).toLowerCase().includes(search.toLowerCase()));
  return <Dialog.Root open={open} onOpenChange={changeOpen}><Dialog.Trigger asChild><button type="button">管理需求</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content"><Dialog.Title>管理版本需求</Dialog.Title><Dialog.Description>一个需求只能关联一个版本。取消勾选可解除关联，需求和 Workspace 均保留。</Dialog.Description><input aria-label="搜索需求" placeholder="搜索需求编号或标题" value={search} onChange={(event) => setSearch(event.target.value)} disabled={mutation.isPending}/><p>已选 {selected.length} 个需求</p><div className="binding-options">{items.map((item) => <label className="simple-option" key={item.id}><input type="checkbox" checked={selected.includes(item.id)} disabled={mutation.isPending || Boolean(item.versions?.some(v => v.id !== version.id))} onChange={(event) => setSelected((ids) => event.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id))}/><span>{item.key} · {item.title}{item.versions?.some(v => v.id !== version.id) && <small className="version-owner-hint">已关联 {item.versions.filter(v => v.id !== version.id).map(v => v.name).join("、")}，请先解除原关联</small>}</span></label>)}</div>{requirements.isLoading && <p>正在加载需求…</p>}{!requirements.isLoading && !requirements.error && !items.length && <p>没有匹配的需求</p>}{requirements.error && <ErrorState error={requirements.error}/>} {mutation.error && <ErrorState error={mutation.error}/>}<small>变更后请重新执行版本审查；历史审查报告保留原快照。</small><div className="dialog-actions"><Dialog.Close asChild><button disabled={mutation.isPending}>取消</button></Dialog.Close><button className="primary" disabled={mutation.isPending || requirements.isLoading || Boolean(requirements.error)} onClick={() => mutation.mutate()}>{mutation.isPending ? "保存中" : "保存关联"}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function VersionAuditProgress({ versionId }: { versionId: string }) {
  type Progress = { jobId: string; runId: string; state: string; error?: string; logs: string[]; result: string | null; total: number; fetched: number; reviewing: boolean; delivery: { state: string; message: string } | null; workspaceFile: string | null };
  const [open,setOpen]=useState(false);
  const client=useQueryClient();
  const progress=useQuery({queryKey:["audit-progress",versionId],queryFn:()=>api<Progress|null>("/versions/"+versionId+"/audit-progress"),refetchInterval:(q)=>open||["pending","running"].includes(q.state.data?.state||"")?1500:false});
  const start=useMutation({mutationFn:()=>api<{jobId:string}>("/versions/"+versionId+"/audits",{method:"POST",body:"{}"}),onSuccess:()=>{setOpen(true);client.invalidateQueries({queryKey:["audit-progress",versionId]});}});
  const data=progress.data,active=start.isPending||Boolean(data&&["pending","running"].includes(data.state)),finished=data?.state==="succeeded",failed=Boolean(data&&["failed","cancelled","interrupted"].includes(data.state));
  useEffect(()=>{if(data&&!["pending","running"].includes(data.state)){client.invalidateQueries({queryKey:["integrity-reports",versionId]});client.invalidateQueries({queryKey:["version",versionId]});}},[data?.state,data?.runId,versionId,client]);
  const sent=data?.delivery?.state==="sent";
  const stages=[
    {title:"拉取 version-workspace",text:data?.total?`${data.fetched} / ${data.total} 个仓库快照已获取`:"准备独立审查目录与远端分支快照",state:data?.total&&data.fetched===data.total?"done":failed||finished?"warning":"active"},
    {title:finished?"审查结束":"审查中",text:"逐仓库对照 staging，检查版本内提交是否进入及是否多出清单外变更",state:finished?"done":failed?"warning":data?.reviewing?"active":"waiting"},
    {title:finished?"已完成":failed?"未完成":"生成报告",text:finished?"检查结论："+data?.result+"；完成不代表发布通过":failed?"任务异常或中断，请查看日志":"保存报告与固定 SHA 快照",state:finished?"done":failed?"warning":"waiting"},
    {title:sent?"已推送通知":"推送通知",text:sent?"平台已确认接收":data?.delivery?data.delivery.message:finished?"等待手动预览并确认发送":"审查完成后可发送",state:sent?"done":data?.delivery&&data.delivery.state!=="pending"?"warning":"waiting"}
  ];
  return <><button className="primary" disabled={start.isPending||progress.isLoading} onClick={()=>{setOpen(true);if(!data&&!start.isPending)start.mutate();}}>{data||start.isPending?"查看进度":"版本审查"}</button><Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content audit-progress-dialog"><Dialog.Title>版本审查进度</Dialog.Title><Dialog.Description>独立拉取、逐仓库检查、保存报告，通知由你确认后发送。关闭窗口不会停止任务。</Dialog.Description>{progress.error&&<ErrorState error={progress.error}/>} {start.error&&<ErrorState error={start.error}/>}<ol className="audit-progress-steps">{stages.map((stage,index)=><li key={index} className={"audit-step "+stage.state}><span className="audit-step-number">{stage.state==="done"?"✓":index+1}</span><div><strong>{stage.title}</strong><p>{stage.text}</p></div></li>)}</ol>{data?.error&&<p role="alert">{data.error}</p>}{data?.workspaceFile&&<p className="integrity-path">Workspace：{data.workspaceFile}</p>}<details open={active}><summary>运行日志</summary><pre className="audit-progress-log">{data?.logs.join("\n")||"正在准备任务…"}</pre></details><div className="dialog-actions"><Dialog.Close asChild><button type="button">关闭</button></Dialog.Close>{finished&&data&&<ReportNotificationDialog reportId={data.runId}/>}<button type="button" disabled={active} onClick={()=>start.mutate()}>{data?"重新审查":"开始审查"}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root></>;
}

function AggregatedRepositoryReview({ version }: { version: Version }) {
  type Report = { id: string; result: string; createdAt: string; stale: boolean; analysis?: ReportAnalysis };
  const reports = query<Report[]>(["integrity-reports", version.id], "/versions/" + version.id + "/integrity-reports");
  const registry = query<Repository[]>(["repositories"], "/repositories");
  const report = reports.data?.[0];
  const historical = false;
  const usable = Boolean(report && !report.stale && !historical && report.analysis && report.analysis.formatVersion >= 4);
  const clean = (name: string) => name.replace(/^refs\/remotes\/origin\//, "").replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  const isExcluded = (repo: Repository) => {
    const current = registry.data?.find(item => item.id === repo.id || item.alias === repo.alias);
    return Boolean(current?.reviewEnabled === 0 || current?.reviewEnabled === false || (!current && report?.analysis?.excludedRepositories.some(item => item.repositoryId === repo.id || item.alias === repo.alias)));
  };
  const orderedRepositories = [...(version.repositories || [])].sort((left, right) => Number(isExcluded(left)) - Number(isExcluded(right)));
  function statusIcon(state: "included" | "missing" | "outside" | "unknown", label: string) {
    return <span className={"aggregate-review-icon " + state} title={label} role="img" aria-label={label}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">{state === "included" ? <path d="m3 8 3 3 7-7"/> : state === "missing" ? <path d="m4 4 8 8M12 4l-8 8"/> : state === "outside" ? <path d="M8 3v10M3 8h10"/> : <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none"/>}</svg></span>;
  }
  const uncovered = report?.analysis?.uncoveredRequirements || [];
  return <article className="panel aggregate-review-panel"><div className="panel-heading aggregate-review-heading"><h3>聚合仓库</h3><div className="aggregate-review-heading-actions">{report && <span className={"aggregate-review-result " + (usable ? report.result === "PASS" ? "pass" : "fail" : "unknown")}>{report.stale ? "报告已过期" : historical ? "历史报告" : (report.analysis?.formatVersion || 0) < 4 ? "需重新审查" : reviewLabel(report.result)}</span>}{!version.archivedAt && <VersionAuditProgress versionId={version.id}/>}</div></div>

    {report && (!usable) && <p className="aggregate-review-note">{report.stale ? "版本范围或配置已变化，请重新审查。" : historical ? "当前选择历史报告，分支状态不作为当前结论。" : "旧报告不支持当前审查口径，请重新审查。"}</p>}
    {uncovered.length > 0 && <p className="aggregate-review-note" role="status">需求未配置仓库：{uncoveredRequirementText(uncovered)}</p>}
    {reports.error && <ErrorState error={reports.error}/>}
    <div className="aggregate-review-legend">{statusIcon("included", "版本内已包含")}已包含 {statusIcon("missing", "版本内未包含")}未包含 {statusIcon("outside", "非版本内")}非版本内</div>
    <div className="version-repository-groups">{orderedRepositories.map(repo => {
      const excluded = isExcluded(repo);
      const result = report?.analysis?.results.find(item => item.repositoryId === repo.id || item.alias === repo.alias);
      const failed = Boolean(result && result.status === "ERROR");
      const reason = excluded ? "不参与审查" : !report ? "未审查" : !usable ? "无有效当前审查结论" : failed ? result?.error || "检查失败" : result?.status === "CONFLICT" ? "staging 合入 production 冲突" : "未完成检查";
      return <div className="version-repository-group" key={repo.id || repo.alias}><div className="version-repository-heading"><span className="aggregate-repo-icon"><Icon name="repo"/></span>{repo.id ? <Link to={"/repositories/" + repo.id}>{repo.alias}</Link> : <strong>{repo.alias}</strong>}<small>{excluded ? "不参与审查" : failed ? "检查未完成" : result?.status === "CONFLICT" ? "合入 production 冲突" : (repo.branches?.length || 0) + " 个版本内分支"}</small></div><div className="version-branch-list">
        {repo.branches?.map(name => {
          const branch = result?.branches.find(item => clean(item.name) === clean(name));
          const known = usable && !excluded && !failed && Boolean(branch?.expectedCommits);
          const included = known && !branch?.missingCommits?.length;
          const missing = branch?.missingCommits || [];
          const missingText = missing.length <= 3 ? missing.map(sha => sha.slice(0, 7)).join("、") : missing.length + " 个提交";
          const label = known ? included ? "版本内已包含" : "版本内未包含（" + missingText + "）" : reason;
          return <div className="aggregate-branch aggregate-reviewed-branch" key={name} title={name + " · " + label}>{statusIcon(known ? included ? "included" : "missing" : "unknown", label)}<code>{name}</code></div>;
        })}
        {(repo.hasUnknownBranch || !repo.branches?.length) && <span className="muted">未记录分支</span>}
        {!excluded && result?.nonVersionEntries?.map(entry => <div className="aggregate-branch aggregate-reviewed-branch aggregate-outside-branch" key={entry.kind + ":" + (entry.name || entry.sha)} title={(entry.name || entry.sha) + " · " + (usable && !failed ? entry.reason : "历史记录，不代表当前结论")}>{statusIcon(usable && !failed ? "outside" : "unknown", usable && !failed ? "非版本内：" + entry.reason : "历史记录") }<code>{entry.name || entry.sha.slice(0, 12)}</code></div>)}
      </div></div>;
    })}{!version.repositories?.length && <p>尚无关联仓库</p>}</div></article>;
}

function UncoveredRequirementMark({ versionId, requirementId }: { versionId: string; requirementId: string }) {
  const reports = query<{ analysis?: ReportAnalysis }[]>(["integrity-reports", versionId], "/versions/" + versionId + "/integrity-reports");
  if (!reports.data?.[0]?.analysis?.uncoveredRequirements?.some(item => item.id === requirementId)) return null;
  return <small className="version-requirement-uncovered">未配置仓库</small>;
}

function VersionDetail({ id }: { id: string }) { const client = useQueryClient(); const { data, error } = query<Version>(["version", id], `/versions/${id}`); const [jobId, setJobId] = useState(""); const audit = useMutation({ mutationFn: () => api<{ jobId: string }>(`/versions/${id}/audits`, { method: "POST", body: "{}" }), onSuccess: ({ jobId }) => setJobId(jobId) }); if (error) return <ErrorState error={error}/>; if (!data) return <div className="skeleton detail"/>; return <section className="enter unified-detail version-detail"><ArchivedNotice archivedAt={data.archivedAt}/><div className="workspace-breadcrumb"><Link to="/versions">版本</Link><span>/</span><span>{data.name}</span></div><div className="detail-hero"><div><h1>{data.releaseDate || "日期待定"}</h1><p className="release-hero-number">{data.releaseDate ? data.name : "未编号"}{data.publishedAt ? " · 已发布" : ""}</p><p>{data.notesMd || "未添加版本说明"}</p><div className="version-overview"><span>需求 <strong>{data.requirements?.length || 0}</strong></span><span>仓库 <strong>{data.repositories?.length || 0}</strong></span><span>最近审查 <strong className={"result-text " + (data.latestAudit?.result || "")}>{data.latestAudit?.result || "未审查"}</strong></span></div></div><div className="workspace-actions">{!data.archivedAt && !data.publishedAt && <><NewVersionDialog version={data}/><SplitVersionDialog version={data}/><PublishVersionDialog version={data}/></>}{(data.publishedAt || data.archivedAt) && <ArchiveVersionDialog version={data}/>}</div></div><div className="unified-layout"><div className="unified-main"><article className="panel span-2"><div className="panel-heading"><h3>版本需求</h3>{!data.archivedAt && !data.publishedAt && <VersionRequirementsDialog version={data}/>}</div>{!data.requirements?.length && <p>尚未关联需求，点击“管理需求”添加。</p>}{data.requirements?.map((item) => <div className="version-requirement-row" key={item.id}><div className="version-requirement-heading"><Link className="version-requirement-key" to={`/requirements/${item.id}`}>{item.key}</Link><UncoveredRequirementMark versionId={data.id} requirementId={item.id}/></div><Link className="version-requirement-title" to={`/requirements/${item.id}`}>{item.title}</Link></div>)}</article>{audit.error && <ErrorState error={audit.error}/>}{jobId && <JobPanel jobId={jobId} onDone={() => { client.invalidateQueries({ queryKey: ["version", id] }); client.invalidateQueries({ queryKey: ["integrity-reports", id] }); }}/>}</div><aside className="version-repositories-column"><AggregatedRepositoryReview version={data}/></aside></div></section>; }

function NewRepositoryDialog({ trigger, embedded = false }: { trigger?: ReactNode; embedded?: boolean } = {}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const create = useMutation({
    mutationFn: (body: { alias: string; path: string; subpath: string; remoteUrl: string; reviewEnabled: boolean; commitCompareBranch: string }) => api<Repository>("/repositories", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: (repository) => { setOpen(false); void client.invalidateQueries({ queryKey: ["repositories"] }); notify("仓库已登记", "success"); if (!embedded) navigate("/repositories/" + repository.id); },
  });
  return <Dialog.Root open={open} onOpenChange={(value) => { if (!create.isPending) { setOpen(value); create.reset(); } }}><Dialog.Trigger asChild>{trigger ?? <button type="button" className="primary">新增仓库</button>}</Dialog.Trigger><Dialog.Portal><Dialog.Overlay className={embedded ? "dialog-overlay we-nested-overlay" : "dialog-overlay"}/><Dialog.Content className={embedded ? "dialog-content we-nested-dialog" : "dialog-content"}><Dialog.Title>新增仓库</Dialog.Title><Dialog.Description>登记仓库别名和来源，不克隆代码，也不创建本地目录。</Dialog.Description><form key={open ? "open" : "closed"} onSubmit={(event) => { event.preventDefault(); const form = new FormData(event.currentTarget); create.mutate({ alias: String(form.get("alias") || "").trim(), path: String(form.get("path") || "").trim(), subpath: String(form.get("subpath") || "").trim(), remoteUrl: String(form.get("remoteUrl") || "").trim(), reviewEnabled: form.get("reviewEnabled") === "on", commitCompareBranch: String(form.get("commitCompareBranch") || "").trim() }); }}><label>仓库别名<input name="alias" required placeholder="ms-price"/><small>仅支持字母、数字、点、下划线和短横线，保存后不可修改。</small></label><label>远程仓库地址<input name="remoteUrl" placeholder="https://host/team/repo.git 或 git@host:team/repo.git"/><small>支持 HTTPS / SSH，可仅登记远程地址；请勿填写密码或令牌。</small></label>{!isSharedMode() && <label>本地路径（可选）<PathPicker name="path"/></label>}<label>子目录<input name="subpath" placeholder="可选，相对仓库根目录"/></label><label>Commit 对比分支<input name="commitCompareBranch" required maxLength={200} defaultValue="production" placeholder="production 或 origin/main"/><small>Workspace 提交记录将拉取此远端分支的最新提交进行对比。</small></label><label className="repository-review-toggle"><input type="checkbox" name="reviewEnabled" defaultChecked/>参与版本审查</label>{create.error && <ErrorState error={create.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button type="button" disabled={create.isPending}>取消</button></Dialog.Close><button className="primary" disabled={create.isPending}>{create.isPending ? "保存中" : "确认新增"}</button></div></form></Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function RepositoryActions({ repository }: { repository: Repository }) {
  const client=useQueryClient(),navigate=useNavigate();
  const [edit,setEdit]=useState(false),[remove,setRemove]=useState(false),[confirmation,setConfirmation]=useState("");
  const save=useMutation({mutationFn:(body:{path:string;subpath:string;remoteUrl:string;reviewEnabled:boolean;commitCompareBranch:string})=>api("/repositories/"+repository.id,{method:"PATCH",body:JSON.stringify(body)}),onSuccess:()=>{setEdit(false);client.invalidateQueries();}});
  const deletion=useMutation({mutationFn:()=>api("/repositories/"+repository.id,{method:"DELETE",body:"{}"}),onSuccess:()=>{setRemove(false);client.invalidateQueries();navigate("/repositories");}});
  return <div className="workspace-actions"><Dialog.Root open={edit} onOpenChange={value=>{if(!save.isPending){setEdit(value);save.reset();}}}><Dialog.Trigger asChild><button>编辑仓库</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content"><Dialog.Title>编辑仓库</Dialog.Title><Dialog.Description>修改仓库来源，不移动本地文件，也不修改已有 Workspace 挂载路径。</Dialog.Description><form onSubmit={event=>{event.preventDefault();const form=new FormData(event.currentTarget);save.mutate({path:String(form.get("path")||"").trim(),subpath:String(form.get("subpath")||"").trim(),remoteUrl:String(form.get("remoteUrl")||"").trim(),reviewEnabled:form.get("reviewEnabled")==="on",commitCompareBranch:String(form.get("commitCompareBranch")||"").trim()});}}><label>仓库别名<input value={repository.alias} readOnly/><small>别名用于现有挂载和需求关联，暂不支持修改。</small></label><label>远程仓库地址<input name="remoteUrl" defaultValue={repository.remoteUrl||""} placeholder="https://host/team/repo.git 或 git@host:team/repo.git"/><small>支持 HTTPS / SSH，可仅登记远程地址；请勿填写密码或令牌。</small></label>{!isSharedMode() && <label>本地路径（可选）<PathPicker name="path" defaultValue={repository.path||""}/></label>}<label>子目录<input name="subpath" defaultValue={repository.subpath||""} placeholder="可选，相对仓库根目录"/></label><label>Commit 对比分支<input name="commitCompareBranch" required maxLength={200} defaultValue={repository.commitCompareBranch || "production"} placeholder="production 或 origin/main"/><small>Workspace 提交记录将拉取此远端分支的最新提交进行对比。</small></label><label className="repository-review-toggle"><input type="checkbox" name="reviewEnabled" defaultChecked={repository.reviewEnabled !== 0 && repository.reviewEnabled !== false}/>参与版本审查</label>{save.error&&<ErrorState error={save.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button type="button" disabled={save.isPending}>取消</button></Dialog.Close><button className="primary" disabled={save.isPending}>{save.isPending?"保存中":"保存修改"}</button></div></form></Dialog.Content></Dialog.Portal></Dialog.Root><Dialog.Root open={remove} onOpenChange={value=>{if(!deletion.isPending){setRemove(value);setConfirmation("");deletion.reset();}}}><Dialog.Trigger asChild><button className="repository-delete">删除仓库</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content"><Dialog.Title>删除仓库登记</Dialog.Title><Dialog.Description>仅移除工作台登记和仓库目录配置，不删除本地仓库、文件或远端仓库。有需求或 Workspace 引用时禁止删除。</Dialog.Description>{Boolean(repository.requirements?.length)&&<p role="alert">当前有 {repository.requirements?.length} 个关联需求，请先解除关联。</p>}<label>输入 {repository.alias} 确认<input value={confirmation} onChange={event=>setConfirmation(event.target.value)} autoComplete="off"/></label>{deletion.error&&<ErrorState error={deletion.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button disabled={deletion.isPending}>取消</button></Dialog.Close><button className="repository-delete" disabled={deletion.isPending||confirmation!==repository.alias||Boolean(repository.requirements?.length)} onClick={()=>deletion.mutate()}>{deletion.isPending?"删除中":"确认删除"}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root></div>;
}

function RepositoryRemoteAddress({ repository }: { repository: Repository }) {
  const detail = useQuery({ queryKey: ["repository", repository.id], queryFn: () => api<Repository>("/repositories/" + repository.id), enabled: !repository.remoteUrl && Boolean(repository.path) });
  const address = repository.remoteUrl || detail.data?.remoteUrl;
  return <p title={address || undefined}>{address || (detail.isFetching ? "正在读取远程地址…" : detail.error ? "远程地址读取失败" : "尚未配置远程地址")}</p>;
}

function RepositoryLabels({ repository }: { repository: Repository }) {
  const review = repository.reviewEnabled !== 0 && repository.reviewEnabled !== false;
  return <div className="repository-labels"><span className="repository-compare-label" title={"Commit 对比分支：origin/" + (repository.commitCompareBranch || "production")}>Commit 对比 <code>{repository.commitCompareBranch || "production"}</code></span><span className={"repository-review-label " + (review ? "enabled" : "disabled")}>{review ? "参与审查" : "不参与审查"}</span></div>;
}

function Repositories() {
  const { id } = useParams(); const { data = [], error } = query<Repository[]>(["repositories"], "/repositories"); const detail = useQuery({ queryKey: ["repository", id], queryFn: () => api<Repository>(`/repositories/${id}`), enabled: Boolean(id) }); if (id) return <section className="page enter unified-detail repository-detail"><div className="workspace-breadcrumb"><Link to="/repositories">仓库</Link><span>/</span><span>{detail.data?.alias || "详情"}</span></div>{detail.error ? <ErrorState error={detail.error}/> : detail.data && <><div className="detail-hero"><div><div className="eyebrow">REPOSITORY</div><h1>{detail.data.alias}</h1></div><RepositoryActions repository={detail.data}/></div><div className="unified-layout"><div className="unified-main"><div className="panel"><div className="panel-heading"><h3>关联需求</h3><span>{detail.data.requirements?.length || 0}</span></div>{detail.data.requirements?.map((req) => <Link className="relation-card" key={req.id} to={`/requirements/${req.id}`}><div><b>{req.key}</b><strong>{req.title}</strong></div><Icon name="arrow"/></Link>)}{!detail.data.requirements?.length && <p className="muted">尚未关联需求</p>}</div></div><aside className="unified-sidebar"><section><h2>仓库信息</h2><dl><dt>本地路径</dt><dd>{detail.data.path ? <SoftPath text={detail.data.path}/> : <code>尚未配置</code>}</dd><dt>Commit 对比分支</dt><dd><code>{detail.data.commitCompareBranch || "production"}</code></dd><dt>版本审查</dt><dd>{detail.data.reviewEnabled === 0 || detail.data.reviewEnabled === false ? "不参与审查" : "参与审查"}</dd><dt>远程地址</dt><dd>{detail.data.remoteUrl ? <SoftPath text={detail.data.remoteUrl}/> : <code>尚未配置远程地址</code>}</dd>{detail.data.subpath && <><dt>子目录</dt><dd><code>{detail.data.subpath}</code></dd></>}</dl></section></aside></div></>}</section>; return <section className="page enter repository-list-page"><div className="page-heading"><div><div className="eyebrow">REPOSITORIES</div></div><div className="workspace-actions"><NewRepositoryDialog/></div></div>{error ? <ErrorState error={error}/> : <div className="repository-grid">{data.length ? data.map((repo) => <Link className="repository-card" to={`/repositories/${repo.id}`} key={repo.id}><span className="workspace-glyph">{repo.alias.slice(0, 2).toUpperCase()}</span><div><h2>{repo.alias}</h2><RepositoryRemoteAddress repository={repo}/><RepositoryLabels repository={repo}/>{repo.subpath && <code>{repo.subpath}</code>}</div><Icon name="arrow"/></Link>) : <Empty title="还没有仓库" detail="点击「新增仓库」登记远程地址或本地路径，不会克隆代码。"/>}</div>}</section>;
}

export function AiSettingsPanel() {
  const available=useSettingsAccess();
  type Config = { baseUrl: string; model: string; hasApiKey: boolean };
  const client = useQueryClient();
  const { data, error } = query<Config>(["ai-settings"], "/settings/ai",available);
  const [draft, setDraft] = useState<{ baseUrl: string; model: string } | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const value = available ? draft || data : {baseUrl:"",model:""};
  const save = useMutation({ mutationFn: () => api<Config>("/settings/ai", { method: "PATCH", body: JSON.stringify({ baseUrl: value?.baseUrl, model: value?.model, apiKey, clearApiKey }) }), onSuccess: (result) => { client.setQueryData(["ai-settings"], result); setDraft(null); setApiKey(""); setClearApiKey(false); models.reset(); test.reset(); } });
  const models = useMutation({ mutationFn: () => api<{ models: string[] }>("/settings/ai/models", { method: "POST", body: "{}" }) });
  const test = useMutation({ mutationFn: () => api<{ success: boolean }>("/settings/ai/test", { method: "POST", body: "{}" }) });
  const busy = !available || save.isPending || models.isPending || test.isPending;
  const dirty = Boolean(draft || apiKey || clearApiKey);
  return <article id="settings-ai" className="settings-section"><div className="settings-copy settings-card-heading"><SettingsSymbol name="key"/><div><h2>模型 API</h2><p>审查与通知使用的模型服务，密钥保存在本机</p></div></div><div className="settings-fields">
    {Boolean(error) && <ErrorState error={error}/>} {!value ? <p>正在加载配置…</p> : <>
      <span className="settings-protocol">OpenAI 兼容 · Chat Completions</span>
      <div className="settings-field-grid"><label className="settings-field-wide">Base URL<input aria-label="Base URL" type="url" value={value.baseUrl} disabled={busy} onChange={(event) => { setDraft({ ...value, baseUrl: event.target.value }); save.reset(); test.reset(); models.reset(); }}/><small>填写服务地址，支持以 /v1 结尾</small></label>
      <label>API 密钥<input aria-label="API 密钥" type="password" autoComplete="new-password" value={apiKey} disabled={busy} placeholder={data?.hasApiKey ? "已配置，留空保留" : "输入 API 密钥"} onChange={(event) => { setApiKey(event.target.value); save.reset(); test.reset(); }}/><small>{data?.hasApiKey ? "已保存至系统钥匙串" : "尚未配置密钥"}</small></label>
      <label>模型 ID<input list="ai-model-options" value={value.model} disabled={busy} placeholder="填写或获取模型列表" onChange={(event) => { setDraft({ ...value, model: event.target.value }); save.reset(); test.reset(); }}/><datalist id="ai-model-options">{models.data?.models.map((id) => <option key={id} value={id}/>)}</datalist></label></div>
      <label className="ai-clear-key"><input type="checkbox" checked={clearApiKey} disabled={busy} onChange={(event) => setClearApiKey(event.target.checked)}/>清除已保存的密钥</label>
      <div className="workspace-actions settings-card-actions"><button type="button" className="primary" disabled={busy} onClick={() => save.mutate()}>{save.isPending ? "保存中" : "保存 API 配置"}</button><button type="button" disabled={busy || dirty || !data?.hasApiKey} onClick={() => models.mutate()}>{models.isPending ? "获取中" : "获取模型列表"}</button><button type="button" disabled={busy || dirty || !data?.hasApiKey || !data?.model} onClick={() => test.mutate()}>{test.isPending ? "测试中" : "测试连接"}</button></div>
      <small className="settings-footnote">查询与测试使用已保存配置。模型请求发送至配置网关；测试仅发送简短问候，可能产生费用。</small>
      {save.isSuccess && <ToastMessage>API 配置已保存</ToastMessage>}{models.isSuccess && <ToastMessage>已获取 {models.data.models.length} 个模型，可在模型 ID 中选择</ToastMessage>}{test.isSuccess && !dirty && <ToastMessage>模型调用成功</ToastMessage>}{save.error && <ErrorState error={save.error}/>} {models.error && <ErrorState error={models.error}/>} {test.error && <ErrorState error={test.error}/>}</>}
    </div></article>;
}

export function NotificationSettingsPanel() {
  const [active,setActive]=useState('review');
  const channels=[{id:'review',title:'版本审查'},{id:'plan',title:'版本计划'}];
  return <article id="settings-notifications" className="settings-section"><div className="settings-copy settings-card-heading"><SettingsSymbol name="bell"/><div><h2>通知配置</h2><p>按功能设置群机器人，凭证仅保存在本机</p></div></div><div className="settings-fields">
    {isSharedMode()?<><div className="notification-tabs" role="tablist" aria-label="通知功能">{channels.map((channel,index)=><button type="button" role="tab" id={'notification-tab-'+channel.id} aria-controls={'notification-panel-'+channel.id} aria-selected={active===channel.id} tabIndex={active===channel.id?0:-1} key={channel.id} onClick={()=>setActive(channel.id)} onKeyDown={event=>{let next=index;if(event.key==='ArrowRight')next=(index+1)%channels.length;else if(event.key==='ArrowLeft')next=(index+channels.length-1)%channels.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=channels.length-1;else return;event.preventDefault();setActive(channels[next].id);document.getElementById('notification-tab-'+channels[next].id)?.focus();}}>{channel.title}</button>)}</div>{channels.map(channel=><div role="tabpanel" id={'notification-panel-'+channel.id} aria-labelledby={'notification-tab-'+channel.id} className="notification-tab-panel" hidden={active!==channel.id} key={channel.id}><NotificationFeature purpose={channel.id} title={channel.title}/></div>)}</>:<><NotificationFeature purpose="review" title="版本审查"/><NotificationFeature purpose="plan" title="版本计划"/></>}
    </div></article>;
}
function NotificationFeature({ purpose, title }: { purpose: string; title: string }) {
  const available=useSettingsAccess();
  const client=useQueryClient();
  const config=query<Record<string,{platform:string;configured:boolean;hasSecret:boolean}>>(["notifications"],"/settings/notifications",available);
  const [platform,setPlatform]=useState("");const [webhook,setWebhook]=useState("");const [secret,setSecret]=useState("");const [clear,setClear]=useState(false);
  const current=config.data?.[purpose];
  const test=useMutation({mutationFn:()=>api<{state:string;message:string}>("/settings/notifications/"+purpose+"/test",{method:"POST",body:"{}"})});
  const save=useMutation({mutationFn:()=>api("/settings/notifications/"+purpose,{method:"PATCH",body:JSON.stringify({platform:platform||current?.platform||"wecom",webhook,secret,clear})}),onSuccess:()=>{client.invalidateQueries({queryKey:["notifications"]});setPlatform("");setWebhook("");setSecret("");setClear(false);test.reset();}});
  const busy=!available||save.isPending||test.isPending,dirty=Boolean(platform||webhook||secret||clear);
  return <section className="notification-feature"><div className="notification-feature-heading"><h3>{title}</h3><span className={'notification-config-status '+(current?.configured?'configured':'')}>{config.isLoading?'读取中…':current?.configured?'已配置':'未配置'}</span></div><div className="notification-field-grid"><label>平台<select aria-label="平台" value={platform||current?.platform||"wecom"} disabled={busy} onChange={e=>{setPlatform(e.target.value);test.reset();}}><option value="wecom">企业微信</option><option value="feishu">飞书</option></select></label><label>Webhook<input type="password" autoComplete="new-password" value={webhook} disabled={busy} onChange={e=>setWebhook(e.target.value)} placeholder={current?.configured?"已配置，留空保留":"输入群机器人 Webhook"}/></label>{(platform||current?.platform)==="feishu"&&<label className="settings-field-wide">签名密钥<input type="password" autoComplete="new-password" value={secret} disabled={busy} onChange={e=>setSecret(e.target.value)} placeholder={current?.hasSecret?"已配置，留空保留；更换 Webhook 请重新填写":"可选，启用签名校验时填写"}/></label>}</div><label className="ai-clear-key"><input type="checkbox" checked={clear} disabled={busy} onChange={e=>setClear(e.target.checked)}/>清除该功能的 Webhook 和密钥</label><div className="workspace-actions settings-card-actions"><button type="button" className="primary" disabled={busy||!current} onClick={()=>save.mutate()}>{save.isPending?'保存中…':'保存'+title+'配置'}</button><button type="button" disabled={busy||dirty||!current?.configured} onClick={()=>test.mutate()}>{test.isPending?'发送中…':'发送测试消息'}</button></div><small className="settings-footnote">{purpose==="plan"?"正式推送后续接入，当前支持配置与测试。":"报告中预览并确认后发送。"} 测试会立即向群里发送消息。</small>{save.isSuccess&&<ToastMessage>已保存</ToastMessage>}{test.data&&<ToastMessage>{test.data.message}</ToastMessage>}{config.error&&<ErrorState error={config.error}/>} {save.error&&<ErrorState error={save.error}/>} {test.error&&<ErrorState error={test.error}/>}</section>;
}
function IntegrityReportPanel({ versionId }: { versionId:string }) {
  type Report={id:string;result:string;createdAt:string;reportMd:string;stale:boolean;workspaceFile:string;analysis?:ReportAnalysis};
  const reports=query<Report[]>(["integrity-reports",versionId],"/versions/"+versionId+"/integrity-reports");
  const [selected,setSelected]=useState("");const report=reports.data?.find(r=>r.id===selected)||reports.data?.[0];
  return <article className="panel integrity-panel"><div className="panel-heading"><h3>发布完整性报告</h3>{report&&<ReportNotificationDialog reportId={report.id}/>}</div><p className="muted">按仓库检查 staging 是否包含当前版本分支与提交，以及是否多出清单外分支。</p>{reports.error&&<ErrorState error={reports.error}/>} {!report?<p>暂无完整性报告，点击上方“版本审查”开始。</p>:<><div className="ir-toolbar"><span className={"ir-status ir-"+report.result}>{reviewLabel(report.result)}</span><label>历史报告<select value={report.id} onChange={e=>setSelected(e.target.value)}>{reports.data?.map(r=><option key={r.id} value={r.id}>{formatTime(r.createdAt)} · {reviewLabel(r.result)}{r.stale?" · 已过期":""}</option>)}</select></label></div>{report.stale&&<p className="restart-banner">版本信息或需求范围已变化，请重新审查。</p>}{report.analysis ? <IntegrityReport analysis={report.analysis}/> : <p className="muted">此报告缺少分支清单，请重新审查。</p>}</>}</article>;
}
function ReportNotificationDialog({reportId}:{reportId:string}) {
  const [open,setOpen]=useState(false),[repeat,setRepeat]=useState(false),[stale,setStale]=useState(false);
  const client=useQueryClient();
  const draft=useQuery({queryKey:["notification-preview",reportId],queryFn:()=>api<{content:string;token:string;stale:boolean;previous:string|null;platform:string}>("/audit-reports/"+reportId+"/notification-preview"),enabled:open,staleTime:0});
  const history=useQuery({queryKey:["notification-history",reportId],queryFn:()=>api<Array<{id:string;state:string;message:string;createdAt:string}>>("/audit-reports/"+reportId+"/deliveries"),enabled:open});
  const send=useMutation({mutationFn:()=>api<{state:string;message:string}>("/audit-reports/"+reportId+"/notify",{method:"POST",body:JSON.stringify({token:draft.data?.token,confirmRepeat:repeat,confirmStale:stale})}),onSuccess:()=>{client.invalidateQueries({queryKey:["notification-history",reportId]});client.invalidateQueries({queryKey:["notification-preview",reportId]});}});
  return <Dialog.Root open={open} onOpenChange={value=>{if(!send.isPending){setOpen(value);setRepeat(false);setStale(false);send.reset();}}}><Dialog.Trigger asChild><button>发送通知</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content"><Dialog.Title>发送审查通知</Dialog.Title><Dialog.Description>使用设置中的“版本审查”Webhook，确认后才会发送。</Dialog.Description>{draft.error&&<ErrorState error={draft.error}/>} {draft.data&&<><p>平台：{draft.data.platform==="wecom"?"企业微信":"飞书"}</p><pre className="integrity-report">{draft.data.content}</pre>{draft.data.stale&&<label><input type="checkbox" checked={stale} onChange={e=>setStale(e.target.checked)}/>我确认发送已过期报告</label>}{draft.data.previous&&draft.data.previous!=="failed"&&<label><input type="checkbox" checked={repeat} onChange={e=>setRepeat(e.target.checked)}/>我已核对群消息，确认重复发送（上次：{draft.data.previous}）</label>}</>}{send.error&&<ErrorState error={send.error}/>} {send.data&&<ToastMessage>{send.data.message}</ToastMessage>}<details><summary>发送记录</summary>{history.data?.map(item=><p key={item.id}>{item.createdAt} · {item.state} · {item.message}</p>)}</details><div className="dialog-actions"><Dialog.Close asChild><button disabled={send.isPending}>关闭</button></Dialog.Close><button className="primary" disabled={send.isPending||draft.isFetching||!draft.data||Boolean(send.data)||Boolean(draft.data?.stale&&!stale)||Boolean(draft.data?.previous&&draft.data.previous!=="failed"&&!repeat)} onClick={()=>send.mutate()}>{send.isPending?"发送中":"确认发送"}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>;
}

function SettingsPage() {
  const client = useQueryClient();
  const { data, error } = query<Settings>(["settings"], "/settings");
  const mutation = useMutation({
    mutationFn: (settings: unknown) => api<Settings>("/settings", { method: "PATCH", body: JSON.stringify(settings) }),
    onSuccess: (settings) => {
      client.setQueryData(["settings"], settings);
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["repositories"] });
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    mutation.mutate({
      parentFolder: form.get("parentFolder"),
      workspaceSources: form.getAll("workspaceSources").map((item) => String(item).trim()).filter(Boolean),
      tools: { vscode: form.get("vscode"), cursor: form.get("cursor"), idea: form.get("idea"), claude: form.get("claude"), codex: form.get("codex"), cursorCli: form.get("cursorCli"), opencode: form.get("opencode") },
    });
  }
  if (error) return <section className="page"><ErrorState error={error}/></section>;
  if (!data) return <section className="page"><div className="skeleton detail"/></section>;
  return <section className="page enter unified-detail settings-detail"><div className="page-heading"><div><div className="eyebrow">SETTINGS</div><h1>设置</h1><p>统一管理本地目录、外部 Workspace 来源和工具命令。</p></div></div>{data.restartRequired && <div className="restart-banner"><strong>根目录将在重启后生效</strong><span>当前服务仍使用 {data.activeParent}，请关闭后重新打开工作台。</span></div>}<div className="settings-layout"><nav className="settings-navigation" aria-label="设置分组"><a href="#settings-local">本地路径</a><a href="#settings-tools">工具命令</a><a href="#settings-version-numbering">版本编号</a><a href="#settings-ai">模型 API</a><a href="#settings-notifications">通知配置</a><a href="#settings-data">数据落点</a><p>所有配置仅保存在本机。</p></nav><form className="settings-form" onSubmit={submit}><article id="settings-local" className="settings-section"><div className="settings-copy"><h2>本地路径</h2><p>业务文件全部保留在本机。导入路径只建立引用，不会复制或修改原文件。</p></div><div className="settings-fields"><label>工作台根目录<PathPicker name="parentFolder" defaultValue={data.parentFolder}/><small>新需求 Workspace、数据库和报告的归档根目录</small></label><p className="muted">仓库配置统一保存在数据库中，请在仓库页面编辑。</p><label>外部 Workspace 路径<WorkspaceSourcesPicker sources={data.workspaceSources}/><small>支持 .code-workspace 文件或目录；目录最多扫描 3 层</small></label></div></article><article id="settings-tools" className="settings-section"><div className="settings-copy"><h2>工具命令</h2><p>可以填写命令名或绝对路径；留空时使用系统默认命令。</p></div><div className="settings-fields tool-fields"><label>VS Code<input name="vscode" defaultValue={data.tools.vscode} placeholder="code"/></label><label>Cursor<input name="cursor" defaultValue={data.tools.cursor} placeholder="cursor"/></label><label>IntelliJ IDEA<input name="idea" defaultValue={data.tools.idea} placeholder="idea"/></label><label>Claude Code CLI<input name="claude" defaultValue={data.tools.claude} placeholder="claude"/></label><label>Codex<input name="codex" defaultValue={data.tools.codex} placeholder="codex"/></label><label>Cursor CLI / Agent<input name="cursorCli" defaultValue={data.tools.cursorCli} placeholder="cursor-agent"/></label><label>OpenCode CLI<input name="opencode" defaultValue={data.tools.opencode} placeholder="opencode"/></label></div></article><VersionNumberingSettings/><AiSettingsPanel/><NotificationSettingsPanel/><article id="settings-data" className="settings-section derived"><div className="settings-copy"><h2>数据落点</h2><p>这些路径由工作台根目录自动推导。</p></div><dl className="path-list"><dt>Workspace</dt><dd><SoftPath text={data.paths.workspaces}/></dd><dt>数据库</dt><dd><SoftPath text={data.paths.database}/></dd><dt>版本报告</dt><dd><SoftPath text={data.paths.reports}/></dd><dt>数据库备份</dt><dd><SoftPath text={data.paths.backups}/></dd></dl></article>{mutation.error && <ErrorState error={mutation.error}/>}<div className="settings-save">{mutation.isSuccess && <ToastMessage>设置已保存并重新索引</ToastMessage>}<span>配置保存在当前工作台数据库；启动文件仅记录数据库位置</span><button className="primary" disabled={mutation.isPending}>{mutation.isPending ? "保存中" : "保存设置"}</button></div></form></div></section>;
}

type ArchivePreview = { version: { id: string; name: string; archivedAt: string | null }; requirements: Array<{ id: string; key: string; title: string; workspaceSlug?: string; affected: boolean }>; requirementCount: number; workspaceCount: number; retainedCount: number; busyJobs: Array<{ id: string; kind: string }> };
function ArchiveVersionDialog({ version }: { version: Version }) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const restore = Boolean(version.archivedAt);
  const preview = useQuery({ queryKey: ["archive-preview", version.id, open], queryFn: () => api<ArchivePreview>("/versions/" + version.id + "/archive-preview"), enabled: open, staleTime: 0 });
  const mutation = useMutation({ mutationFn: () => api("/versions/" + version.id + (restore ? "/restore" : "/archive"), { method: "POST", body: "{}" }), onSuccess: async () => { await client.invalidateQueries(); setOpen(false); }, onError: () => { void preview.refetch(); } });
  return <Dialog.Root open={open} onOpenChange={(value) => { if (!mutation.isPending) { setOpen(value); mutation.reset(); } }}><Dialog.Trigger asChild><button type="button">{restore ? "恢复版本" : "归档版本"}</button></Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content archive-dialog"><Dialog.Title>{restore ? "恢复" : "归档"} {version.name}</Dialog.Title><Dialog.Description>{restore ? "恢复版本后，相关需求与 Workspace 会重新出现在正常列表中。" : "从正常列表收起此版本及其需求和 Workspace，历史内容仍可在归档中心查看。"}</Dialog.Description>{preview.isLoading && <p>正在计算影响范围…</p>}{preview.error && <ErrorState error={preview.error}/>} {preview.data && <><div className="archive-impact"><span><strong>{preview.data.requirementCount}</strong> 个需求将{restore ? "恢复" : "归档"}</span><span><strong>{preview.data.workspaceCount}</strong> 个 Workspace 将{restore ? "恢复" : "隐藏"}</span></div><div className="archive-impact-list">{preview.data.requirements.map(r => <div key={r.id}><span><b>{r.key}</b> {r.title}<small>{r.workspaceSlug ? "Workspace · " + r.workspaceSlug : "未关联 Workspace"}</small></span><em>{r.affected ? restore ? "恢复" : "归档" : "保留"}</em></div>)}{!preview.data.requirements.length && <p>此版本没有关联需求，仅变更版本状态。</p>}</div>{preview.data.busyJobs.length > 0 && <p className="error-box">关联内容有正在执行的任务，请结束后重试。<button type="button" onClick={() => preview.refetch()}>重新检查</button></p>}</>}<p className="archive-safety">不会删除本地目录、切换 Git 分支或修改 Workspace 文件。</p>{mutation.error && <ErrorState error={mutation.error}/>}<div className="dialog-actions"><Dialog.Close asChild><button type="button" disabled={mutation.isPending}>取消</button></Dialog.Close><button type="button" className="primary" disabled={mutation.isPending || preview.isFetching || !preview.data || Boolean(preview.error) || Boolean(preview.data?.busyJobs.length)} onClick={() => mutation.mutate()}>{mutation.isPending ? "处理中…" : restore ? "确认恢复" : "确认归档"}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>;
}
function ArchivedNotice({ archivedAt }: { archivedAt?: string | null }) {
  if (!archivedAt) return null;
  return <div className="archive-notice"><span><strong>已归档</strong> 当前为只读历史内容 · {formatTime(archivedAt)}</span><Link to="/versions/archives">前往归档中心恢复版本 <Icon name="arrow"/></Link></div>;
}
type ArchiveRequirement = { id: string; key: string; title: string; workspaceId?: string; workspaceSlug?: string; workspaces?: Array<{ id: string; slug: string }>; releaseDate: string | null; archivedAt: string; versions: Array<{ id: string; name: string; releaseDate?: string | null }>; repositories: Array<{ id: string; alias: string }> };
function ArchiveCenter() {
  const { data, error, isLoading } = query<{ versions: Array<Version & { workspaceCount: number }>; requirements: ArchiveRequirement[] }>(["archives"], "/archives");
  const [view, setView] = useState<"versions" | "requirements">("versions");
  const [search, setSearch] = useState("");
  const [versionId, setVersionId] = useState("");
  const [repositoryId, setRepositoryId] = useState("");
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");
  const allRequirements = data?.requirements || [];
  const allVersions = data?.versions || [];
  const repos = [...new Map(allRequirements.flatMap(r => r.repositories.map(repo => [repo.id, repo] as const))).values()].sort((a, b) => a.alias.localeCompare(b.alias));
  const needle = search.trim().toLowerCase();
  const inRange = (date?: string | null) => (!from && !until) || Boolean(date && (!from || date >= from) && (!until || date <= until));
  const requirements = allRequirements.filter(r => (!needle || [r.key, r.title, r.workspaceSlug, ...r.versions.map(v => v.name), ...r.repositories.map(repo => repo.alias)].join(" ").toLowerCase().includes(needle)) && (!versionId || r.versions.some(v => v.id === versionId)) && (!repositoryId || r.repositories.some(repo => repo.id === repositoryId)) && inRange(r.releaseDate));
  const groups = [...new Set(requirements.map(r => r.releaseDate || ""))].sort((a, b) => !a ? 1 : !b ? -1 : b.localeCompare(a));
  const versions = allVersions.filter(v => (!needle || [v.name, v.notesMd].join(" ").toLowerCase().includes(needle)) && inRange(v.releaseDate)).sort((a, b) => !a.releaseDate && !b.releaseDate ? a.name.localeCompare(b.name) : !a.releaseDate ? 1 : !b.releaseDate ? -1 : b.releaseDate.localeCompare(a.releaseDate));
  return <section className="page enter archive-center"><div className="workspace-breadcrumb"><Link to="/versions">版本</Link><span>/</span><span>归档中心</span></div><div className="archive-filters"><input aria-label="搜索归档" placeholder={view === "requirements" ? "搜索需求编号、标题、Workspace 或仓库" : "搜索版本号或说明"} value={search} onChange={e => setSearch(e.target.value)}/>{view === "requirements" && <><select aria-label="筛选版本" value={versionId} onChange={e => setVersionId(e.target.value)}><option value="">全部版本</option>{allVersions.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}</select><select aria-label="筛选仓库" value={repositoryId} onChange={e => setRepositoryId(e.target.value)}><option value="">全部仓库</option>{repos.map(repo => <option key={repo.id} value={repo.id}>{repo.alias}</option>)}</select></>}<label>发布起始<ReleaseDateField compact label="发布起始日期" value={from} onChange={setFrom}/></label><label>截止<ReleaseDateField compact label="发布截止日期" value={until} onChange={setUntil}/></label><div className="archive-view-switch" role="group" aria-label="归档视图"><button type="button" aria-pressed={view === "versions"} onClick={() => setView("versions")}>版本 <small>{allVersions.length}</small></button><button type="button" aria-pressed={view === "requirements"} onClick={() => setView("requirements")}>需求 <small>{allRequirements.length}</small></button></div></div>{from && until && from > until && <p className="error-box">起始日期不能晚于截止日期。</p>}{error ? <ErrorState error={error}/> : isLoading ? <div className="skeleton detail"/> : view === "versions" ? <div className="archive-version-list">{versions.map(v => { const linked = allRequirements.filter(item => item.versions.some(version => version.id === v.id)); return <article key={v.id}><div className="archive-version-summary"><Link to={"/versions/" + v.id}><span className="archive-label">已归档</span><h2>{v.name}</h2><p className={v.notesMd ? undefined : "is-empty"}>{v.notesMd || "未添加版本说明"}</p><div><span>发布 {v.releaseDate || "待定"}</span><span>{linked.length} 个需求 · {v.workspaceCount} 个 Workspace</span></div><small>归档于 {formatTime(v.archivedAt!)}</small></Link><ArchiveVersionDialog version={v}/></div><div className="archive-version-requirements">{linked.length ? linked.map(item => <Link className="archive-version-requirement" key={item.id} to={"/requirements/" + item.id}><b>{item.key}</b><strong>{item.title}</strong></Link>) : <p className="is-empty">没有关联需求</p>}</div></article>; })}{!versions.length && <Empty title={allVersions.length ? "没有匹配的版本" : "暂无归档版本"} detail="归档版本后，会在这里保留完整关联和恢复入口。"/>}</div> : <><p className="archive-group-hint">共 {requirements.length} 个需求，每个需求只属于一个版本，按所属版本的发布日期分组。</p>{groups.map(date => <section className="archive-date-group" key={date || "undated"}><header><h2>{date || "发布日期待定"}</h2><small>{requirements.filter(r => (r.releaseDate || "") === date).length} 个需求</small></header><div>{requirements.filter(r => (r.releaseDate || "") === date).map(r => <article key={r.id}><Link className="archive-requirement-title" to={"/requirements/" + r.id}><b>{r.key}</b><strong>{r.title}</strong><Icon name="arrow"/></Link><div className="archive-requirement-meta">{r.versions.map(v => <Link key={v.id} to={"/versions/" + v.id}>{v.name}<span>{v.releaseDate || "发布日期待定"}</span></Link>)}{(r.workspaces?.length ? r.workspaces : r.workspaceId ? [{ id: r.workspaceId, slug: r.workspaceSlug || "" }] : []).map((workspace) => <Link className="archive-workspace-link" key={workspace.id} to={"/workspaces/" + workspace.id}>Workspace · {workspace.slug}</Link>)}</div></article>)}</div></section>)}{!requirements.length && <Empty title="没有匹配的归档需求" detail="调整筛选条件，或归档需求所关联的全部版本后再查看。"/>}</>}</section>;
}

export function App() { return <Shell><Routes><Route path="/" element={<Navigate to="/versions" replace/>}/><Route path="/workspaces" element={<WorkspaceList/>}/><Route path="/workspaces/:id" element={<WorkspaceDetail/>}/><Route path="/requirements" element={<Requirements/>}/><Route path="/requirements/:id" element={<Requirements/>}/><Route path="/versions" element={<Versions/>}/><Route path="/versions/unscheduled" element={<UnscheduledVersion/>}/><Route path="/versions/archives" element={<ArchiveCenter/>}/><Route path="/versions/:id" element={<Versions/>}/><Route path="/repositories" element={<Repositories/>}/><Route path="/repositories/:id" element={<Repositories/>}/><Route path="/settings" element={isSharedMode()?<SharedSettings><AiSettingsPanel/><NotificationSettingsPanel/></SharedSettings>:<SettingsPage/>}/><Route path="*" element={<Navigate to="/versions" replace/>}/></Routes></Shell>; }
