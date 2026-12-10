import {
  useCreateRelease,
  useReleases,
  useRepositories,
  useReviews,
  useVersionNumbering,
  useWorkspaces,
  useRequirements,
} from "../../api/hooks.ts";
import { useAuditRelease, useReleaseAudit } from "../../api/local.ts";
import type { Release, Repository, Requirement, WorkspaceDefinition } from "../../api/types.ts";
import { ApiClientError, apiFetch } from "../../api/client.ts";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useParams } from "react-router-dom";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { ArchivedNotice, Empty, Icon, notify, ToastMessage } from "../../components/Ui.tsx";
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
import { PushPlanDialog } from "./PushPlanDialog.tsx";
import { auditLabel, batchName, daysUntilRelease } from "./release-calendar.ts";
import { ReleaseDateField } from "./ReleaseDateField.tsx";
import { WorkbenchFrame } from "../workbench/WorkbenchPage.tsx";

export function VersionsPage({ archived = false }: { archived?: boolean }) {
  const releases = useReleases(100);
  const requirements = useRequirements(100);
  const workspaces = useWorkspaces(100);
  const repositories = useRepositories(100);
  const reviews = useReviews();
  const numbering = useVersionNumbering();
  const create = useCreateRelease();
  const [creating, setCreating] = useState(false);
  const all = releases.data?.items ?? [];
  const rows = all.filter((item) => Boolean(item.archived_at) === archived);
  const linked = new Set(all.flatMap((item) => item.requirement_ids ?? []));
  const pending = (requirements.data?.items ?? []).filter(
    (item) => !item.cancelled_at && !linked.has(item.id) && !archived,
  );
  const groups = new Map<string, Release[]>();
  for (const row of rows) {
    const key = row.release_date || "";
    groups.set(key, [...(groups.get(key) || []), row]);
  }
  return (
    <WorkbenchFrame>
      <section className="page enter release-calendar">
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">{archived ? "已归档版本" : "版本"}</h1>
            <span className="agent-count-pill">{rows.length}</span>
            {archived ? null : (
              <div className="release-context-inline">
                <span className="release-meta-chip">
                  最近已发布 <strong>{numbering.data?.latest || "—"}</strong>
                </span>
                <Link className="release-meta-chip is-link is-pending" to="/versions/unscheduled">
                  <span>待排期需求</span>
                  <strong>{requirements.data ? pending.length : "—"}</strong>
                </Link>
              </div>
            )}
          </div>
          <div className="agent-page-actions">
            {archived ? (
              <Link className="button-link" to="/versions">
                返回版本
              </Link>
            ) : (
              <Link className="button-link" to="/versions/archives">
                归档
              </Link>
            )}
            {archived ? null : (
              <button type="button" className="primary" onClick={() => setCreating(true)}>
                新建发布版本
              </button>
            )}
          </div>
        </header>
        {releases.isError ? <div className="error-box">版本加载失败</div> : null}
        {releases.isLoading ? (
          <p className="muted">正在加载发布计划…</p>
        ) : !rows.length ? (
          <div className="release-empty">
            <h3>{archived ? "还没有归档版本" : "从一个发布日期开始"}</h3>
            <p>
              {archived
                ? "归档后的版本会出现在这里。"
                : "新建版本并安排需求，系统会为有日期的版本自动编号。"}
            </p>
            {archived ? null : (
              <button type="button" className="primary" onClick={() => setCreating(true)}>
                新建发布版本
              </button>
            )}
          </div>
        ) : (
          <div className="release-timeline">
            {[...groups.entries()]
              .sort((left, right) => {
                if (!left[0]) return 1;
                if (!right[0]) return -1;
                return left[0].localeCompare(right[0]);
              })
              .map(([date, batches]) => (
                <section className="release-day" key={date || "undated"}>
                  <header>
                    <span>{date ? date.slice(0, 7) : "待定"}</span>
                    <strong>{date ? date.slice(8) : "—"}</strong>
                  </header>
                  <div>
                    {batches.map((batch) => {
                      const linkedRequirements = (requirements.data?.items ?? []).filter((item) =>
                        (batch.requirement_ids ?? []).includes(item.id),
                      );
                      const latest = reviews.data?.items.find(
                        (review) => review.release_id === batch.id,
                      );
                      return (
                        <article className="release-batch-card" key={batch.id}>
                          <div className="release-batch-summary">
                            <Link to={"/versions/" + batch.id}>
                              <span
                                className={
                                  "release-state" + (batch.published_at ? " published" : "")
                                }
                              >
                                {batch.published_at ? "已发布" : date ? "待发布" : "日期待定"}
                              </span>
                              <h2>{batchName(batch.name)}</h2>
                              {batch.notes_md.trim() ? <p>{batch.notes_md.trim()}</p> : null}
                              <div>
                                <span>{daysUntilRelease(batch.release_date)}</span>
                                <span>
                                  {linkedRequirements.length} 个需求
                                  <ReleaseAuditMark releaseId={batch.id} result={latest?.result} />
                                </span>
                              </div>
                            </Link>
                          </div>
                          <div className="release-batch-requirements">
                            {linkedRequirements.length ? (
                              linkedRequirements.map((requirement) => {
                                const summary = workspaceSummary(
                                  requirement.id,
                                  workspaces.data?.items ?? [],
                                  repositories.data?.items ?? [],
                                );
                                return (
                                  <Link
                                    className="release-batch-requirement"
                                    key={requirement.id}
                                    to={"/requirements/" + requirement.id}
                                  >
                                    <b>{requirement.key}</b>
                                    <strong>{requirement.title}</strong>
                                    <em
                                      className={summary ? undefined : "is-empty"}
                                      title={summary || "未关联"}
                                    >
                                      {summary || "未关联"}
                                    </em>
                                  </Link>
                                );
                              })
                            ) : (
                              <p className="is-empty">没有关联需求</p>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </section>
              ))}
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
    </WorkbenchFrame>
  );
}

export function UnscheduledPage() {
  const releases = useReleases(100);
  const requirements = useRequirements(100);
  const workspaces = useWorkspaces(100);
  const create = useCreateRelease();
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const linked = new Set(
    (releases.data?.items ?? []).flatMap((item) => item.requirement_ids ?? []),
  );
  const pending = (requirements.data?.items ?? []).filter(
    (item) => !item.cancelled_at && !linked.has(item.id),
  );
  const keyword = search.trim().toLowerCase();
  const visible = pending.filter((item) => {
    const slugs = (workspaces.data?.items ?? [])
      .filter((workspace) => workspace.requirement_id === item.id)
      .map((workspace) => workspace.slug)
      .join(" ");
    return `${item.key} ${item.title} ${slugs}`.toLowerCase().includes(keyword);
  });
  return (
    <WorkbenchFrame>
      <section className="page enter unified-detail unscheduled-detail">
        <div className="workspace-breadcrumb">
          <Link to="/versions">版本</Link>
          <span>/</span>
          <span>待排期</span>
        </div>
        <div className="detail-hero">
          <div>
            <div className="eyebrow">系统默认分组</div>
            <h1>待排期</h1>
            <p>未关联版本的需求自动汇总于此。解除版本关联后，需求会重新回到这里。</p>
          </div>
          <div className="workspace-actions">
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              新建发布版本
            </button>
          </div>
        </div>
        <div className="unified-main">
          <article className="panel">
            <div className="panel-heading">
              <h3>
                待排期需求 <small>{pending.length}</small>
              </h3>
              <input
                className="unscheduled-search"
                aria-label="搜索待排期需求"
                placeholder="搜索编号、标题或 Workspace"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            {requirements.isError ? <div className="error-box">需求加载失败</div> : null}
            {requirements.isLoading ? (
              <p className="muted">正在加载需求…</p>
            ) : visible.length ? (
              visible.map((item) => {
                const related = (workspaces.data?.items ?? []).filter(
                  (workspace) => workspace.requirement_id === item.id,
                );
                const slugs = related.map((workspace) => workspace.slug).join("、");
                const repositoryCount = related.length
                  ? new Set(
                      related.flatMap((workspace) =>
                        (workspace.repositories ?? []).map(
                          (repository) => repository.repository_id,
                        ),
                      ),
                    ).size
                  : (item.repositories ?? []).length;
                return (
                  <div className="unscheduled-row" key={item.id}>
                    <Link
                      className="relation-card unscheduled-requirement"
                      to={"/requirements/" + item.id}
                    >
                      <div>
                        <b>{item.key}</b>
                        <span>
                          <strong>{item.title}</strong>
                          <small>
                            {slugs ? "Workspace · " + slugs : "尚未关联 Workspace"} ·{" "}
                            {repositoryCount} 个仓库
                          </small>
                        </span>
                      </div>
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
              })
            ) : (
              <Empty
                title={pending.length ? "没有匹配的需求" : "暂无待排期需求"}
                detail={
                  pending.length
                    ? "试试其他编号或关键词。"
                    : "新建需求或解除版本关联后，会自动出现在这里。"
                }
              />
            )}
          </article>
        </div>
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
    </WorkbenchFrame>
  );
}

export function VersionDetailPage() {
  const { id = "" } = useParams();
  const planNotice = (useLocation().state as { planNotice?: string } | null)?.planNotice || "";
  const releases = useReleases(100, true);
  const requirements = useRequirements(100, true);
  const workspaces = useWorkspaces(100, true);
  const repositories = useRepositories(100);
  const releaseAudit = useReleaseAudit(id);
  const audit = useAuditRelease();
  const reviews = useReviews();
  const item = releases.data?.items.find((row) => row.id === id);
  const linked = (requirements.data?.items ?? []).filter((requirement) =>
    (item?.requirement_ids ?? []).includes(requirement.id),
  );
  const planned = plannedReleaseRepositories(
    linked,
    workspaces.data?.items ?? [],
    repositories.data?.items ?? [],
  );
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
  const uncoveredIds = new Set(
    (releaseAudit.data?.uncovered ?? []).map((entry) => entry.id || entry.key).filter(Boolean),
  );
  return (
    <WorkbenchFrame>
      <section className="page enter unified-detail version-detail">
        {planNotice ? <ToastMessage>{planNotice}</ToastMessage> : null}
        <ArchivedNotice archivedAt={item?.archived_at} restoreLabel="前往归档中心恢复版本" />
        <div className="workspace-breadcrumb">
          <Link to="/versions">版本</Link>
          <span>/</span>
          <span>{item?.name || "版本"}</span>
        </div>
        {!item && releases.isLoading ? <div className="skeleton detail" /> : null}
        {!item && !releases.isLoading && releases.data ? <p>找不到版本</p> : null}
        {item ? (
          <>
            <div className="detail-hero">
              <div>
                <h1>{item.release_date || "日期待定"}</h1>
                <p className="release-hero-number">
                  {item.release_date ? item.name : "未编号"}
                  {item.published_at ? " · 已发布" : ""}
                </p>
                <p>{item.notes_md || "未添加版本说明"}</p>
                <div className="version-overview">
                  <span>
                    需求 <strong>{linked.length}</strong>
                  </span>
                  <span>
                    仓库 <strong>{releaseRepositories.length}</strong>
                  </span>
                  <span>
                    最近审查{" "}
                    <strong
                      className={
                        "result-text " +
                        (releaseAudit.data?.stale ? "" : latestReview?.result || "")
                      }
                    >
                      {auditStatusText}
                    </strong>
                  </span>
                </div>
              </div>
              <div className="workspace-actions">
                <PlanActions release={item} requirements={linked} />
                {item.archived_at ? (
                  <ArchiveReleaseDialog releaseId={item.id} name={item.name} mode="restore" />
                ) : item.published_at ? (
                  <ArchiveReleaseDialog releaseId={item.id} name={item.name} />
                ) : (
                  <PublishReleaseDialog release={item} />
                )}
              </div>
            </div>
            <div className="unified-layout">
              <div className="unified-main">
                <article className="panel span-2">
                  <div className="panel-heading">
                    <h3>版本需求</h3>
                    {item.archived_at || item.published_at ? null : (
                      <VersionRequirementsDialog
                        release={item}
                        requirements={(requirements.data?.items ?? []).filter(
                          (requirement) => !ownedElsewhere.has(requirement.id),
                        )}
                      />
                    )}
                  </div>
                  {linked.length ? (
                    <div className="version-requirement-list">
                      {linked.map((requirement) => {
                        const uncovered =
                          uncoveredIds.has(requirement.id) ||
                          uncoveredIds.has(requirement.key) ||
                          Boolean(
                            latestReview?.summary?.includes("未覆盖需求：" + requirement.key),
                          );
                        return (
                          <Link
                            className="version-requirement-row"
                            key={requirement.id}
                            to={"/requirements/" + requirement.id}
                            title={requirement.key + " " + requirement.title}
                          >
                            <b>{requirement.key}</b>
                            <strong>{requirement.title}</strong>
                            {uncovered ? (
                              <span className="version-requirement-uncovered">未配置仓库</span>
                            ) : null}
                          </Link>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="muted">尚未关联需求，点击“管理需求”添加。</p>
                  )}
                </article>
              </div>
              <aside className="version-repositories-column">
                <article className="panel aggregate-review-panel">
                  <div className="panel-heading aggregate-review-heading">
                    <h3>聚合仓库</h3>
                    <div className="aggregate-review-heading-actions">
                      {(releaseAudit.data?.results?.length ?? 0) > 0 ? (
                        <span
                          className={
                            "aggregate-review-result " +
                            (releaseAudit.data?.stale
                              ? "unknown"
                              : latestReview?.result === "PASS"
                                ? "pass"
                                : "fail")
                          }
                        >
                          {releaseAudit.data?.stale
                            ? "报告已过期"
                            : latestReview?.result === "PASS"
                              ? "审查通过"
                              : "审查不通过"}
                        </span>
                      ) : null}
                      {releaseAudit.data?.scriptChanges?.status === "incomplete" ? (
                        <span className="script-change-incomplete">脚本变更未完成检查</span>
                      ) : null}
                      {!item.archived_at ? (
                        <Link
                          className="agent-handoff-btn"
                          to="/chat"
                          state={buildChatHandoffState({
                            prefillSkillId: "staging-review",
                            prefillMentions: [{ type: "release", id: item.id, label: item.name }],
                          })}
                        >
                          <Sparkles size={13} />
                          <code>/staging-review</code>
                        </Link>
                      ) : null}
                      {!item.archived_at ? (
                        <Link
                          className="agent-handoff-btn"
                          to="/chat"
                          state={buildChatHandoffState({
                            prefillSkillId: "push-plan",
                            prefillMentions: [{ type: "release", id: item.id, label: item.name }],
                          })}
                        >
                          <Sparkles size={13} />
                          <code>/push-plan</code>
                        </Link>
                      ) : null}
                      {!item.archived_at ? <PushPlanDialog releaseId={item.id} /> : null}
                      {!item.archived_at &&
                      (latestReview || (releaseAudit.data?.results?.length ?? 0) > 0) ? (
                        <ReviewNotify
                          releaseId={item.id}
                          summary={latestReview?.summary || ""}
                          label="发送通知"
                        />
                      ) : null}
                      {!item.archived_at ? (
                        <button
                          className="primary"
                          type="button"
                          disabled={audit.isPending}
                          onClick={() => audit.mutate(item.id)}
                        >
                          {audit.isPending
                            ? "审查中…"
                            : latestReview || (releaseAudit.data?.results?.length ?? 0) > 0
                              ? "重新审查"
                              : "本机审查"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {audit.error instanceof ApiClientError ? (
                    <p role="alert">{audit.error.message}</p>
                  ) : null}
                  {releaseAudit.data?.stale ? (
                    <p className="aggregate-review-note">版本范围或配置已变化，请重新审查。</p>
                  ) : null}
                  {releaseAudit.isLoading ? (
                    <p className="ir-note">正在加载聚合仓库…</p>
                  ) : (releaseAudit.data?.results?.length ?? 0) ||
                    (releaseAudit.data?.excluded?.length ?? 0) ? (
                    <>
                      <div className="aggregate-review-legend">
                        <ReviewIcon state="included" label="版本内已包含" />
                        已包含 <ReviewIcon state="missing" label="版本内未包含" />
                        未包含 <ReviewIcon state="outside" label="非版本内" />
                        非版本内
                      </div>
                      <div className="version-repository-groups">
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
                              className="version-repository-group"
                              key={repository.repositoryId || repository.alias}
                            >
                              <div className="version-repository-heading">
                                <span className="aggregate-repo-icon">
                                  <Icon name="repo" />
                                </span>
                                <Link to={"/repositories/" + repository.repositoryId}>
                                  {repository.alias}
                                </Link>
                                <small>
                                  {failed
                                    ? "检查未完成"
                                    : conflict
                                      ? "合入 production 冲突"
                                      : repository.branches.length + " 个版本内分支"}
                                  <ScriptChanges alias={repository.alias} items={scripts} />
                                </small>
                              </div>
                              <div className="version-branch-list">
                                {repository.branches.map((branch) => {
                                  const marker = branchMarker(branch.label);
                                  return (
                                    <div
                                      className="aggregate-branch aggregate-reviewed-branch"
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
                                  <span className="muted">未记录分支</span>
                                ) : null}
                                {(repository.outside ?? []).map((line) => (
                                  <div
                                    className="aggregate-branch aggregate-reviewed-branch aggregate-outside-branch"
                                    key={line}
                                    title={line}
                                  >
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
                            <div className="version-repository-group" key={repository.alias}>
                              <div className="version-repository-heading">
                                <span className="aggregate-repo-icon">
                                  <Icon name="repo" />
                                </span>
                                {matched ? (
                                  <Link to={"/repositories/" + matched.id}>{repository.alias}</Link>
                                ) : (
                                  <strong>{repository.alias}</strong>
                                )}
                                <small>
                                  不参与审查
                                  {repository.reason ? "（" + repository.reason + "）" : ""}
                                </small>
                              </div>
                              {matched?.branches.length ? (
                                <div className="version-branch-list">
                                  {matched.branches.map((branch) => (
                                    <div
                                      className="aggregate-branch aggregate-reviewed-branch"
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
                        <p className="aggregate-review-note" role="status">
                          需求未配置仓库：
                          {(releaseAudit.data?.uncovered ?? [])
                            .map((requirement) => requirement.key)
                            .filter(Boolean)
                            .join("、")}
                        </p>
                      ) : null}
                    </>
                  ) : planned.length ? (
                    <>
                      <div className="aggregate-review-legend">
                        <ReviewIcon state="included" label="版本内已包含" />
                        已包含 <ReviewIcon state="missing" label="版本内未包含" />
                        未包含 <ReviewIcon state="outside" label="非版本内" />
                        非版本内
                      </div>
                      <div className="version-repository-groups">
                        {planned.map((repository) => (
                          <div className="version-repository-group" key={repository.id}>
                            <div className="version-repository-heading">
                              <span className="aggregate-repo-icon">
                                <Icon name="repo" />
                              </span>
                              <Link to={"/repositories/" + repository.id}>{repository.alias}</Link>
                              <small>
                                {repository.reviewEnabled
                                  ? repository.branches.length + " 个版本内分支"
                                  : "不参与审查"}
                              </small>
                            </div>
                            <div className="version-branch-list">
                              {repository.branches.map((branch) => (
                                <div
                                  className="aggregate-branch aggregate-reviewed-branch"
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
                                <span className="muted">未记录分支</span>
                              ) : null}
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <p className="ir-note">尚无关联仓库</p>
                  )}
                </article>
              </aside>
            </div>
          </>
        ) : null}
      </section>
    </WorkbenchFrame>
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
    const source = mounts.length
      ? mounts.flatMap((workspace) => workspace.repositories ?? [])
      : (requirement.repositories ?? []);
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

function ReleaseAuditMark({ releaseId, result }: { releaseId: string; result?: string }) {
  const audit = useReleaseAudit(releaseId);
  const label = audit.data?.stale ? "需重新审查" : auditLabel(result);
  if (!label) return null;
  return <> · {label}</>;
}

function workspaceSummary(
  requirementId: string,
  workspaces: WorkspaceDefinition[],
  repositories: Repository[],
) {
  const linked = workspaces.filter((item) => item.requirement_id === requirementId);
  if (!linked.length) return "";
  const slug = linked.map((item) => item.slug).join("、");
  const names = [
    ...new Set(
      linked.flatMap((item) =>
        (item.repositories ?? []).map(
          (mount) =>
            repositories.find((repository) => repository.id === mount.repository_id)?.alias ||
            mount.repository_id,
        ),
      ),
    ),
  ];
  return names.length ? slug + "(" + names.join(", ") + ")" : slug;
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
