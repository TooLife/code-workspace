import { useState } from "react";
import { Link } from "react-router-dom";
import { formatTime } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Version } from "../../shared/types.ts";
import { Empty } from "../../shared/ui/Empty.tsx";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { ReleaseDateField } from "../releases/ReleasePlanning";
import { ArchiveVersionDialog } from "./ArchiveVersionDialog.tsx";
import { ArchiveWorkspaceDialog } from "./ArchiveWorkspaceDialog.tsx";
import { RestoreRequirementButton } from "./RestoreRequirementButton.tsx";
export type ArchiveRequirement = {
  id: string;
  key: string;
  title: string;
  workspaceId?: string;
  workspaceSlug?: string;
  workspaces?: Array<{ id: string; slug: string }>;
  releaseDate: string | null;
  archivedAt: string;
  cancelledAt?: string | null;
  versions: Array<{ id: string; name: string; releaseDate?: string | null }>;
  repositories: Array<{ id: string; alias: string }>;
};

export function ArchiveCenter() {
  const { data, error, isLoading } = useApiQuery<{
    versions: Array<Version & { workspaceCount: number }>;
    requirements: ArchiveRequirement[];
    workspaces?: Array<{
      id: string;
      slug: string;
      description: string;
      kind: "local" | "virtual";
      archivedAt: string;
    }>;
  }>(["archives"], "/archives");
  const [view, setView] = useState<"versions" | "requirements" | "workspaces">("versions");
  const [search, setSearch] = useState("");
  const [versionId, setVersionId] = useState("");
  const [repositoryId, setRepositoryId] = useState("");
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");
  const allRequirements = data?.requirements || [];
  const allVersions = data?.versions || [];
  const allWorkspaces = data?.workspaces || [];
  const repos = [
    ...new Map(
      allRequirements.flatMap((r) => r.repositories.map((repo) => [repo.id, repo] as const)),
    ).values(),
  ].sort((a, b) => a.alias.localeCompare(b.alias));
  const needle = search.trim().toLowerCase();
  const inRange = (date?: string | null) =>
    (!from && !until) || Boolean(date && (!from || date >= from) && (!until || date <= until));
  const requirements = allRequirements.filter(
    (r) =>
      (!needle ||
        [
          r.key,
          r.title,
          r.workspaceSlug,
          ...r.versions.map((v) => v.name),
          ...r.repositories.map((repo) => repo.alias),
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle)) &&
      (!versionId || r.versions.some((v) => v.id === versionId)) &&
      (!repositoryId || r.repositories.some((repo) => repo.id === repositoryId)) &&
      inRange(r.releaseDate),
  );
  const groups = [...new Set(requirements.map((r) => r.releaseDate || ""))].sort((a, b) =>
    !a ? 1 : !b ? -1 : b.localeCompare(a),
  );
  const versions = allVersions
    .filter(
      (v) =>
        (!needle || [v.name, v.notesMd].join(" ").toLowerCase().includes(needle)) &&
        inRange(v.releaseDate),
    )
    .sort((a, b) =>
      !a.releaseDate && !b.releaseDate
        ? a.name.localeCompare(b.name)
        : !a.releaseDate
          ? 1
          : !b.releaseDate
            ? -1
            : b.releaseDate.localeCompare(a.releaseDate),
    );
  return (
    <section className="page enter archive-center">
      <div className="workspace-breadcrumb">
        <Link to="/versions">版本</Link>
        <span>/</span>
        <span>归档中心</span>
      </div>
      <div className="archive-filters">
        <input
          aria-label="搜索归档"
          placeholder={
            view === "requirements"
              ? "搜索需求编号、标题、Workspace 或仓库"
              : view === "workspaces"
                ? "搜索 Workspace 名称或说明"
                : "搜索版本号或说明"
          }
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {view === "requirements" && (
          <>
            <select
              aria-label="筛选版本"
              value={versionId}
              onChange={(e) => setVersionId(e.target.value)}
            >
              <option value="">全部版本</option>
              {allVersions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
            <select
              aria-label="筛选仓库"
              value={repositoryId}
              onChange={(e) => setRepositoryId(e.target.value)}
            >
              <option value="">全部仓库</option>
              {repos.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.alias}
                </option>
              ))}
            </select>
          </>
        )}
        <label>
          发布起始
          <ReleaseDateField compact label="发布起始日期" value={from} onChange={setFrom} />
        </label>
        <label>
          截止
          <ReleaseDateField compact label="发布截止日期" value={until} onChange={setUntil} />
        </label>
        <div className="archive-view-switch" role="group" aria-label="归档视图">
          <button
            type="button"
            aria-pressed={view === "versions"}
            onClick={() => setView("versions")}
          >
            版本 <small>{allVersions.length}</small>
          </button>
          <button
            type="button"
            aria-pressed={view === "requirements"}
            onClick={() => setView("requirements")}
          >
            需求 <small>{allRequirements.length}</small>
          </button>
          <button
            type="button"
            aria-pressed={view === "workspaces"}
            onClick={() => setView("workspaces")}
          >
            Workspace <small>{allWorkspaces.length}</small>
          </button>
        </div>
      </div>
      {from && until && from > until && <p className="error-box">起始日期不能晚于截止日期。</p>}
      {error ? (
        <ErrorState error={error} />
      ) : isLoading ? (
        <div className="skeleton detail" />
      ) : view === "workspaces" ? (
        <div className="archive-version-list archive-workspace-list">
          {allWorkspaces
            .filter(
              (workspace) =>
                !needle ||
                [workspace.slug, workspace.description].join(" ").toLowerCase().includes(needle),
            )
            .map((workspace) => (
              <article key={workspace.id}>
                <div className="archive-version-summary">
                  <Link to={"/workspaces/" + workspace.id}>
                    <span className="archive-label">已归档</span>
                    <h2>{workspace.slug}</h2>
                    <p className={workspace.description ? undefined : "is-empty"}>
                      {workspace.description || "未添加说明"}
                    </p>
                    <div>
                      <span>
                        {workspace.kind === "virtual" ? "虚拟 Workspace" : "本地 Workspace"}
                      </span>
                      <span>未关联需求</span>
                    </div>
                    <small>归档于 {formatTime(workspace.archivedAt)}</small>
                  </Link>
                  <ArchiveWorkspaceDialog workspace={workspace} />
                </div>
              </article>
            ))}
          {!allWorkspaces.length && (
            <Empty
              title="暂无单独归档的 Workspace"
              detail="未关联需求的虚拟或本地 Workspace 可以单独归档，并在这里恢复。"
            />
          )}
        </div>
      ) : view === "versions" ? (
        <div className="archive-version-list">
          {versions.map((v) => {
            const linked = allRequirements.filter((item) =>
              item.versions.some((version) => version.id === v.id),
            );
            return (
              <article key={v.id}>
                <div className="archive-version-summary">
                  <Link to={"/versions/" + v.id}>
                    <span className="archive-label">已归档</span>
                    <h2>{v.name}</h2>
                    <p className={v.notesMd ? undefined : "is-empty"}>
                      {v.notesMd || "未添加版本说明"}
                    </p>
                    <div>
                      <span>发布 {v.releaseDate || "待定"}</span>
                      <span>
                        {linked.length} 个需求 · {v.workspaceCount} 个 Workspace
                      </span>
                    </div>
                    <small>归档于 {formatTime(v.archivedAt!)}</small>
                  </Link>
                  <ArchiveVersionDialog version={v} />
                </div>
                <div className="archive-version-requirements">
                  {linked.length ? (
                    linked.map((item) => (
                      <Link
                        className="archive-version-requirement"
                        key={item.id}
                        to={"/requirements/" + item.id}
                      >
                        <b>{item.key}</b>
                        <strong>{item.title}</strong>
                      </Link>
                    ))
                  ) : (
                    <p className="is-empty">没有关联需求</p>
                  )}
                </div>
              </article>
            );
          })}
          {!versions.length && (
            <Empty
              title={allVersions.length ? "没有匹配的版本" : "暂无归档版本"}
              detail="归档版本后，会在这里保留完整关联和恢复入口。"
            />
          )}
        </div>
      ) : (
        <>
          <p className="archive-group-hint">
            共 {requirements.length} 个需求，每个需求只属于一个版本，按所属版本的发布日期分组。
          </p>
          {groups.map((date) => (
            <section className="archive-date-group" key={date || "undated"}>
              <header>
                <h2>{date || "发布日期待定"}</h2>
                <small>
                  {requirements.filter((r) => (r.releaseDate || "") === date).length} 个需求
                </small>
              </header>
              <div>
                {requirements
                  .filter((r) => (r.releaseDate || "") === date)
                  .map((r) => (
                    <article key={r.id}>
                      <Link className="archive-requirement-title" to={"/requirements/" + r.id}>
                        <b>{r.key}</b>
                        <strong>{r.title}</strong>
                        {r.cancelledAt && <span className="archive-label">需求取消</span>}
                        <Icon name="arrow" />
                      </Link>
                      <div className="archive-requirement-meta">
                        {r.versions.map((v) => (
                          <Link key={v.id} to={"/versions/" + v.id}>
                            {v.name}
                            <span>{v.releaseDate || "发布日期待定"}</span>
                          </Link>
                        ))}
                        {(r.workspaces?.length
                          ? r.workspaces
                          : r.workspaceId
                            ? [{ id: r.workspaceId, slug: r.workspaceSlug || "" }]
                            : []
                        ).map((workspace) => (
                          <Link
                            className="archive-workspace-link"
                            key={workspace.id}
                            to={"/workspaces/" + workspace.id}
                          >
                            Workspace · {workspace.slug}
                          </Link>
                        ))}
                      </div>
                      <RestoreRequirementButton requirement={r} />
                    </article>
                  ))}
              </div>
            </section>
          ))}
          {!requirements.length && (
            <Empty
              title="没有匹配的归档需求"
              detail="调整筛选条件，或归档需求所关联的全部版本后再查看。"
            />
          )}
        </>
      )}
    </section>
  );
}
