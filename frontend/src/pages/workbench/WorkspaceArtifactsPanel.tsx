import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FileCode2,
  FilePlus2,
  FileText,
  FolderOpen,
  GitBranch,
  Image as ImageIcon,
  Pin,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import {
  useOpenWorkspaceArtifact,
  usePinWorkspacePlan,
  useWorkspaceArtifactContent,
  useWorkspaceArtifacts,
  type ContainerFileArtifact,
  type DiffFileArtifact,
  type FileRiskTag,
  type GitDiffScope,
  type PlanArtifact,
} from "../../api/workspace-artifacts.ts";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { ToastMessage } from "../../components/Ui.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { ChatMarkdown } from "../chat/ChatMarkdown.tsx";

const RISK_LABEL: Record<FileRiskTag, string> = {
  ddl_or_script: "DDL/脚本",
  config: "配置",
  dependency: "依赖",
  test: "测试",
};

function resolveAgentBadge(raw?: string): { key: string; label: string } | null {
  const v = String(raw || "")
    .trim()
    .toLowerCase();
  if (!v) return null;
  if (v.includes("claude")) return { key: "claude", label: "Claude" };
  if (v.includes("codex")) return { key: "codex", label: "Codex" };
  if (v.includes("grok")) return { key: "grok", label: "Grok" };
  if (v.includes("antigravity") || v === "agy") {
    return { key: "antigravity", label: "Antigravity" };
  }
  if (v.includes("cursor")) return { key: "cursor", label: "Cursor" };
  if (v.includes("opencode")) return { key: "opencode", label: "OpenCode" };
  if (v === "handoff") return { key: "handoff", label: "交接简报" };
  if (v === "predev") return { key: "predev", label: "前置分析" };
  return null;
}

export function AgentEngineBadge({
  tool,
  fallbackLabel,
}: {
  tool?: string;
  fallbackLabel?: string;
}) {
  const info = resolveAgentBadge(tool);
  if (!info && !fallbackLabel) return null;
  return (
    <span className={`wa-engine-badge is-${info?.key || "default"}`}>
      {info?.label || fallbackLabel}
    </span>
  );
}

function formatTime(value?: string): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function splitFilePath(relPath: string): { fileName: string; dirPath: string } {
  const idx = relPath.lastIndexOf("/");
  if (idx < 0) return { fileName: relPath, dirPath: "" };
  return { fileName: relPath.slice(idx + 1), dirPath: relPath.slice(0, idx) };
}

function renderUnifiedDiff(patch: string) {
  return patch.split("\n").map((line, idx) => {
    const cls =
      line.startsWith("+++") || line.startsWith("---")
        ? "cli-diff-meta"
        : line.startsWith("@@")
          ? "cli-diff-hunk"
          : line.startsWith("+")
            ? "cli-diff-add"
            : line.startsWith("-")
              ? "cli-diff-del"
              : "cli-diff-ctx";
    return (
      <div key={idx} className={cls}>
        {line || " "}
      </div>
    );
  });
}

function ArtifactContentActions({
  workspaceId,
  filePath,
  relPath,
}: {
  workspaceId: string;
  filePath?: string;
  relPath?: string;
}) {
  const openArtifact = useOpenWorkspaceArtifact();
  const [copiedPath, setCopiedPath] = useState(false);

  if (!filePath) return null;

  async function handleCopyPath(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <>
      <button
        type="button"
        disabled={openArtifact.isPending}
        onClick={() =>
          openArtifact.mutate({
            workspaceId,
            action: "ide",
            filePath,
            ide: "cursor-agent",
          })
        }
      >
        <ExternalLink size={12} />
        <span>IDE 打开</span>
      </button>
      <button
        type="button"
        disabled={openArtifact.isPending}
        onClick={() =>
          openArtifact.mutate({
            workspaceId,
            action: "reveal",
            filePath,
          })
        }
      >
        <FolderOpen size={12} />
        <span>定位</span>
      </button>
      <button type="button" onClick={() => void handleCopyPath(relPath || filePath)}>
        {copiedPath ? <Check size={12} /> : <Copy size={12} />}
        <span>{copiedPath ? "已复制" : "复制路径"}</span>
      </button>
    </>
  );
}

