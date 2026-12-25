import {
  useCreateRelease,
  useMembers,
  useReleases,
  useRepositories,
  useReviews,
  useVersionNumbering,
  useWorkspaces,
  useRequirements,
} from "../../api/hooks.ts";
import { useReleaseAudit, useTeamMode } from "../../api/local.ts";
import type { Repository, Requirement, WorkspaceDefinition } from "../../api/types.ts";
import { ApiClientError, apiFetch } from "../../api/client.ts";
import {
  ArrowRight,
  Calendar,
  Clock,
  FolderGit2,
  GitBranch,
  GripVertical,
  Layers,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useParams } from "react-router-dom";
import { AppShell } from "../../components/AppShell.tsx";
import {
  buildMemberDisplayMap,
  matchesOwnerFilter,
  OwnerBadge,
  OwnerFilterBar,
  ownerSearchText,
  useOwnerFilter,
} from "../../components/OwnerFilter.tsx";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { endEntityDrag, startEntityDrag } from "../../lib/entity-dnd.ts";
import {
  ArchivedNotice,
  Empty,
  ErrorState,
  Icon,
  NotFoundState,
  notify,
  Search,
  ToastMessage,
} from "../../components/Ui.tsx";
import { ScheduleListDialog } from "../requirements/ScheduleListDialog.tsx";
import { ArchiveReleaseDialog } from "./ArchiveReleaseDialog.tsx";
import {
  PlanActions,
  PublishReleaseDialog,
  ReleaseChangeList,
  type PlanPreview,
} from "./PlanActions.tsx";
import { VersionRequirementsDialog } from "./VersionRequirements.tsx";
import { ReviewNotify } from "./ReviewNotify.tsx";
import { auditLabel, batchName, daysUntilRelease, releaseDisplayName } from "./release-calendar.ts";
import { ReleaseDateField } from "./ReleaseDateField.tsx";

