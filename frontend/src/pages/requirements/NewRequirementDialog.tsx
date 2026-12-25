import { AlertTriangle, FolderGit2, FolderKanban, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useAgentSkills } from "../../api/chat.ts";
import { useMembers, useRepositoryGroups, useRequirementCollisions } from "../../api/hooks.ts";
import { useTeamMode } from "../../api/local.ts";
import type { Repository, RepositoryGroup } from "../../api/types.ts";
import { ModalPortal } from "../../components/Ui.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { stageIntoQuickDock } from "../../lib/chat-draft-store.ts";
import { isTemporaryRequirementKey } from "../../lib/requirement-key.ts";

export type NewRequirementSubmission = {
  key: string;
  title: string;
  owner?: string;
  content: string;
  acceptance: string[];
  repositoryIds: string[];
  workspaceKind: "virtual" | "local";
  branchName: string;
  autoPredevAnalysis: boolean;
};

export function NewRequirementDialog({
  pending,
  error,
  repositories,
  onClose,
  onCreate,
}: {
  pending: boolean;
  error?: string;
  repositories: Repository[];
  onClose: () => void;
  onCreate: (body: NewRequirementSubmission) => void;
}) {
  const skillsQuery = useAgentSkills();
  const activeSkillIds = useMemo(
    () => new Set((skillsQuery.data?.items ?? []).map((item) => item.id)),
    [skillsQuery.data],
  );
  const canRunImpactAnalysis = activeSkillIds.has("impact-analysis");
  const canDraftRequirement = activeSkillIds.has("requirement-draft");
  const groupsQuery = useRepositoryGroups();
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const membersQuery = useMembers(teamEnabled);
  const members = teamEnabled ? (membersQuery.data?.items ?? []) : [];
  const currentMember = teamMode.currentMember;
  const groups: RepositoryGroup[] = groupsQuery.data?.items ?? [];
  const [key, setKey] = useState("");
  const [title, setTitle] = useState("");
  const [ownerOverride, setOwnerOverride] = useState<string | null>(null);
  const owner = ownerOverride ?? currentMember;
  const [content, setContent] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [repoSearch, setRepoSearch] = useState("");
  const [selectedRepoIds, setSelectedRepoIds] = useState<string[]>([]);
  const [workspaceKind, setWorkspaceKind] = useState<"virtual" | "local">("virtual");
  const [branchName, setBranchName] = useState("");
  const [autoPredevAnalysis, setAutoPredevAnalysis] = useState(true);

  const selectedSet = useMemo(() => new Set(selectedRepoIds), [selectedRepoIds]);
  const filteredRepos = useMemo(() => {
    const kw = repoSearch.trim().toLowerCase();
    if (!kw) return repositories;
    return repositories.filter(
      (repo) =>
        repo.alias.toLowerCase().includes(kw) ||
        (repo.groups ?? []).some((g) => g.name.toLowerCase().includes(kw)),
    );
  }, [repositories, repoSearch]);

  const collisions = useRequirementCollisions({
    repositoryIds: selectedRepoIds,
    enabled: selectedRepoIds.length > 0,
  });
  const collisionItems = collisions.data?.items ?? [];

  const trimmedKey = key.trim();
  const willUseDraftKey = !trimmedKey || isTemporaryRequirementKey(trimmedKey);
  const derivedBranchPlaceholder = trimmedKey
    ? `feat/${trimmedKey.replace(/^#/, "").toLowerCase()}`
    : "留空自动按需求编号派生（如 feat/d-001）";

  function toggleRepo(repoId: string) {
    setSelectedRepoIds((prev) =>
      prev.includes(repoId) ? prev.filter((id) => id !== repoId) : [...prev, repoId],
    );
  }

  function applyGroup(group: RepositoryGroup) {
    const primaryIds = group.members.filter((m) => m.is_primary).map((m) => m.repository_id);
    const targetIds = primaryIds.length ? primaryIds : group.members.map((m) => m.repository_id);
    setSelectedRepoIds((prev) => [...new Set([...prev, ...targetIds])]);
  }

  function handoffToCodeDraft() {
    const selectedRepos = repositories.filter((repo) => selectedSet.has(repo.id));
    const lines: string[] = [];
    const header = [trimmedKey, title.trim()].filter(Boolean).join(" ");
    lines.push(header ? `录入需求：${header}` : "录入需求：");
    if (content.trim()) {
      lines.push("", "需求内容：", content.trim());
    }
    if (acceptance.trim()) {
      lines.push("", "初步验收想法：", acceptance.trim());
    }
    onClose();
    stageIntoQuickDock(
      buildChatHandoffState({
        prefillSkillId: "requirement-draft",
        prefillMentions: selectedRepos.map((repo) => ({
          type: "repository" as const,
          id: repo.id,
          label: repo.alias,
        })),
        prefillInput: lines.join("\n"),
      }),
    );
  }

  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={() => !pending && onClose()} />
      <div
        className="dialog-content req-form-dialog req-create-dialog"
        role="dialog"
        aria-label="创建需求"
      >
        <header className="req-form-head">
          <h2>创建需求</h2>
        </header>
        <form
          className="req-form"
          onSubmit={(event) => {
            event.preventDefault();
            onCreate({
              key: trimmedKey,
              title: title.trim(),
              ...(teamEnabled && owner.trim() ? { owner: owner.trim() } : {}),
              content,
              acceptance: acceptance
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
              repositoryIds: selectedRepoIds,
              workspaceKind,
              branchName: branchName.trim(),
              autoPredevAnalysis:
                canRunImpactAnalysis && selectedRepoIds.length > 0 && autoPredevAnalysis,
            });
          }}
        >
          <div className="req-form-body">
            <div className="req-form-row">
              <label>
                需求编号
                <input
                  aria-label="需求编号"
                  value={key}
                  placeholder="#31584（留空自动生成）"
                  disabled={pending}
                  onChange={(event) => setKey(event.target.value)}
                />
              </label>
              <label>
                标题
                <input
                  aria-label="标题"
                  value={title}
                  required
                  placeholder="例如：工作台启动桥接"
                  disabled={pending}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </label>
            </div>
            {teamEnabled && (currentMember || members.length > 0) ? (
              <label>
                负责人（可选）
                <input
                  aria-label="负责人"
                  list="cwm-new-req-members"
                  value={owner}
                  placeholder={currentMember ? `默认 ${currentMember}` : "例如 jason"}
                  disabled={pending}
                  onChange={(event) => setOwnerOverride(event.target.value)}
                />
                <datalist id="cwm-new-req-members">
                  {members.map((m) => (
                    <option key={m.slug} value={m.slug}>
                      {m.display_name || m.slug}
                    </option>
                  ))}
                </datalist>
              </label>
            ) : null}

            <label>
              需求内容
              <textarea
                aria-label="需求内容"
                rows={4}
                value={content}
                placeholder="支持 Markdown（建议写清背景、改动范围与约束，便于前置分析精准定位代码）"
                disabled={pending}
                onChange={(event) => setContent(event.target.value)}
              />
            </label>

            <label>
              验收项
              <textarea
                aria-label="验收项"
                rows={3}
                value={acceptance}
                placeholder="每行一项（留空也可在创建后由前置分析自动起草）"
                disabled={pending}
                onChange={(event) => setAcceptance(event.target.value)}
              />
            </label>

            {repositories.length > 0 ? (
              <section className="req-predev-section" aria-label="关联仓库与研发前置">
                <div className="req-predev-head">
                  <div className="req-predev-title">
                    <FolderGit2 size={14} />
                    <span>指定关联仓库（可选，将同步创建关联 Workspace）</span>
                  </div>
                  {selectedRepoIds.length > 0 ? (
                    <button
                      type="button"
                      className="req-predev-clear"
                      disabled={pending}
                      onClick={() => setSelectedRepoIds([])}
                    >
                      清空已选（{selectedRepoIds.length}）
                    </button>
                  ) : null}
                </div>

                {groups.length > 0 ? (
                  <div className="req-predev-groups">
                    <span className="req-predev-group-label">
                      <FolderKanban size={12} />
                      按业务分组快捷选入：
                    </span>
                    {groups.map((group) => (
                      <button
                        key={group.id}
                        type="button"
                        className="req-predev-group-btn"
                        disabled={pending}
                        title={
                          group.description ||
                          `一键选入「${group.name}」的 ${group.primary_count || group.total_count} 个主要仓库`
                        }
                        onClick={() => applyGroup(group)}
                      >
                        + {group.name}
                      </button>
                    ))}
                  </div>
                ) : null}

                {repositories.length > 6 ? (
                  <input
                    type="search"
                    className="req-predev-search"
                    aria-label="筛选关联仓库"
                    placeholder="按仓库别名或分组搜索…"
                    value={repoSearch}
                    disabled={pending}
                    onChange={(event) => setRepoSearch(event.target.value)}
                  />
                ) : null}

                <div className="req-predev-repo-list" role="group" aria-label="选择仓库">
                  {filteredRepos.map((repo) => {
                    const active = selectedSet.has(repo.id);
                    return (
                      <button
                        key={repo.id}
                        type="button"
                        aria-pressed={active}
                        className={"req-predev-repo-chip" + (active ? " is-selected" : "")}
                        disabled={pending}
                        onClick={() => toggleRepo(repo.id)}
                      >
                        <span>{repo.alias}</span>
                      </button>
                    );
                  })}
                  {filteredRepos.length === 0 ? (
                    <span className="req-predev-empty">没有匹配的已登记仓库</span>
                  ) : null}
                </div>

                {selectedRepoIds.length > 0 ? (
                  <div className="req-predev-options">
                    {collisionItems.length > 0 ? (
                      <div className="req-collision-banner" role="status">
                        <div className="req-collision-banner-head">
                          <AlertTriangle size={14} />
                          <strong>
                            同仓活跃需求碰撞预检：发现 {collisionItems.length} 条并行需求共用仓库
                          </strong>
                        </div>
                        <ul className="req-collision-banner-list">
                          {collisionItems.slice(0, 4).map((hit) => (
                            <li key={hit.requirement_id}>
                              <Link
                                to={"/requirements/" + hit.requirement_id}
                                target="_blank"
                                rel="noreferrer"
                              >
                                <code>{hit.requirement_key}</code> {hit.requirement_title}
                              </Link>
                              <span className="req-collision-meta">
                                共用 {hit.shared_repository_aliases.join("、")}
                                {hit.release_name ? ` · ${hit.release_name}` : " · 待排期"}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    <div className="req-predev-ws-row">
                      <div
                        className="req-predev-mode-group"
                        role="radiogroup"
                        aria-label="Workspace 模式"
                      >
                        <label className="req-predev-radio">
                          <input
                            type="radio"
                            name="req-ws-kind"
                            checked={workspaceKind === "virtual"}
                            disabled={pending}
                            onChange={() => setWorkspaceKind("virtual")}
                          />
                          <span>虚拟 Workspace（登记范围与分支）</span>
                        </label>
                        <label className="req-predev-radio">
                          <input
                            type="radio"
                            name="req-ws-kind"
                            checked={workspaceKind === "local"}
                            disabled={pending}
                            onChange={() => setWorkspaceKind("local")}
                          />
                          <span>本地 Workspace（本机立即建目录与 worktree）</span>
                        </label>
                      </div>
                      <label className="req-predev-branch-field">
                        默认开发分支（应用至所选仓库）
                        <input
                          aria-label="默认开发分支"
                          value={branchName}
                          placeholder={derivedBranchPlaceholder}
                          disabled={pending}
                          onChange={(event) => setBranchName(event.target.value)}
                        />
                      </label>
                    </div>

                    {workspaceKind === "local" && willUseDraftKey ? (
                      <p className="req-predev-hint">
                        当前为临时编号，本地分支将按临时号派生；如尚未拿到正式需求号，推荐先建虚拟
                        Workspace，补录正式编号后再挂载本机目录。
                      </p>
                    ) : null}

                    {canRunImpactAnalysis ? (
                      <label className="req-predev-auto-check">
                        <input
                          type="checkbox"
                          checked={autoPredevAnalysis}
                          disabled={pending}
                          onChange={(event) => setAutoPredevAnalysis(event.target.checked)}
                        />
                        <Sparkles size={13} />
                        <span>
                          创建后自动后台运行前置研发分析（锚定多仓代码定位、漏仓检漏、歧义清单与验收草案）
                        </span>
                      </label>
                    ) : null}
                  </div>
                ) : null}
              </section>
            ) : null}

            {error ? (
              <div className="error-box" role="alert">
                {error}
              </div>
            ) : null}
          </div>
          <div className="dialog-actions req-form-footer req-form-footer-split">
            {canDraftRequirement ? (
              <button
                type="button"
                className="req-draft-ai-btn"
                disabled={pending || (!title.trim() && selectedRepoIds.length === 0)}
                title="带着当前输入的标题、内容与已选仓库进入对话，让 AI 先查真实源码生成背景、目标、现状/预计方案、改动文件与验收标准"
                onClick={handoffToCodeDraft}
              >
                <Sparkles size={13} />
                <span>AI 查代码起草完整需求</span>
              </button>
            ) : (
              <span aria-hidden="true" />
            )}
            <div className="req-form-footer-right">
              <button type="button" disabled={pending} onClick={onClose}>
                取消
              </button>
              <button className="primary" disabled={pending}>
                {pending ? "提交中" : "创建"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </ModalPortal>
  );
}
