import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { api } from "../../shared/api/client";
import { type Repository, type RepositoryAiSummary as Summary } from "../../shared/types.ts";
import { notify } from "../../shared/ui/notifications.tsx";
import { localApi } from "../assistant/controller.ts";

type SummaryJob = {
  state: string;
  error?: string;
  result?: {
    skipped?: boolean;
    headSha?: string;
    status?: string;
    error?: string;
    summary?: Summary;
  };
};

const ROLES = ["domain-service", "bff-api", "frontend", "infra", "unknown"] as const;
const ENTITY_PREVIEW = 20;

function enabled(repository: Repository) {
  return repository.aiSummaryEnabled !== 0 && repository.aiSummaryEnabled !== false;
}

function reviewEnabled(repository: Repository) {
  return repository.reviewEnabled !== 0 && repository.reviewEnabled !== false;
}

function priorFromSummary(summary: Summary | null | undefined) {
  if (!summary) return undefined;
  return {
    domain: summary.domain || "",
    role: summary.role || "",
    summary: summary.summary || "",
    matchTerms: summary.matchTerms || [],
    matchHints: {
      strong: summary.matchHints?.strong || [],
      weak: summary.matchHints?.weak || [],
    },
  };
}

function formatDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    " " +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes()) +
    ":" +
    pad(date.getSeconds())
  );
}

type EditDraft = {
  domain: string;
  role: string;
  summary: string;
  strong: string[];
  matchTerms: string[];
  tech: string[];
};

function draftFromSummary(summary: Summary | null | undefined): EditDraft {
  return {
    domain: summary?.domain || "",
    role: summary?.role || "unknown",
    summary: summary?.summary || "",
    strong: [...(summary?.matchHints?.strong || [])],
    matchTerms: [...(summary?.matchTerms || [])],
    tech: [...(summary?.techStack?.items || [])],
  };
}

function TagInput({
  values,
  onChange,
  placeholder = "输入后回车添加",
}: {
  values: string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
}) {
  const [text, setText] = useState("");
  const valuesRef = useRef(values);
  valuesRef.current = values;
  function commit(raw: string) {
    const next = raw.trim().slice(0, 40);
    const current = valuesRef.current;
    setText("");
    // 未完成输入点到外部时只清空草稿，绝不回写空列表，避免把已有标签盖掉。
    if (!next || current.includes(next) || current.length >= 40) return;
    onChange([...current, next]);
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      commit(text);
      return;
    }
    if (event.key === "Backspace" && !text && valuesRef.current.length)
      onChange(valuesRef.current.slice(0, -1));
  }
  return (
    <div className="repository-tag-input">
      {values.map((item) => (
        <span key={item} className="repository-tag">
          {item}
          <button
            type="button"
            aria-label={"移除 " + item}
            // 避免先 blur 再点 × 时丢失点击。
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChange(valuesRef.current.filter((value) => value !== item))}
          >
            ×
          </button>
        </span>
      ))}
      <input
        value={text}
        placeholder={values.length ? "" : placeholder}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (text.trim()) commit(text);
          else setText("");
        }}
      />
    </div>
  );
}