export function VersionsPage() {
  const releases = useReleases(100);
  const requirements = useRequirements(100);
  const workspaces = useWorkspaces(100);
  const repositories = useRepositories(100);
  const reviews = useReviews();
  const teamMode = useTeamMode();
  const members = useMembers(teamMode.enabled);
  const numbering = useVersionNumbering();
  const numberingEnabled = numbering.data?.enabled !== false;
  const create = useCreateRelease();
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const currentMember = teamMode.currentMember;
  const [ownerFilter, setOwnerFilter] = useOwnerFilter(currentMember);
  const memberMap = buildMemberDisplayMap(members.data?.items);
  const all = releases.data?.items ?? [];
  const rows = all
    .filter((item) => !item.archived_at)
    .sort((left, right) => {
      if (!left.release_date && !right.release_date) return 0;
      if (!left.release_date) return 1;
      if (!right.release_date) return -1;
      return left.release_date.localeCompare(right.release_date);
    });
  const activeRequirements = (requirements.data?.items ?? []).filter((item) => !item.cancelled_at);
  const linked = new Set(all.flatMap((item) => item.requirement_ids ?? []));
  const pending = activeRequirements.filter((item) => !linked.has(item.id));
  const visiblePendingCount = pending.filter((item) =>
    matchesOwnerFilter(item.owner, ownerFilter, currentMember),
  ).length;
  const allWorkspaces = workspaces.data?.items ?? [];
  const allRepositories = repositories.data?.items ?? [];
  const repoAliasById = new Map(allRepositories.map((repo) => [repo.id, repo.alias]));
  const needle = search.trim().toLowerCase();
  const ownerScopedRows = rows.filter((batch) => {
    if (ownerFilter === "all") return true;
    const batchReqs = activeRequirements.filter((item) =>
      (batch.requirement_ids ?? []).includes(item.id),
    );
    return batchReqs.some((req) => matchesOwnerFilter(req.owner, ownerFilter, currentMember));
  });
  const visibleRows = ownerScopedRows.filter((batch) => {
    if (!needle) return true;
    const batchReqs = activeRequirements.filter(
      (item) =>
        (batch.requirement_ids ?? []).includes(item.id) &&
        matchesOwnerFilter(item.owner, ownerFilter, currentMember),
    );
    const repoNames = batchReqs.flatMap((req) =>
      allWorkspaces
        .filter((ws) => ws.requirement_id === req.id)
        .flatMap((ws) =>
          (ws.repositories ?? []).map((entry) => repoAliasById.get(entry.repository_id) || ""),
        ),
    );
    const haystack = [
      batch.name,
      batch.release_date || "",
      batch.notes_md,
      ...batchReqs.flatMap((req) => [req.key, req.title, ownerSearchText(req.owner, memberMap)]),
      ...repoNames,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });

  return (
    <AppShell>
      <section className="page enter vr-page">
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">版本</h1>
            <span className="agent-count-pill">{ownerScopedRows.length}</span>
            <div className="vr-header-chips">
              {numberingEnabled ? (
                <span className="vr-meta-chip">
                  <span>最近已发布</span>
                  <strong>{numbering.data?.latest || "—"}</strong>
                </span>
              ) : null}
              <Link
                className={"vr-meta-chip is-link" + (visiblePendingCount > 0 ? " is-pending" : "")}
                to="/versions/unscheduled"
              >
                <span>待排期需求</span>
                <strong>{requirements.data ? visiblePendingCount : "—"}</strong>
              </Link>
            </div>
          </div>
          <div className="agent-page-actions">
            <OwnerFilterBar
              compact
              value={ownerFilter}
              onChange={setOwnerFilter}
              members={members.data?.items}
              currentMember={currentMember}
              ownersInList={activeRequirements.map((req) => req.owner)}
              ariaLabel="按负责人筛选版本"
            />
            {rows.length > 0 ? (
              <Search
                ariaLabel="搜索版本"
                value={search}
                placeholder="搜索日期、版本、需求或仓库"
                onChange={setSearch}
              />
            ) : null}
            <Link className="button-link" to="/versions/archives">
              归档
            </Link>
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              新建发布版本
            </button>
          </div>
        </header>
        {releases.isLoading ? (
          <p className="muted">正在加载发布计划…</p>
        ) : releases.isError ? (
          <ErrorState
            title="版本列表加载失败"
            error={releases.error}
            onRetry={() => void releases.refetch()}
          />
        ) : !rows.length ? (
          <div className="vr-empty-state">
            <h3>从一个发布日期开始</h3>
            <p>
              {numberingEnabled
                ? "新建版本并安排需求，系统会为有日期的版本自动编号。"
                : "新建版本并安排需求，系统默认使用发布日期作为版本名称。"}
            </p>
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              新建发布版本
            </button>
          </div>
        ) : !visibleRows.length ? (
          <Empty
            title="没有匹配的版本"
            detail={
              ownerFilter !== "all" && !needle
                ? "当前负责人视角下暂无版本，可切换为「全部」查看团队发布计划。"
                : "试试更换日期、需求编号、标题或仓库名搜索。"
            }
          />
        ) : (
          <div className="vr-list">
            {visibleRows.map((batch) => {
              const linkedRequirements = activeRequirements.filter((item) =>
                (batch.requirement_ids ?? []).includes(item.id),
              );
              const displayedRequirements = linkedRequirements.filter((item) =>
                matchesOwnerFilter(item.owner, ownerFilter, currentMember),
              );
              const plannedRepos = plannedReleaseRepositories(
                displayedRequirements,
                allWorkspaces,
                allRepositories,
              );
              const latest = reviews.data?.items.find((review) => review.release_id === batch.id);
              const displayName = releaseDisplayName(batch, numberingEnabled);
              const showDateTag = Boolean(batch.release_date) && displayName !== batch.release_date;
              const statusTone = batch.archived_at
                ? "archived"
                : batch.published_at
                  ? "published"
                  : "planned";
              const statusLabel = batch.archived_at
                ? "已归档"
                : batch.published_at
                  ? "已发布"
                  : batch.release_date
                    ? "待发布"
                    : "日期待定";
              const reqCountLabel =
                displayedRequirements.length !== linkedRequirements.length
                  ? `${displayedRequirements.length}/${linkedRequirements.length}`
                  : String(displayedRequirements.length);
              return (
                <article
                  className="vr-card is-draggable-entity"
                  key={batch.id}
                  draggable
                  onDragStart={(event) =>
                    startEntityDrag(event, { type: "release", id: batch.id, label: displayName })
                  }
                  onDragEnd={endEntityDrag}
                >
                  <header className="vr-card-head">
                    <div className="vr-card-identity">
                      <span
                        className="entity-drag-grip"
                        aria-hidden="true"
                        title="拖动版本到底部对话框快速引用"
                      >
                        <GripVertical size={13} />
                      </span>
                      <Link
                        className="vr-card-title-link"
                        to={"/versions/" + batch.id}
                        draggable={false}
                      >
                        <Calendar size={15} className="vr-cal-icon" />
                        <h2>{displayName}</h2>
                        {showDateTag ? (
                          <span className="vr-date-tag">{batch.release_date}</span>
                        ) : null}
                        <ArrowRight size={13} className="vr-title-arrow" />
                      </Link>
                      <span className={"vd-status-pill is-" + statusTone}>{statusLabel}</span>
                      <span className="vr-countdown">
                        <Clock size={12} />
                        {daysUntilRelease(batch.release_date)}
                      </span>
                      <ReleaseAuditBadge releaseId={batch.id} result={latest?.result} />
                    </div>
                    <div className="vr-card-tools">
                      <span className="vr-card-metrics">
                        <strong>{reqCountLabel}</strong> 需求
                        <span className="vr-metric-dot" />
                        <strong>{plannedRepos.length}</strong> 仓
                      </span>
                      <div className="vr-skill-group">
                        <BringToChatAction
                          className="vr-skill-chip"
                          handoff={buildChatHandoffState({
                            prefillSkillId: "staging-review",
                            prefillMentions: [
                              { type: "release", id: batch.id, label: displayName },
                            ],
                          })}
                          title={"在对话中对 " + displayName + " 执行 /staging-review"}
                        >
                          <Sparkles size={11} />
                          <code>/staging-review</code>
                        </BringToChatAction>
                      </div>
                    </div>
                  </header>
                  {batch.notes_md.trim() ? (
                    <p className="vr-card-notes">{batch.notes_md.trim()}</p>
                  ) : null}
                  <div className="vr-req-list">
                    {displayedRequirements.length ? (
                      displayedRequirements.map((requirement) => {
                        const meta = requirementWorkspaceMeta(
                          requirement.id,
                          allWorkspaces,
                          repoAliasById,
                        );
                        const shownRepos = meta.repos.slice(0, 3);
                        const extraRepos = meta.repos.length - shownRepos.length;
                        return (
                          <Link
                            className="vr-req-row is-draggable-entity"
                            key={requirement.id}
                            to={"/requirements/" + requirement.id}
                            draggable
                            onDragStart={(event) =>
                              startEntityDrag(
                                event,
                                {
                                  type: "requirement",
                                  id: requirement.id,
                                  label: `${requirement.key} ${requirement.title}`,
                                },
                                { stopPropagation: true },
                              )
                            }
                            onDragEnd={endEntityDrag}
                          >
                            <span className="vd-req-key">{requirement.key}</span>
                            <span className="vr-req-main">
                              <span className="vr-req-title">{requirement.title}</span>
                              {ownerFilter !== "mine" ? (
                                <OwnerBadge
                                  owner={requirement.owner}
                                  memberMap={memberMap}
                                  currentMember={currentMember}
                                />
                              ) : null}
                            </span>
                            <span className="vr-req-repos" title={meta.tooltip || "未关联"}>
                              {shownRepos.length ? (
                                <>
                                  {shownRepos.map((alias) => (
                                    <span className="vr-repo-chip" key={alias}>
                                      <GitBranch size={11} />
                                      {alias}
                                    </span>
                                  ))}
                                  {extraRepos > 0 ? (
                                    <span className="vr-repo-more">+{extraRepos}</span>
                                  ) : null}
                                </>
                              ) : (
                                <span className="vr-repo-empty">
                                  {meta.hasWorkspace ? "未挂载仓库" : "未关联"}
                                </span>
                              )}
                            </span>
                          </Link>
                        );
                      })
                    ) : (
                      <div className="vr-req-empty">
                        <span>没有关联需求</span>
                        <Link to={"/versions/" + batch.id}>进入版本添加需求 →</Link>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {creating ? (
          <NewVersionDialog
            pending={create.isPending}
            error={create.error instanceof ApiClientError ? create.error.message : ""}
            requirements={pending}
            onClose={() => setCreating(false)}
            onCreate={(body) => create.mutate(body, { onSuccess: () => setCreating(false) })}
          />
        ) : null}
      </section>
    </AppShell>
  );
}

export function UnscheduledPage() {
  const releases = useReleases(100);
  const requirements = useRequirements(100);
  const workspaces = useWorkspaces(100);
  const teamMode = useTeamMode();
  const members = useMembers(teamMode.enabled);
  const create = useCreateRelease();
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const currentMember = teamMode.currentMember;
  const [ownerFilter, setOwnerFilter] = useOwnerFilter(currentMember);
  const memberMap = buildMemberDisplayMap(members.data?.items);
  const linked = new Set(
    (releases.data?.items ?? []).flatMap((item) => item.requirement_ids ?? []),
  );
  const pending = (requirements.data?.items ?? []).filter(
    (item) => !item.cancelled_at && !linked.has(item.id),
  );
  const ownerScopedPending = pending.filter((item) =>
    matchesOwnerFilter(item.owner, ownerFilter, currentMember),
  );
  const keyword = search.trim().toLowerCase();
  const visible = ownerScopedPending.filter((item) => {
    const slugs = (workspaces.data?.items ?? [])
      .filter((workspace) => workspace.requirement_id === item.id)
      .map((workspace) => workspace.slug)
      .join(" ");
    const ownerText = ownerSearchText(item.owner, memberMap);
    return `${item.key} ${item.title} ${ownerText} ${slugs}`.toLowerCase().includes(keyword);
  });
  return (
    <AppShell>
      <section className="page enter vd-page">
        <div className="workspace-breadcrumb">
          <Link to="/versions">版本</Link>
          <span>/</span>
          <span>待排期</span>
        </div>
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">待排期</h1>
            <span className="agent-count-pill">{ownerScopedPending.length}</span>
          </div>
          <div className="agent-page-actions">
            <OwnerFilterBar
              compact
              value={ownerFilter}
              onChange={setOwnerFilter}
              members={members.data?.items}
              currentMember={currentMember}
              ownersInList={pending.map((item) => item.owner)}
              ariaLabel="按负责人筛选待排期需求"
            />
            <Search
              ariaLabel="搜索待排期需求"
              value={search}
              placeholder="搜索编号、标题或 Workspace"
              onChange={setSearch}
            />
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              新建发布版本
            </button>
          </div>
        </header>
        <section className="vd-panel">
          {requirements.isLoading ? (
            <p className="vd-empty-copy">正在加载需求…</p>
          ) : requirements.isError ? (
            <ErrorState
              title="待排期需求加载失败"
              error={requirements.error}
              onRetry={() => void requirements.refetch()}
            />
          ) : visible.length ? (
            <div className="vd-req-list">
              {visible.map((item) => {
                const related = (workspaces.data?.items ?? []).filter(
                  (workspace) => workspace.requirement_id === item.id,
                );
                const slugs = related.map((workspace) => workspace.slug).join("、");
                const repositoryCount = new Set(
                  related.flatMap((workspace) =>
                    (workspace.repositories ?? []).map((repository) => repository.repository_id),
                  ),
                ).size;
                return (
                  <div className="vr-unscheduled-row" key={item.id}>
                    <Link className="vr-unscheduled-link" to={"/requirements/" + item.id}>
                      <span className="vd-req-key">{item.key}</span>
                      <span className="vr-unscheduled-main">
                        <span className="vr-unscheduled-headline">
                          <strong>{item.title}</strong>
                          {ownerFilter !== "mine" ? (
                            <OwnerBadge
                              owner={item.owner}
                              memberMap={memberMap}
                              currentMember={currentMember}
                            />
                          ) : null}
                        </span>
                        <small>
                          {slugs ? "Workspace · " + slugs : "尚未关联 Workspace"} ·{" "}
                          {repositoryCount} 个仓库
                        </small>
                      </span>
                      <Icon name="arrow" />
                    </Link>
                    <ScheduleListDialog
                      requirement={item}
                      onScheduled={(updated) =>
                        notify(
                          `${item.key} 已关联 ${updated.name || updated.release_date || ""}`,
                          "success",
                        )
                      }
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <Empty
              title={pending.length ? "没有匹配的需求" : "暂无待排期需求"}
              detail={
                ownerFilter !== "all" && pending.length > 0 && !keyword
                  ? "当前负责人视角下暂无待排期需求，可切换为「全部」查看团队成员的需求。"
                  : pending.length
                    ? "试试其他编号或关键词。"
                    : "新建需求或解除版本关联后，会自动出现在这里。"
              }
            />
          )}
        </section>
        {creating ? (
          <NewVersionDialog
            pending={create.isPending}
            error={create.error instanceof ApiClientError ? create.error.message : ""}
            requirements={pending}
            onClose={() => setCreating(false)}
            onCreate={(body) => create.mutate(body, { onSuccess: () => setCreating(false) })}
          />
        ) : null}
      </section>
    </AppShell>
  );
}

export function VersionDetailPage() {
  const { id = "" } = useParams();
  const planNotice = (useLocation().state as { planNotice?: string } | null)?.planNotice || "";
  const releases = useReleases(100, true);
  const requirements = useRequirements(100, true);
  const workspaces = useWorkspaces(100, true);
  const repositories = useRepositories(100);
  const teamMode = useTeamMode();
  const members = useMembers(teamMode.enabled);
  const numbering = useVersionNumbering();
  const releaseAudit = useReleaseAudit(id);
  const reviews = useReviews();
  const currentMember = teamMode.currentMember;
  const [ownerFilter, setOwnerFilter] = useOwnerFilter(currentMember);
  const memberMap = buildMemberDisplayMap(members.data?.items);
  const numberingEnabled = numbering.data?.enabled !== false;
  const item = releases.data?.items.find((row) => row.id === id);
  const linked = (requirements.data?.items ?? []).filter(
    (requirement) =>
      !requirement.cancelled_at && (item?.requirement_ids ?? []).includes(requirement.id),
  );
  const visibleLinked = linked.filter((requirement) =>
    matchesOwnerFilter(requirement.owner, ownerFilter, currentMember),
  );
  const allWorkspaces = workspaces.data?.items ?? [];
  const planned = plannedReleaseRepositories(linked, allWorkspaces, repositories.data?.items ?? []);
  const releaseRepositories = planned.map((repository) => ({
    id: repository.id,
    alias: repository.alias,
  }));
  const latestReview = (reviews.data?.items ?? []).find((review) => review.release_id === item?.id);
  const ownedElsewhere = new Set(
    (releases.data?.items ?? [])
      .filter((release) => release.id !== item?.id)
      .flatMap((release) => release.requirement_ids ?? []),
  );
  const auditStatusText = releaseAudit.data?.stale
    ? "报告已过期"
    : auditLabel(latestReview?.result) || "未审查";
  const auditTone = releaseAudit.data?.stale
    ? "stale"
    : latestReview?.result === "PASS"
      ? "pass"
      : latestReview?.result
        ? "fail"
        : "idle";
  const uncoveredIds = new Set(
    (releaseAudit.data?.uncovered ?? []).map((entry) => entry.id || entry.key).filter(Boolean),
  );
  const displayName = item ? releaseDisplayName(item, numberingEnabled) : "版本";
  const showVersionChip =
    Boolean(item?.release_date) && numberingEnabled && displayName !== item?.release_date;
  const statusLabel = item?.archived_at
    ? "已归档"
    : item?.published_at
      ? "已发布"
      : item?.release_date
        ? "待发布"
        : "日期待定";
  const statusTone = item?.archived_at ? "archived" : item?.published_at ? "published" : "planned";

  return (
    <AppShell>
      <section className="page enter version-detail vd-page">
        {planNotice ? <ToastMessage>{planNotice}</ToastMessage> : null}
        <ArchivedNotice archivedAt={item?.archived_at} restoreLabel="前往归档中心恢复版本" />
        <div className="workspace-breadcrumb">
          <Link to="/versions">版本</Link>
          <span>/</span>
          <span>{displayName}</span>
        </div>
        {!item && releases.isLoading ? <div className="skeleton detail" /> : null}
        {!item && releases.isError ? (
          <ErrorState
            title="版本详情加载失败"
            error={releases.error}
            onRetry={() => void releases.refetch()}
          />
        ) : null}
        {!item && !releases.isLoading && !releases.isError && releases.data ? (
          <NotFoundState
            title="找不到该版本"
            detail="该版本可能已被删除，或当前访问链接已失效。"
            backTo="/versions"
            backLabel="返回版本列表"
          />
        ) : null}
        {item ? (
          <>
            <header className="vd-header">
              <div className="vd-header-main">
                <div className="vd-title-row">
                  <Calendar size={18} className="vd-title-icon" />
                  <h1>{item.release_date || "日期待定"}</h1>
                  {showVersionChip ? <span className="vd-version-pill">{displayName}</span> : null}
                  <span className={"vd-status-pill is-" + statusTone}>{statusLabel}</span>
                </div>
                {item.notes_md.trim() ? <p className="vd-notes">{item.notes_md.trim()}</p> : null}
              </div>
              <div className="vd-header-actions">
                <PlanActions release={item} requirements={linked} />
                {item.archived_at ? (
                  <ArchiveReleaseDialog releaseId={item.id} name={displayName} mode="restore" />
                ) : item.published_at ? (
                  <ArchiveReleaseDialog releaseId={item.id} name={displayName} />
                ) : (
                  <PublishReleaseDialog release={item} />
                )}
              </div>
            </header>

            <div className="vd-command-bar">
              <div className="vd-metrics">
                <div className="vd-metric">
                  <span>版本需求</span>
                  <strong>{linked.length}</strong>
                </div>
                <span className="vd-metric-sep" />
                <div className="vd-metric">
                  <span>聚合仓库</span>
                  <strong>{releaseRepositories.length}</strong>
                </div>
                <span className="vd-metric-sep" />
                <div className="vd-metric">
                  <span>最近审查</span>
                  <strong className={"vd-audit-value is-" + auditTone}>
                    <span className="vd-audit-dot" />
                    {auditStatusText}
                  </strong>
                </div>
                {releaseAudit.data?.scriptChanges?.status === "incomplete" ? (
                  <>
                    <span className="vd-metric-sep" />
                    <span className="script-change-incomplete">脚本变更未完成检查</span>
                  </>
                ) : null}
              </div>

              {!item.archived_at ? (
                <div className="vd-agent-actions">
                  <BringToChatAction
                    className="vd-skill-pill"
                    handoff={buildChatHandoffState({
                      prefillSkillId: "staging-review",
                      prefillMentions: [{ type: "release", id: item.id, label: displayName }],
                    })}
                  >
                    <Sparkles size={13} />
                    <code>/staging-review</code>
                  </BringToChatAction>
                  {latestReview || (releaseAudit.data?.results?.length ?? 0) > 0 ? (
                    <ReviewNotify
                      releaseId={item.id}
                      summary={latestReview?.summary || ""}
                      label="发送通知"
                    />
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="vd-grid">
              <section className="vd-panel">
                <div className="vd-panel-head">
                  <div className="vd-panel-title">
                    <Layers size={15} />
                    <h2>版本需求</h2>
                    <span className="agent-count-pill">
                      {visibleLinked.length !== linked.length
                        ? `${visibleLinked.length}/${linked.length}`
                        : linked.length}
                    </span>
                  </div>
                  <div className="vd-panel-actions">
                    {linked.length > 0 ? (
                      <OwnerFilterBar
                        compact
                        value={ownerFilter}
                        onChange={setOwnerFilter}
                        members={members.data?.items}
                        currentMember={currentMember}
                        ownersInList={linked.map((req) => req.owner)}
                        ariaLabel="按负责人筛选版本需求"
                      />
                    ) : null}
                    {item.archived_at ? null : (
                      <VersionRequirementsDialog
                        release={item}
                        memberMap={memberMap}
                        requirements={(requirements.data?.items ?? []).filter(
                          (requirement) =>
                            !requirement.cancelled_at && !ownedElsewhere.has(requirement.id),
                        )}
                      />
                    )}
                  </div>
                </div>
                {visibleLinked.length ? (
                  <div className="vd-req-list">
                    {visibleLinked.map((requirement) => {
                      const reqWorkspaces = allWorkspaces.filter(
                        (ws) => ws.requirement_id === requirement.id,
                      );
                      const reqRepoCount = new Set(
                        reqWorkspaces.flatMap((ws) =>
                          (ws.repositories ?? []).map((entry) => entry.repository_id),
                        ),
                      ).size;
                      const uncovered =
                        uncoveredIds.has(requirement.id) ||
                        uncoveredIds.has(requirement.key) ||
                        Boolean(latestReview?.summary?.includes("未覆盖需求：" + requirement.key));
                      return (
                        <Link
                          className="vd-req-row"
                          key={requirement.id}
                          to={"/requirements/" + requirement.id}
                          title={requirement.key + " " + requirement.title}
                        >
                          <span className="vd-req-key">{requirement.key}</span>
                          <span className="vd-req-main">
                            <span className="vd-req-title">{requirement.title}</span>
                            {ownerFilter !== "mine" ? (
                              <OwnerBadge
                                owner={requirement.owner}
                                memberMap={memberMap}
                                currentMember={currentMember}
                              />
                            ) : null}
                          </span>
                          <span className="vd-req-meta">
                            {uncovered ? (
                              <span className="vd-req-warn">未关联仓库</span>
                            ) : reqRepoCount > 0 ? (
                              <span className="vd-req-ok">{reqRepoCount} 仓</span>
                            ) : (
                              <span className="vd-req-muted">
                                {reqWorkspaces.length ? "未挂载仓库" : "待建 Workspace"}
                              </span>
                            )}
                          </span>
                        </Link>
                      );
                    })}
                  </div>
                ) : linked.length > 0 ? (
                  <p className="vd-empty-copy">
                    当前负责人视角下暂无需求，切换为「全部」可查看本版本其余 {linked.length}{" "}
                    条需求。
                  </p>
                ) : (
                  <p className="vd-empty-copy">尚未关联需求，点击右上角「管理需求」添加。</p>
                )}
              </section>

              <section className="vd-panel">
                <div className="vd-panel-head">
                  <div className="vd-panel-title">
                    <FolderGit2 size={15} />
                    <h2>聚合仓库</h2>
                    <span className="agent-count-pill">{releaseRepositories.length}</span>
                  </div>
                  {(releaseAudit.data?.results?.length ?? 0) > 0 || planned.length > 0 ? (
                    <div className="vd-legend">
                      <span>
                        <ReviewIcon state="included" label="版本内已包含" />
                        已包含
                      </span>
                      <span>
                        <ReviewIcon state="missing" label="版本内未包含" />
                        未包含
                      </span>
                      <span>
                        <ReviewIcon state="outside" label="非版本内" />
                        非版本内
                      </span>
                    </div>
                  ) : null}
                </div>

                {releaseAudit.data?.stale ? (
                  <div className="vd-callout" role="status">
                    版本范围或配置已变化，请通过 <code>/staging-review</code> 重新审查。
                  </div>
                ) : null}

                {releaseAudit.isLoading ? (
                  <p className="vd-empty-copy">正在加载聚合仓库…</p>
                ) : (releaseAudit.data?.results?.length ?? 0) ||
                  (releaseAudit.data?.excluded?.length ?? 0) ? (
                  <>
                    <div className="vd-repo-list">
                      {(releaseAudit.data?.results ?? []).map((repository) => {
                        const failed = repository.status === "ERROR";
                        const conflict = repository.status === "CONFLICT";
                        const scripts = (releaseAudit.data?.scriptChanges?.items ?? []).filter(
                          (entry) =>
                            entry.repository === repository.alias ||
                            entry.repository === repository.repositoryId,
                        );
                        return (
                          <div
                            className={"vd-repo-card" + (failed || conflict ? " is-alert" : "")}
                            key={repository.repositoryId || repository.alias}
                          >
                            <div className="vd-repo-head">
                              <div className="vd-repo-name">
                                <GitBranch size={14} />
                                <Link to={"/repositories/" + repository.repositoryId}>
                                  {repository.alias}
                                </Link>
                              </div>
                              <div className="vd-repo-summary">
                                <span>
                                  {failed
                                    ? "检查未完成"
                                    : conflict
                                      ? "合入基线冲突"
                                      : `${repository.branches.length} 个版本内分支`}
                                </span>
                                <ScriptChanges alias={repository.alias} items={scripts} />
                              </div>
                            </div>
                            <div className="vd-branch-list">
                              {repository.branches.map((branch) => {
                                const marker = branchMarker(branch.label);
                                return (
                                  <div
                                    className="vd-branch-item"
                                    key={branch.name}
                                    title={
                                      branch.name +
                                      " · " +
                                      marker.label +
                                      (repository.error ? "（" + repository.error + "）" : "")
                                    }
                                  >
                                    <ReviewIcon state={marker.state} label={marker.label} />
                                    <code>{branch.name}</code>
                                  </div>
                                );
                              })}
                              {repository.branches.length === 0 ? (
                                <span className="vd-empty-inline">未记录分支</span>
                              ) : null}
                              {(repository.outside ?? []).map((line) => (
                                <div className="vd-branch-item is-outside" key={line} title={line}>
                                  <ReviewIcon state="outside" label={line} />
                                  <code>{outsideText(line)}</code>
                                </div>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                      {(releaseAudit.data?.excluded ?? []).map((repository) => {
                        const matched = planned.find((p) => p.alias === repository.alias);
                        return (
                          <div className="vd-repo-card is-excluded" key={repository.alias}>
                            <div className="vd-repo-head">
                              <div className="vd-repo-name">
                                <GitBranch size={14} />
                                {matched ? (
                                  <Link to={"/repositories/" + matched.id}>{repository.alias}</Link>
                                ) : (
                                  <strong>{repository.alias}</strong>
                                )}
                              </div>
                              <div className="vd-repo-summary">
                                <span>
                                  不参与审查
                                  {repository.reason ? `（${repository.reason}）` : ""}
                                </span>
                              </div>
                            </div>
                            {matched?.branches.length ? (
                              <div className="vd-branch-list">
                                {matched.branches.map((branch) => (
                                  <div
                                    className="vd-branch-item"
                                    key={branch}
                                    title={branch + " · 不参与审查"}
                                  >
                                    <ReviewIcon state="unknown" label="不参与审查" />
                                    <code>{branch}</code>
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                    {(releaseAudit.data?.uncovered?.length ?? 0) > 0 ? (
                      <div className="vd-callout" role="status">
                        需求未关联仓库：
                        {(releaseAudit.data?.uncovered ?? [])
                          .map((requirement) => requirement.key)
                          .filter(Boolean)
                          .join("、")}
                      </div>
                    ) : null}
                  </>
                ) : planned.length ? (
                  <div className="vd-repo-list">
                    {planned.map((repository) => (
                      <div
                        className={
                          "vd-repo-card" + (repository.reviewEnabled ? "" : " is-excluded")
                        }
                        key={repository.id}
                      >
                        <div className="vd-repo-head">
                          <div className="vd-repo-name">
                            <GitBranch size={14} />
                            <Link to={"/repositories/" + repository.id}>{repository.alias}</Link>
                          </div>
                          <div className="vd-repo-summary">
                            <span>
                              {repository.reviewEnabled
                                ? `${repository.branches.length} 个版本内分支`
                                : "不参与审查"}
                            </span>
                          </div>
                        </div>
                        <div className="vd-branch-list">
                          {repository.branches.map((branch) => (
                            <div
                              className="vd-branch-item"
                              key={branch}
                              title={
                                branch +
                                " · " +
                                (repository.reviewEnabled ? "未审查" : "不参与审查")
                              }
                            >
                              <ReviewIcon
                                state="unknown"
                                label={repository.reviewEnabled ? "未审查" : "不参与审查"}
                              />
                              <code>{branch}</code>
                            </div>
                          ))}
                          {repository.branches.length === 0 ? (
                            <span className="vd-empty-inline">未记录分支</span>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="vd-empty-copy">
                    尚无聚合仓库。给需求创建或关联 Workspace 并挂载仓库后，将自动汇总于此。
                  </p>
                )}
              </section>
            </div>
          </>
        ) : null}
      </section>
    </AppShell>
  );
}

function plannedReleaseRepositories(
  requirements: Requirement[],
  workspaces: WorkspaceDefinition[],
  repositories: Repository[],
) {
  const planned = new Map<
    string,
    { id: string; alias: string; branches: string[]; reviewEnabled: boolean }
  >();
  for (const requirement of requirements) {
    const mounts = workspaces.filter((workspace) => workspace.requirement_id === requirement.id);
    const source = mounts.flatMap((workspace) => workspace.repositories ?? []);
    for (const entry of source) {
      const registered = repositories.find((repository) => repository.id === entry.repository_id);
      const current = planned.get(entry.repository_id) ?? {
        id: entry.repository_id,
        alias: registered?.alias || entry.repository_id,
        branches: [],
        reviewEnabled: registered?.review_enabled !== false,
      };
      if (entry.branch && !current.branches.includes(entry.branch))
        current.branches.push(entry.branch);
      planned.set(entry.repository_id, current);
    }
  }
  return [...planned.values()].sort(
    (left, right) => Number(!left.reviewEnabled) - Number(!right.reviewEnabled),
  );
}

function ReleaseAuditBadge({ releaseId, result }: { releaseId: string; result?: string }) {
  const audit = useReleaseAudit(releaseId);
  const stale = Boolean(audit.data?.stale);
  const label = stale ? "需重新审查" : auditLabel(result);
  if (!label) return null;
  const tone = stale ? "stale" : result === "PASS" ? "pass" : "fail";
  return (
    <span className={"vr-audit-badge is-" + tone}>
      <span className="vd-audit-dot" />
      {label}
    </span>
  );
}

function requirementWorkspaceMeta(
  requirementId: string,
  workspaces: WorkspaceDefinition[],
  repoAliasById: Map<string, string>,
) {
  const linked = workspaces.filter((item) => item.requirement_id === requirementId);
  if (!linked.length) {
    return { hasWorkspace: false, repos: [] as string[], tooltip: "" };
  }
  const slugs = linked.map((item) => item.slug).join("、");
  const repos = [
    ...new Set(
      linked.flatMap((item) =>
        (item.repositories ?? []).map(
          (mount) => repoAliasById.get(mount.repository_id) || mount.repository_id,
        ),
      ),
    ),
  ];
  return {
    hasWorkspace: true,
    repos,
    tooltip: repos.length ? `${slugs} (${repos.join(", ")})` : slugs,
  };
}

function ScriptChanges({
  alias,
  items,
}: {
  alias: string;
  items: Array<{ branch: string; path: string; reason: string }>;
}) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <>
      {" · "}
      <button type="button" className="aggregate-script-toggle" onClick={() => setOpen(true)}>
        脚本变更
      </button>
      {open
        ? createPortal(
            <>
              <div className="dialog-overlay" onClick={() => setOpen(false)} />
              <div
                className="dialog-content aggregate-script-dialog"
                role="dialog"
                aria-label={alias + " 脚本变更"}
              >
                <h2>{alias} 脚本变更</h2>
                <p>共 {items.length} 项表结构或字段类型变更。</p>
                <ul className="aggregate-script-list">
                  {items.map((item) => (
                    <li key={(item.branch || "") + ":" + item.path}>
                      <code>
                        {item.branch ? "分支" + item.branch + " · " : ""}
                        {item.path}
                      </code>
                      <span>{item.reason}</span>
                    </li>
                  ))}
                </ul>
                <div className="dialog-actions">
                  <button type="button" onClick={() => setOpen(false)}>
                    关闭
                  </button>
                </div>
              </div>
            </>,
            document.body,
          )
        : null}
    </>
  );
}

function ReviewIcon({
  state,
  label,
}: {
  state: "included" | "missing" | "outside" | "unknown";
  label: string;
}) {
  return (
    <span className={"aggregate-review-icon " + state} title={label} role="img" aria-label={label}>
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        aria-hidden="true"
      >
        {state === "included" ? (
          <path d="m3 8 3 3 7-7" />
        ) : state === "missing" ? (
          <path d="m4 4 8 8M12 4l-8 8" />
        ) : state === "outside" ? (
          <path d="M8 3v10M3 8h10" />
        ) : (
          <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
        )}
      </svg>
    </span>
  );
}

function branchMarker(label: string): {
  state: "included" | "missing" | "outside" | "unknown";
  label: string;
} {
  if (label.startsWith("分支异常")) return { state: "missing", label };
  if (label.startsWith("已包含（提交号不同）"))
    return { state: "included", label: "版本内已包含（提交号不同）" };
  if (label.startsWith("已包含")) return { state: "included", label: "版本内已包含" };
  if (label.startsWith("未包含")) return { state: "missing", label: "版本内" + label };
  return { state: "unknown", label: label || "未完成检查" };
}

function outsideText(line: string) {
  return line.replace(/^非版本内：/, "").replace(/ · .*$/, "");
}

function NewVersionDialog({
  pending,
  error,
  requirements,
  onClose,
  onCreate,
}: {
  pending: boolean;
  error: string;
  requirements: Requirement[];
  onClose: () => void;
  onCreate: (body: {
    notes_md: string;
    release_date: string;
    requirement_ids: string[];
    token: string;
  }) => void;
}) {
  const [date, setDate] = useState("");
  const [notes, setNotes] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const busy = pending || previewing;
  return (
    <>
      <div className="dialog-overlay" onClick={() => !busy && onClose()} />
      <div className="dialog-content release-plan-dialog" role="dialog" aria-label="新建发布版本">
        <h2>新建发布版本</h2>
        <p>先确定日期，版本号按排期自动生成。保存前可预览所有编号变化，不移动 Workspace。</p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!preview) {
              const params = new URLSearchParams({ release_date: date });
              selected.forEach((id) => params.append("requirement_ids", id));
              setPreviewing(true);
              setPreviewError("");
              void apiFetch<PlanPreview>(`/api/releases/create-preview?${params.toString()}`)
                .then((result) => setPreview(result))
                .catch((reason: unknown) => {
                  setPreviewError(reason instanceof Error ? reason.message : "无法预览");
                })
                .finally(() => setPreviewing(false));
              return;
            }
            onCreate({
              notes_md: notes,
              release_date: date,
              requirement_ids: selected,
              token: preview.token,
            });
          }}
        >
          {preview ? (
            <div className="release-preview">
              <h3>编号变更预览</h3>
              <p>{preview.summary}</p>
              {preview.name ? (
                <p>
                  {date || "日期待定"} · <strong>{batchName(preview.name)}</strong>
                </p>
              ) : null}
              <ReleaseChangeList changes={preview.changes} />
              <small>仅保存上面的计划及编号变化，需求和 Workspace 的稳定关联保持不变。</small>
            </div>
          ) : (
            <>
              <div className="release-form-grid">
                <label>
                  计划发布日期
                  <ReleaseDateField
                    value={date}
                    disabled={busy}
                    plan={{}}
                    onChange={(next) => {
                      setDate(next);
                      setPreview(null);
                    }}
                  />
                  <small>一天只安排一个版本；日期留空则暂不编号。</small>
                </label>
              </div>
              <label>
                计划说明
                <textarea
                  aria-label="计划说明"
                  value={notes}
                  disabled={busy}
                  placeholder="本次发布的目标或注意事项"
                  onChange={(event) => setNotes(event.target.value)}
                />
              </label>
              <fieldset className="release-pick" disabled={busy}>
                <legend>关联待排期需求 · {selected.length}</legend>
                {requirements.map((requirement) => (
                  <label key={requirement.id}>
                    <input
                      type="checkbox"
                      checked={selected.includes(requirement.id)}
                      onChange={(event) => {
                        setPreview(null);
                        setSelected((current) =>
                          event.target.checked
                            ? [...current, requirement.id]
                            : current.filter((id) => id !== requirement.id),
                        );
                      }}
                    />
                    <span title={requirement.title}>
                      <small>{requirement.key}</small>
                      <strong>{requirement.title}</strong>
                    </span>
                  </label>
                ))}
                {requirements.length ? null : <p>暂无可选需求</p>}
              </fieldset>
            </>
          )}
          {previewError ? <p role="alert">{previewError}</p> : null}
          {error ? <p role="alert">{error}</p> : null}
          <div className="dialog-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => (preview ? setPreview(null) : onClose())}
            >
              {preview ? "返回调整" : "取消"}
            </button>
            <button className="primary" disabled={busy}>
              {busy ? "处理中…" : preview ? "确认创建" : "预览变更"}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}