/**
 * Workspace 详情「Changes」标签页：
 * 纯粹聚焦多仓 Git 代码改动，左栏按仓库分组可折叠文件树 + 右栏统一 Diff 精读。
 */
export function WorkspaceChangesPanel({
  workspaceId,
  workspaceSlug,
  mountedHere,
}: {
  workspaceId: string;
  workspaceSlug?: string;
  mountedHere: boolean;
}) {
  const [scope, setScope] = useState<GitDiffScope>("working_tree");
  const [onlyNewFiles, setOnlyNewFiles] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, boolean>>({});
  const [selectedDiffId, setSelectedDiffId] = useState("");

  const artifactsQuery = useWorkspaceArtifacts(workspaceId, scope, mountedHere);
  const data = artifactsQuery.data;
  const allDiffs = useMemo(() => data?.diffs ?? [], [data?.diffs]);
  const newFilesCount = useMemo(() => allDiffs.filter((d) => d.isNewFile).length, [allDiffs]);

  const filteredDiffs = useMemo(() => {
    let list = onlyNewFiles ? allDiffs.filter((d) => d.isNewFile) : allDiffs;
    const q = fileQuery.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (d) => d.path.toLowerCase().includes(q) || d.repoAlias.toLowerCase().includes(q),
      );
    }
    return list;
  }, [allDiffs, fileQuery, onlyNewFiles]);

  const diffGroupsByRepo = useMemo(() => {
    const map = new Map<
      string,
      { repoAlias: string; files: DiffFileArtifact[]; insertions: number; deletions: number }
    >();
    for (const file of filteredDiffs) {
      const existing = map.get(file.repoAlias);
      if (existing) {
        existing.files.push(file);
        existing.insertions += file.insertions;
        existing.deletions += file.deletions;
      } else {
        map.set(file.repoAlias, {
          repoAlias: file.repoAlias,
          files: [file],
          insertions: file.insertions,
          deletions: file.deletions,
        });
      }
    }
    return [...map.values()];
  }, [filteredDiffs]);

  const orderedDiffs = useMemo(
    () => diffGroupsByRepo.flatMap((group) => group.files),
    [diffGroupsByRepo],
  );

  const selectedDiff = useMemo<DiffFileArtifact | null>(() => {
    if (selectedDiffId) {
      const hit = orderedDiffs.find((d) => d.id === selectedDiffId);
      if (hit) return hit;
    }
    return orderedDiffs[0] ?? null;
  }, [orderedDiffs, selectedDiffId]);

  const contentQuery = useWorkspaceArtifactContent(
    workspaceId,
    selectedDiff?.contentKey ?? "",
    scope,
    mountedHere && Boolean(selectedDiff?.contentKey),
  );

  if (!mountedHere) {
    return (
      <section className="wa-empty-hero" aria-label="Workspace Changes">
        <FileCode2 size={20} />
        <div>
          <strong>尚未挂载到当前电脑</strong>
          <p>挂载本机副本后可在此直接审阅多仓代码 Changes 与 Diff。</p>
        </div>
      </section>
    );
  }

  return (
    <section className="wa-panel" aria-label="Workspace Changes">
      {artifactsQuery.isPending ? (
        <div className="wa-loading">正在扫描多仓代码改动…</div>
      ) : artifactsQuery.isError ? (
        <div className="error-box" role="alert">
          读取 Changes 失败：
          {artifactsQuery.error instanceof Error ? artifactsQuery.error.message : "请稍后重试"}
        </div>
      ) : allDiffs.length === 0 ? (
        <div className="wa-empty-hero">
          <FileCode2 size={20} />
          <div>
            <strong>
              {scope === "working_tree"
                ? "当前工作区干净，暂无未提交代码改动"
                : "相对基线暂无代码改动"}
            </strong>
            <p>可通过底部对话让主 Agent 或子 Agent 开始开发实现。</p>
          </div>
          <div className="wa-empty-actions">
            {workspaceSlug ? (
              <BringToChatAction
                className="primary"
                handoff={buildChatHandoffState({
                  prefillMentions: [{ type: "workspace", id: workspaceId, label: workspaceSlug }],
                })}
              >
                <Sparkles size={13} />
                <span>带入对话开始开发</span>
              </BringToChatAction>
            ) : null}
            {scope === "working_tree" ? (
              <button type="button" onClick={() => setScope("vs_base")}>
                查看相对基线全部改动
              </button>
            ) : (
              <button type="button" onClick={() => setScope("working_tree")}>
                切回未提交改动
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="wa-split">
          <aside className="wa-list-pane" aria-label="改动文件清单">
            <div className="wa-pane-head">
              <div className="wa-scope-switch" role="group" aria-label="Diff 对比范围">
                <button
                  type="button"
                  className={"wa-seg-btn" + (scope === "working_tree" ? " is-active" : "")}
                  aria-pressed={scope === "working_tree"}
                  onClick={() => setScope("working_tree")}
                >
                  未提交
                </button>
                <button
                  type="button"
                  className={"wa-seg-btn" + (scope === "vs_base" ? " is-active" : "")}
                  aria-pressed={scope === "vs_base"}
                  onClick={() => setScope("vs_base")}
                >
                  相对基线
                </button>
              </div>
              <button
                type="button"
                className="wa-icon-refresh"
                aria-label="刷新 Changes"
                title="刷新 Changes"
                disabled={artifactsQuery.isFetching}
                onClick={() => void artifactsQuery.refetch()}
              >
                <RefreshCw
                  size={13}
                  className={artifactsQuery.isFetching ? "chat-step-spin" : undefined}
                />
              </button>
            </div>

            {allDiffs.length > 8 ? (
              <label className="wa-file-search">
                <Search size={12} aria-hidden="true" />
                <input
                  value={fileQuery}
                  placeholder={`筛选 ${allDiffs.length} 个改动文件…`}
                  aria-label="筛选改动文件"
                  onChange={(event) => setFileQuery(event.target.value)}
                />
              </label>
            ) : null}

            <div className="wa-section-group">
              <div className="wa-section-head">
                <span>
                  代码改动 <small>{allDiffs.length}</small>
                </span>
                {newFilesCount > 0 && newFilesCount < allDiffs.length ? (
                  <button
                    type="button"
                    className={"wa-mini-filter" + (onlyNewFiles ? " is-active" : "")}
                    aria-pressed={onlyNewFiles}
                    onClick={() => setOnlyNewFiles((v) => !v)}
                  >
                    仅新增 {newFilesCount}
                  </button>
                ) : null}
              </div>

              {diffGroupsByRepo.length === 0 ? (
                <p className="wa-muted-empty">没有匹配的文件。</p>
              ) : (
                diffGroupsByRepo.map((group) => {
                  const isCollapsed = Boolean(collapsedRepos[group.repoAlias]);
                  return (
                    <div key={group.repoAlias} className="wa-repo-group">
                      <button
                        type="button"
                        className="wa-repo-group-toggle"
                        aria-expanded={!isCollapsed}
                        onClick={() =>
                          setCollapsedRepos((prev) => ({
                            ...prev,
                            [group.repoAlias]: !prev[group.repoAlias],
                          }))
                        }
                      >
                        {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        <GitBranch size={12} />
                        <strong className="wa-repo-group-name">{group.repoAlias}</strong>
                        <small className="wa-repo-group-count">{group.files.length}</small>
                        <span className="wa-repo-group-stat">
                          <span className="cli-stat-add">+{group.insertions}</span>
                          <span className="cli-stat-del">-{group.deletions}</span>
                        </span>
                      </button>
                      {!isCollapsed ? (
                        <div className="wa-repo-files">
                          {group.files.map((d) => {
                            const isSelected = selectedDiff?.id === d.id;
                            const { fileName, dirPath } = splitFilePath(d.path);
                            return (
                              <button
                                key={d.id}
                                type="button"
                                className={"wa-file-row" + (isSelected ? " is-selected" : "")}
                                title={`${d.repoAlias}/${d.path}`}
                                onClick={() => setSelectedDiffId(d.id)}
                              >
                                <span
                                  className={`cli-accept-status is-${d.status === "??" ? "new" : d.status}`}
                                >
                                  {d.status}
                                </span>
                                <span className="wa-file-name-wrap">
                                  <code className="wa-file-name">{fileName}</code>
                                  {dirPath ? (
                                    <small className="wa-file-dir">{dirPath}</small>
                                  ) : null}
                                </span>
                                {d.riskTags.includes("ddl_or_script") ? (
                                  <span className="wa-tag is-warn">{RISK_LABEL.ddl_or_script}</span>
                                ) : null}
                                {d.binary ? (
                                  <small className="wa-file-stat">BIN</small>
                                ) : (
                                  <span className="wa-file-stat">
                                    <span className="cli-stat-add">+{d.insertions}</span>
                                    <span className="cli-stat-del">-{d.deletions}</span>
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </aside>

          <div className="wa-preview-pane" aria-label="代码 Diff 预览">
            {!selectedDiff ? (
              <p className="wa-muted-empty">选择左侧任意改动文件查看 Diff。</p>
            ) : (
              <>
                <header className="wa-preview-head">
                  <div className="wa-preview-title">
                    {selectedDiff.isNewFile ? <FilePlus2 size={14} /> : <GitBranch size={14} />}
                    <strong>
                      {selectedDiff.repoAlias} / {selectedDiff.path}
                    </strong>
                    {selectedDiff.attributedTo ? (
                      <span className="wa-tag is-attr">
                        归因：{selectedDiff.attributedTo.label}
                      </span>
                    ) : null}
                  </div>
                  <div className="wa-preview-actions">
                    <ArtifactContentActions
                      workspaceId={workspaceId}
                      filePath={contentQuery.data?.filePath}
                      relPath={contentQuery.data?.relPath}
                    />
                  </div>
                </header>

                <div className="wa-preview-body">
                  {contentQuery.isPending ? (
                    <p className="wa-muted-empty">正在加载 Diff…</p>
                  ) : contentQuery.isError ? (
                    <p className="chat-card-error" role="alert">
                      读取失败：
                      {contentQuery.error instanceof Error ? contentQuery.error.message : "请重试"}
                    </p>
                  ) : contentQuery.data?.binary ? (
                    <p className="wa-muted-empty">
                      <ShieldAlert size={14} /> 二进制文件（
                      {formatBytes(contentQuery.data.sizeBytes ?? 0)}），暂不支持纯文本预览。
                    </p>
                  ) : (
                    <pre
                      className="cli-diff-viewer wa-diff-full"
                      aria-label={`Diff ${contentQuery.data?.title || selectedDiff.path}`}
                    >
                      {contentQuery.data?.content
                        ? renderUnifiedDiff(contentQuery.data.content)
                        : "（无文本行差异）"}
                    </pre>
                  )}
                  {contentQuery.data?.truncated ? (
                    <p className="wa-truncated-note">
                      内容超出预览上限已安全截断，可点击上方「IDE 打开」查看完整文件。
                    </p>
                  ) : null}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

type NonCodeEntry =
  | { kind: "plan"; item: PlanArtifact }
  | { kind: "container"; item: ContainerFileArtifact }
  | { kind: "verifications" };

/**
 * 嵌入「Agent 与产出」标签页的非代码产物审阅区：
 * 收口 Plan / 实施计划（含 Plan-vs-Diff 对账与采纳钉选）、容器非代码文件与截图、验证命令与跨 Agent 时间线。
 * 无任何非代码产物时直接不渲染空壳，保持「Agent 与产出」清爽无噪音。
 */
export function WorkspaceNonCodeArtifactsPanel({
  workspaceId,
  workspaceSlug,
  mountedHere,
  selectedPlanRef = "",
}: {
  workspaceId: string;
  workspaceSlug?: string;
  mountedHere: boolean;
  selectedPlanRef?: string;
}) {
  const [selectedKey, setSelectedKey] = useState("");
  const [notice, setNotice] = useState("");

  const artifactsQuery = useWorkspaceArtifacts(workspaceId, "working_tree", mountedHere);
  const pinPlan = usePinWorkspacePlan();

  const data = artifactsQuery.data;
  const plans = useMemo(() => data?.plans ?? [], [data?.plans]);
  const containerFiles = useMemo(() => data?.containerFiles ?? [], [data?.containerFiles]);
  const verifications = useMemo(() => data?.verifications ?? [], [data?.verifications]);
  const timeline = useMemo(() => data?.timeline ?? [], [data?.timeline]);

  const allEntries = useMemo<NonCodeEntry[]>(() => {
    const entries: NonCodeEntry[] = [];
    for (const item of plans) entries.push({ kind: "plan", item });
    for (const item of containerFiles) entries.push({ kind: "container", item });
    if (verifications.length > 0 || timeline.length > 0) {
      entries.push({ kind: "verifications" });
    }
    return entries;
  }, [containerFiles, plans, timeline.length, verifications.length]);

  const entryId = (entry: NonCodeEntry): string =>
    entry.kind === "verifications" ? "verifications" : `${entry.kind}:${entry.item.id}`;

  useEffect(() => {
    if (!selectedPlanRef || !plans.length) return;
    const hit = plans.find((p) => p.id === selectedPlanRef || p.relPath === selectedPlanRef);
    if (hit) setSelectedKey(`plan:${hit.id}`);
  }, [plans, selectedPlanRef]);

  const selectedEntry = useMemo<NonCodeEntry | null>(() => {
    if (selectedKey === "verifications" && (verifications.length > 0 || timeline.length > 0)) {
      return { kind: "verifications" };
    }
    if (selectedKey) {
      const hit = allEntries.find((e) => entryId(e) === selectedKey);
      if (hit) return hit;
    }
    return allEntries[0] ?? null;
  }, [allEntries, selectedKey, timeline.length, verifications.length]);

  const activeContentKey =
    selectedEntry && selectedEntry.kind !== "verifications" ? selectedEntry.item.contentKey : "";
  const contentQuery = useWorkspaceArtifactContent(
    workspaceId,
    activeContentKey,
    "working_tree",
    mountedHere && Boolean(activeContentKey),
  );

  if (!mountedHere || artifactsQuery.isPending) return null;
  if (artifactsQuery.isError) {
    return (
      <div className="error-box" role="alert">
        读取非代码产物失败：
        {artifactsQuery.error instanceof Error ? artifactsQuery.error.message : "请稍后重试"}
      </div>
    );
  }
  if (allEntries.length === 0) return null;

  const pinError = pinPlan.error instanceof ApiClientError ? pinPlan.error.message : "";
  const nonCodeCount = plans.length + containerFiles.length + verifications.length;

  async function handlePinSelectedPlan(plan: PlanArtifact) {
    setNotice("");
    const res = await pinPlan.mutateAsync({
      workspaceId,
      title: plan.title,
      contentKey: plan.contentKey,
      source: plan.source,
      sourceRef: plan.id,
      adopt: true,
      syncHandoff: true,
    });
    setNotice(`已采纳并钉选至 ${res.pinned.relPath}（并同步 .cwm-handoff.md）`);
  }

  return (
    <section className="wo-noncode-block" aria-label="非代码产物">
      <div className="wo-sub-head">
        <h3>非代码产物{nonCodeCount > 0 ? `（${nonCodeCount}）` : ""}</h3>
      </div>
      {notice ? <ToastMessage>{notice}</ToastMessage> : null}
      {pinError ? (
        <div className="error-box" role="alert">
          {pinError}
        </div>
      ) : null}

      <div className="wa-split wa-split-compact">
        <aside className="wa-list-pane" aria-label="非代码产物清单">
          {plans.length > 0 ? (
            <div className="wa-section-group">
              <div className="wa-section-head">
                <span>Plan 与方案</span>
                <small>{plans.length}</small>
              </div>
              {plans.map((p) => {
                const key = `plan:${p.id}`;
                const isSelected = selectedEntry && entryId(selectedEntry) === key;
                return (
                  <button
                    key={key}
                    type="button"
                    className={"wa-list-item" + (isSelected ? " is-selected" : "")}
                    onClick={() => setSelectedKey(key)}
                  >
                    <div className="wa-list-item-top">
                      <AgentEngineBadge
                        tool={p.agentTool || p.source}
                        fallbackLabel={p.toolLabel}
                      />
                      <strong className="wa-item-title">{p.title}</strong>
                    </div>
                    <div className="wa-list-item-meta">
                      {p.role ? <span>{p.role}</span> : null}
                      {p.repositoryAlias ? (
                        <span className="wa-repo-chip">
                          <GitBranch size={10} /> {p.repositoryAlias}
                        </span>
                      ) : null}
                      {p.status === "adopted" ? (
                        <span className="wa-tag is-adopted">已采纳</span>
                      ) : p.pinned ? (
                        <span className="wa-tag">已钉选</span>
                      ) : null}
                      {p.reconciliation ? (
                        <span className="wa-tag">
                          对账 {p.reconciliation.matchedChanged.length}/
                          {p.reconciliation.plannedFiles.length}
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          ) : null}

          {containerFiles.length > 0 ? (
            <div className="wa-section-group">
              <div className="wa-section-head">
                <span>文档与截图</span>
                <small>{containerFiles.length}</small>
              </div>
              {containerFiles.map((cf) => {
                const key = `container:${cf.id}`;
                const isSelected = selectedEntry && entryId(selectedEntry) === key;
                const displayName = cf.displayTitle || cf.relPath;
                return (
                  <button
                    key={key}
                    type="button"
                    className={"wa-list-item" + (isSelected ? " is-selected" : "")}
                    title={cf.relPath}
                    onClick={() => setSelectedKey(key)}
                  >
                    <div className="wa-list-item-top">
                      <span className="wa-item-badge is-file">
                        {cf.kind === "image" ? <ImageIcon size={11} /> : <FileText size={11} />}
                      </span>
                      <strong className="wa-item-title">{displayName}</strong>
                    </div>
                    <div className="wa-list-item-meta">
                      <AgentEngineBadge
                        tool={cf.attributedTo?.tool || cf.sourceTool}
                        fallbackLabel={cf.attributedTo?.label}
                      />
                      {cf.repositoryAlias ? (
                        <span className="wa-repo-chip">
                          <GitBranch size={10} /> {cf.repositoryAlias}
                        </span>
                      ) : null}
                      <small className="wa-file-stat">{formatBytes(cf.sizeBytes)}</small>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : null}

          {verifications.length > 0 || timeline.length > 0 ? (
            <div className="wa-section-group">
              <button
                type="button"
                className={
                  "wa-list-item" + (selectedEntry?.kind === "verifications" ? " is-selected" : "")
                }
                onClick={() => setSelectedKey("verifications")}
              >
                <div className="wa-list-item-top">
                  <Terminal size={12} aria-hidden="true" />
                  <strong className="wa-item-title">验证命令与时间线</strong>
                </div>
                <div className="wa-list-item-meta">
                  <span>{verifications.length} 次验证</span>
                  <span>·</span>
                  <span>{timeline.length} 条轨迹</span>
                </div>
              </button>
            </div>
          ) : null}
        </aside>

        <div className="wa-preview-pane" aria-label="非代码产物预览">
          {!selectedEntry ? (
            <p className="wa-muted-empty">选择左侧任意 Plan、文档或验证记录查看详情。</p>
          ) : selectedEntry.kind === "verifications" ? (
            <div className="wa-verify-stack">
              {verifications.length > 0 ? (
                <div className="wa-subcard">
                  <div className="wa-subcard-head">
                    <strong>
                      <Terminal size={14} /> 最近验证命令
                    </strong>
                    <small>{verifications.length} 条</small>
                  </div>
                  <div className="wa-verify-list">
                    {verifications.map((item) => (
                      <div key={item.id} className={`wa-verify-item is-${item.status}`}>
                        <div className="wa-verify-head">
                          <span className={`wa-status-pill is-${item.status}`}>
                            {item.status === "passed" ? (
                              <CheckCircle2 size={12} />
                            ) : item.status === "failed" ? (
                              <XCircle size={12} />
                            ) : (
                              <Clock size={12} />
                            )}
                            <span>
                              {item.status === "passed"
                                ? "通过"
                                : item.status === "failed"
                                  ? "失败"
                                  : item.status === "running"
                                    ? "执行中"
                                    : "已执行"}
                            </span>
                          </span>
                          <code className="wa-verify-cmd">{item.command}</code>
                          <small>
                            {item.toolLabel} · {formatTime(item.timestamp)}
                          </small>
                        </div>
                        {item.outputExcerpt ? (
                          <pre className="wa-verify-excerpt">{item.outputExcerpt}</pre>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {timeline.length > 0 ? (
                <div className="wa-subcard">
                  <div className="wa-subcard-head">
                    <strong>
                      <Clock size={14} /> 跨 Agent 产出时间线
                    </strong>
                    <small>{timeline.length} 条</small>
                  </div>
                  <ul className="wa-timeline">
                    {timeline.map((ev) => (
                      <li key={ev.id} className={`wa-timeline-item is-${ev.kind}`}>
                        <span className="wa-timeline-dot" aria-hidden="true" />
                        <div className="wa-timeline-body">
                          <div className="wa-timeline-row">
                            <div className="wa-timeline-title-wrap">
                              <AgentEngineBadge tool={ev.tool} fallbackLabel={ev.toolLabel} />
                              <strong>{ev.title}</strong>
                            </div>
                            <small>{formatTime(ev.timestamp)}</small>
                          </div>
                          {ev.detail ? <p>{ev.detail}</p> : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <header className="wa-preview-head">
                <div className="wa-preview-title">
                  {selectedEntry.kind === "plan" ? (
                    <>
                      <AgentEngineBadge
                        tool={selectedEntry.item.agentTool || selectedEntry.item.source}
                        fallbackLabel={selectedEntry.item.toolLabel}
                      />
                      <strong>{selectedEntry.item.title}</strong>
                      {selectedEntry.item.role ? (
                        <span className="wa-tag">{selectedEntry.item.role}</span>
                      ) : null}
                      {selectedEntry.item.repositoryAlias ? (
                        <span className="wa-repo-chip">
                          <GitBranch size={11} /> {selectedEntry.item.repositoryAlias}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <AgentEngineBadge
                        tool={
                          selectedEntry.item.attributedTo?.tool || selectedEntry.item.sourceTool
                        }
                        fallbackLabel={selectedEntry.item.attributedTo?.label}
                      />
                      <strong>
                        {selectedEntry.item.displayTitle || selectedEntry.item.relPath}
                      </strong>
                      {selectedEntry.item.role ? (
                        <span className="wa-tag">{selectedEntry.item.role}</span>
                      ) : null}
                      <code className="ws-inline-slug">{selectedEntry.item.relPath}</code>
                    </>
                  )}
                </div>

                <div className="wa-preview-actions">
                  {selectedEntry.kind === "plan" ? (
                    <>
                      <button
                        type="button"
                        className="primary"
                        disabled={pinPlan.isPending}
                        onClick={() => void handlePinSelectedPlan(selectedEntry.item)}
                      >
                        <Pin size={12} />
                        <span>{pinPlan.isPending ? "钉选中…" : "采纳并钉选"}</span>
                      </button>
                      {workspaceSlug ? (
                        <BringToChatAction
                          handoff={buildChatHandoffState({
                            prefillMentions: [
                              { type: "workspace", id: workspaceId, label: workspaceSlug },
                            ],
                            prefillInput: `按方案「${selectedEntry.item.title}」推进开发实现`,
                          })}
                        >
                          <Sparkles size={12} />
                          <span>带入对话执行</span>
                        </BringToChatAction>
                      ) : null}
                    </>
                  ) : null}
                  <ArtifactContentActions
                    workspaceId={workspaceId}
                    filePath={contentQuery.data?.filePath}
                    relPath={contentQuery.data?.relPath}
                  />
                </div>
              </header>

              {selectedEntry.kind === "plan" && selectedEntry.item.reconciliation ? (
                <div className="wa-reconcile-box" aria-label="Plan 与实际改动对账">
                  <div className="wa-reconcile-summary">
                    <strong>Plan vs 实际 Diff 对账</strong>
                    <span className="wa-reconcile-pill is-hit">
                      已覆盖 {selectedEntry.item.reconciliation.matchedChanged.length}
                    </span>
                    <span className="wa-reconcile-pill is-todo">
                      待落地 {selectedEntry.item.reconciliation.untouchedPlanned.length}
                    </span>
                    {selectedEntry.item.reconciliation.unplannedChanged.length > 0 ? (
                      <span className="wa-reconcile-pill is-extra">
                        <AlertTriangle size={11} />
                        计划外改动 {selectedEntry.item.reconciliation.unplannedChanged.length}
                      </span>
                    ) : null}
                  </div>
                  <details className="wa-reconcile-details">
                    <summary>展开文件级对账明细</summary>
                    <div className="wa-reconcile-cols">
                      <div>
                        <small>计划提及且已改动</small>
                        <ul>
                          {selectedEntry.item.reconciliation.matchedChanged.map((f) => (
                            <li key={f}>
                              <code>{f}</code>
                            </li>
                          ))}
                          {selectedEntry.item.reconciliation.matchedChanged.length === 0 ? (
                            <li className="wa-muted-li">暂无</li>
                          ) : null}
                        </ul>
                      </div>
                      <div>
                        <small>计划提及但尚未修改</small>
                        <ul>
                          {selectedEntry.item.reconciliation.untouchedPlanned.map((f) => (
                            <li key={f}>
                              <code>{f}</code>
                            </li>
                          ))}
                          {selectedEntry.item.reconciliation.untouchedPlanned.length === 0 ? (
                            <li className="wa-muted-li">全部已落地</li>
                          ) : null}
                        </ul>
                      </div>
                      <div>
                        <small>计划外改动</small>
                        <ul>
                          {selectedEntry.item.reconciliation.unplannedChanged
                            .slice(0, 12)
                            .map((f) => (
                              <li key={f}>
                                <code>{f}</code>
                              </li>
                            ))}
                          {selectedEntry.item.reconciliation.unplannedChanged.length === 0 ? (
                            <li className="wa-muted-li">无范围外改动</li>
                          ) : null}
                        </ul>
                      </div>
                    </div>
                  </details>
                </div>
              ) : null}

              <div className="wa-preview-body">
                {contentQuery.isPending ? (
                  <p className="wa-muted-empty">正在加载内容…</p>
                ) : contentQuery.isError ? (
                  <p className="chat-card-error" role="alert">
                    读取失败：
                    {contentQuery.error instanceof Error ? contentQuery.error.message : "请重试"}
                  </p>
                ) : contentQuery.data?.format === "image" && contentQuery.data.mediaUrl ? (
                  <div className="wa-image-preview">
                    <img src={contentQuery.data.mediaUrl} alt={contentQuery.data.title} />
                  </div>
                ) : contentQuery.data?.format === "markdown" ? (
                  <article className="wa-markdown-view">
                    <ChatMarkdown content={contentQuery.data.content} />
                  </article>
                ) : contentQuery.data?.binary ? (
                  <p className="wa-muted-empty">
                    <ShieldAlert size={14} /> 二进制文件（
                    {formatBytes(contentQuery.data.sizeBytes ?? 0)}），暂不支持纯文本预览。
                  </p>
                ) : (
                  <pre className="wa-text-preview">
                    {contentQuery.data?.content || "（空文件）"}
                  </pre>
                )}
                {contentQuery.data?.truncated ? (
                  <p className="wa-truncated-note">
                    内容超出预览上限已安全截断，可点击上方「IDE 打开」查看完整文件。
                  </p>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