export function RepositoryAiSummaryPanel({ repository }: { repository: Repository }) {
  const client = useQueryClient();
  const starting = useRef(false);
  const [jobId, setJobId] = useState("");
  const [posted, setPosted] = useState("");
  const [error, setError] = useState("");
  const [forceToken, setForceToken] = useState(0);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [entityHintOpen, setEntityHintOpen] = useState(false);
  const [entitiesOpen, setEntitiesOpen] = useState(false);
  const [fullSummaryOpen, setFullSummaryOpen] = useState(false);
  const [draft, setDraft] = useState<EditDraft>(() => draftFromSummary(repository.aiSummary));
  const settings = useQuery({
    queryKey: ["ai-settings", "repo-summary", repository.id],
    queryFn: () => localApi<{ configured: boolean }>("/ai/settings"),
    enabled: enabled(repository),
  });
  const job = useQuery({
    queryKey: ["ai-repo-summary", jobId],
    enabled: Boolean(jobId),
    queryFn: () => localApi<SummaryJob>("/jobs/" + jobId.replace("local:", "")),
    refetchInterval: (query) =>
      ["queued", "pending", "running"].includes(query.state.data?.state || "") ? 1500 : false,
  });
  const running = ["queued", "pending", "running"].includes(job.data?.state || "");
  const configured = Boolean(settings.data?.configured);
  const on = enabled(repository);

  useEffect(() => {
    starting.current = false;
    setJobId("");
    setPosted("");
    setError("");
    setEntityHintOpen(false);
  }, [repository.id, forceToken]);

  useEffect(() => {
    if (editing) return;
    setDraft(draftFromSummary(repository.aiSummary));
  }, [repository.aiSummary, editing]);

  useEffect(() => {
    // 编辑中不自动开跑，避免覆盖未保存草稿。
    if (!on || !configured || jobId || starting.current || editing) return;
    starting.current = true;
    void localApi<{ jobId: string }>("/ai/repo-summary", {
      method: "POST",
      body: JSON.stringify({
        repositoryId: repository.id,
        alias: repository.alias,
        remoteUrl: repository.remoteUrl || "",
        subpath: repository.subpath || "",
        force: forceToken > 0,
        knownHead: forceToken > 0 ? "" : repository.aiSummaryHead || "",
        // 无论自动刷新还是手动重跑，已有画像（含手工修订）都作为底稿，避免被整页覆盖。
        prior: priorFromSummary(repository.aiSummary),
      }),
    })
      .then((queued) => setJobId(queued.jobId))
      .catch((failure: Error) => {
        starting.current = false;
        setError(failure.message);
      });
  }, [
    on,
    configured,
    jobId,
    editing,
    repository.id,
    repository.alias,
    repository.remoteUrl,
    repository.subpath,
    repository.aiSummary,
    repository.aiSummaryHead,
    forceToken,
  ]);

  useEffect(() => {
    const result = job.data?.state === "succeeded" ? job.data.result : undefined;
    if (!result || posted === jobId) return;
    if (result.skipped) {
      setPosted(jobId);
      return;
    }
    setPosted(jobId);
    const previous = repository.aiSummary;
    const next = result.summary
      ? {
          ...result.summary,
          // 重新生成已参考过手工修订时，保留标记，避免界面看起来像被 AI 整页覆盖。
          ...(previous?.userRevised
            ? {
                userRevised: true,
                userRevisedAt: previous.userRevisedAt || new Date().toISOString(),
              }
            : {}),
        }
      : null;
    void api("/repositories/" + repository.id + "/ai-summary", {
      method: "POST",
      body: JSON.stringify({
        status: result.status || "failed",
        headSha: result.headSha || result.summary?.source?.headSha || "",
        summary: next,
        error: result.error || result.summary?.error || "",
      }),
    })
      .then(() => {
        void client.invalidateQueries({ queryKey: ["repository", repository.id] });
        void client.invalidateQueries({ queryKey: ["repositories"] });
      })
      .catch((failure: Error) => setError(failure.message));
  }, [client, job.data, jobId, posted, repository.aiSummary, repository.id]);

  async function saveEdits() {
    const current = repository.aiSummary || {};
    const summary: Summary = {
      ...current,
      domain: draft.domain.trim().slice(0, 40),
      role: ROLES.includes(draft.role as (typeof ROLES)[number]) ? draft.role : "unknown",
      summary: draft.summary.trim().slice(0, 800),
      matchTerms: draft.matchTerms.slice(0, 40),
      matchHints: {
        strong: draft.strong.slice(0, 40),
        weak: current.matchHints?.weak || [],
      },
      techStack: {
        items: draft.tech.slice(0, 40),
        evidence: current.techStack?.evidence || [],
      },
      structured: true,
      status: "complete",
      userRevised: true,
      userRevisedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
    setSaving(true);
    setError("");
    try {
      await api("/repositories/" + repository.id + "/ai-summary", {
        method: "POST",
        body: JSON.stringify({
          status: "complete",
          headSha: repository.aiSummaryHead || summary.source?.headSha || "",
          summary,
        }),
      });
      setEditing(false);
      notify("仓库画像已保存，下次重新生成会参考此修订");
      void client.invalidateQueries({ queryKey: ["repository", repository.id] });
      void client.invalidateQueries({ queryKey: ["repositories"] });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  const summary = repository.aiSummary;
  const entities = summary?.entities;
  const entityItems = entities?.items || [];
  const tech = summary?.techStack?.items || [];
  const strong = summary?.matchHints?.strong || [];
  const alert = error || job.data?.error || repository.aiSummaryError || "";

  return (
    <article className="panel repository-profile-panel">
      <div className="panel-heading repository-profile-heading">
        <h3>仓库画像</h3>
        <div className="repository-profile-actions">
          {on && !editing && (
            <button
              type="button"
              disabled={running}
              onClick={() => {
                setDraft(draftFromSummary(summary));
                setEditing(true);
              }}
            >
              编辑
            </button>
          )}
          {on && editing && (
            <>
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setDraft(draftFromSummary(summary));
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={saving}
                onClick={() => void saveEdits()}
              >
                {saving ? "保存中…" : "保存"}
              </button>
            </>
          )}
          {on && !editing && (
            <button
              type="button"
              disabled={running || !configured}
              onClick={() => setForceToken((value) => value + 1)}
            >
              {running ? "生成中…" : "重新生成"}
            </button>
          )}
        </div>
      </div>

      <div className="repository-profile-meta">
        <span className="repository-entity-label" title="Commit 对比分支">
          对比 <code>{repository.commitCompareBranch || "production"}</code>
        </span>
        <span
          className={
            "repository-review-label " + (reviewEnabled(repository) ? "enabled" : "disabled")
          }
        >
          {reviewEnabled(repository) ? "参与审查" : "不参与审查"}
        </span>
        <span className={"repository-review-label " + (on ? "enabled" : "disabled")}>
          {on ? "自动摘要" : "关闭摘要"}
        </span>
        {!editing && summary?.domain && (
          <span className="repository-review-label enabled">{summary.domain}</span>
        )}
        {!editing && summary?.role && summary.role !== "unknown" && (
          <span className="repository-entity-label">{summary.role}</span>
        )}
        {!editing && summary?.userRevised && (
          <span className="repository-review-label enabled" title={summary.userRevisedAt || ""}>
            含手工修订
          </span>
        )}
      </div>

      {!on && (
        <p className="muted repository-profile-empty">
          已关闭自动 AI 仓库摘要。可在「编辑仓库」中开启，用于后续需求创建 Workspace 时预关联仓库。
        </p>
      )}

      {on && !configured && settings.isSuccess && (
        <p className="muted">请先在顶部「Workspace 助手」中配置本机 AI 模型。</p>
      )}
      {on && running && <p className="muted">正在扫描源码并生成摘要…</p>}
      {alert && <p role="alert">{alert}</p>}

      {on && editing && (
        <div className="repository-profile-edit">
          <label>
            业务域
            <input
              value={draft.domain}
              maxLength={40}
              onChange={(event) => setDraft({ ...draft, domain: event.target.value })}
            />
          </label>
          <label>
            角色
            <select
              value={draft.role}
              onChange={(event) => setDraft({ ...draft, role: event.target.value })}
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
          </label>
          <label>
            摘要说明
            <textarea
              rows={5}
              value={draft.summary}
              maxLength={800}
              onChange={(event) => setDraft({ ...draft, summary: event.target.value })}
            />
          </label>
          <label>
            匹配词
            <TagInput
              values={draft.strong}
              onChange={(strong) => setDraft((prev) => ({ ...prev, strong }))}
            />
          </label>
          <label>
            检索词 matchTerms
            <TagInput
              values={draft.matchTerms}
              onChange={(matchTerms) => setDraft((prev) => ({ ...prev, matchTerms }))}
            />
          </label>
          <label>
            技术栈
            <TagInput
              values={draft.tech}
              onChange={(tech) => setDraft((prev) => ({ ...prev, tech }))}
            />
          </label>
          <p className="muted">
            保存后，点「重新生成」会把上述内容作为参考底稿；匹配词会与模型结果合并，不会直接丢掉你加的词。
          </p>
        </div>
      )}

      {on && !editing && summary?.summary && (
        <p className="repository-profile-summary">{summary.summary}</p>
      )}

      {on && !editing && entities?.scanned && entityItems.length > 0 && (
        <div className="repository-profile-band">
          <div className="repository-profile-band-title">
            <h4>实体边界</h4>
            <button
              type="button"
              className="repository-hint-button"
              aria-label="实体边界说明"
              aria-expanded={entityHintOpen}
              onClick={() => setEntityHintOpen((value) => !value)}
            >
              !
            </button>
            {entityHintOpen && (
              <div className="repository-hint-popover" role="note">
                <p>页面仅展示核心实体（最多 {ENTITY_PREVIEW} 个），完整列表已写入摘要结果。</p>
                <button
                  type="button"
                  className="repository-text-link"
                  onClick={() => {
                    setEntityHintOpen(false);
                    setEntitiesOpen(true);
                  }}
                >
                  完整实体
                </button>
              </div>
            )}
          </div>
          {entities.note && <p className="muted">{entities.note}</p>}
          <div className="repository-labels repository-summary-labels">
            {entityItems.slice(0, ENTITY_PREVIEW).map((item) => (
              <span key={item.path} className="repository-entity-label" title={item.path}>
                {item.name}
              </span>
            ))}
          </div>
        </div>
      )}

      {on && !editing && entities && !entities.scanned && (
        <div className="repository-profile-band">
          <h4>实体边界</h4>
          <p className="muted">{entities.note || "未扫描实体边界"}</p>
        </div>
      )}

      {on && !editing && strong.length > 0 && (
        <div className="repository-profile-band">
          <h4>匹配词</h4>
          <div className="repository-labels repository-summary-labels">
            {strong.slice(0, 20).map((term) => (
              <span key={term} className="repository-compare-label">
                {term}
              </span>
            ))}
          </div>
        </div>
      )}

      {on && !editing && tech.length > 0 && (
        <div className="repository-profile-band">
          <h4>技术栈</h4>
          <div className="repository-labels repository-summary-labels">
            {tech.map((item) => (
              <span key={item} className="repository-entity-label">
                {item}
              </span>
            ))}
          </div>
        </div>
      )}

      {on && !editing && summary && repository.aiSummaryUpdatedAt && (
        <p className="muted repository-profile-updated">
          更新于 {formatDateTime(repository.aiSummaryUpdatedAt)}
          {summary.model ? " - " + summary.model : ""}
          {summary.model || summary.summary ? (
            <>
              {" "}
              <button
                type="button"
                className="repository-text-link"
                onClick={() => setFullSummaryOpen(true)}
              >
                完整摘要
              </button>
            </>
          ) : null}
          {summary.userRevisedAt ? " · 手工修订 " + formatDateTime(summary.userRevisedAt) : ""}
        </p>
      )}

      {on && !summary && !running && !alert && configured && !editing && (
        <p className="muted repository-profile-empty">尚无摘要，正在等待本机生成。</p>
      )}

      <Dialog.Root open={entitiesOpen} onOpenChange={setEntitiesOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content repository-profile-dialog">
            <Dialog.Title>完整实体</Dialog.Title>
            <Dialog.Description>
              共 {entityItems.length} 个实体
              {entities?.truncated ? "（扫描结果已截断）" : ""}。
            </Dialog.Description>
            <div className="repository-labels repository-summary-labels repository-dialog-labels">
              {entityItems.map((item) => (
                <span key={item.path} className="repository-entity-label" title={item.path}>
                  {item.name}
                </span>
              ))}
            </div>
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button">关闭</button>
              </Dialog.Close>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={fullSummaryOpen} onOpenChange={setFullSummaryOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content repository-profile-dialog">
            <Dialog.Title>完整摘要</Dialog.Title>
            <Dialog.Description>
              {summary?.domain || repository.alias}
              {summary?.role && summary.role !== "unknown" ? " · " + summary.role : ""}
              {summary?.model ? " · " + summary.model : ""}
            </Dialog.Description>
            <div className="repository-full-summary">
              <p>{summary?.summary || "暂无摘要正文"}</p>
              {(summary?.matchHints?.strong || []).length > 0 && (
                <section>
                  <h4>匹配词</h4>
                  <div className="repository-labels repository-summary-labels">
                    {(summary?.matchHints?.strong || []).map((term) => (
                      <span key={term} className="repository-compare-label">
                        {term}
                      </span>
                    ))}
                  </div>
                </section>
              )}
              {(summary?.matchTerms || []).length > 0 && (
                <section>
                  <h4>检索词</h4>
                  <div className="repository-labels repository-summary-labels">
                    {(summary?.matchTerms || []).map((term) => (
                      <span key={term} className="repository-entity-label">
                        {term}
                      </span>
                    ))}
                  </div>
                </section>
              )}
              {(summary?.techStack?.items || []).length > 0 && (
                <section>
                  <h4>技术栈</h4>
                  <div className="repository-labels repository-summary-labels">
                    {(summary?.techStack?.items || []).map((item) => (
                      <span key={item} className="repository-entity-label">
                        {item}
                      </span>
                    ))}
                  </div>
                </section>
              )}
              {entityItems.length > 0 && (
                <section>
                  <h4>实体边界（{entityItems.length}）</h4>
                  <div className="repository-labels repository-summary-labels">
                    {entityItems.map((item) => (
                      <span key={item.path} className="repository-entity-label" title={item.path}>
                        {item.name}
                      </span>
                    ))}
                  </div>
                </section>
              )}
            </div>
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button">关闭</button>
              </Dialog.Close>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </article>
  );
}
