import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  FileSearch,
  GitCompareArrows,
  HelpCircle,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Link } from "react-router-dom";
import remarkGfm from "remark-gfm";
import { useAgentSkills } from "../../api/chat.ts";
import { ApiClientError } from "../../api/client.ts";
import { buildMemberDisplayMap, OwnerBadge } from "../../components/OwnerFilter.tsx";
import {
  useClearRequirementPredevAnalysis,
  useMembers,
  useRequirementCollisions,
  useUpdateRequirement,
} from "../../api/hooks.ts";
import {
  useRequirementPredevJob,
  useTeamMode,
  useTriggerRequirementPredevAnalysis,
} from "../../api/local.ts";
import type { PredevAnalysisStructured, Requirement } from "../../api/types.ts";
import { formatShortStamp, notify } from "../../components/Ui.tsx";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";

function parseStructured(raw?: string): PredevAnalysisStructured | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Partial<PredevAnalysisStructured>;
    return {
      version: 1,
      mode: rec.mode === "anchored" ? "anchored" : "discovery",
      specified_repos: Array.isArray(rec.specified_repos) ? rec.specified_repos : [],
      impacted_repos: Array.isArray(rec.impacted_repos) ? rec.impacted_repos : [],
      suggested_extra_repos: Array.isArray(rec.suggested_extra_repos)
        ? rec.suggested_extra_repos
        : [],
      unneeded_repos: Array.isArray(rec.unneeded_repos) ? rec.unneeded_repos : [],
      clarification_questions: Array.isArray(rec.clarification_questions)
        ? rec.clarification_questions
        : [],
      acceptance_drafts: Array.isArray(rec.acceptance_drafts) ? rec.acceptance_drafts : [],
      code_anchors: Array.isArray(rec.code_anchors) ? rec.code_anchors : [],
      contracts_and_order: Array.isArray(rec.contracts_and_order) ? rec.contracts_and_order : [],
      risk_alerts: Array.isArray(rec.risk_alerts) ? rec.risk_alerts : [],
      collision_warnings: Array.isArray(rec.collision_warnings) ? rec.collision_warnings : [],
      ...(rec.verification ? { verification: rec.verification } : {}),
    };
  } catch {
    return null;
  }
}

export function RequirementPredevPanel({
  requirement,
  mountedRepoAliases,
  readOnly,
}: {
  requirement: Requirement;
  mountedRepoAliases: string[];
  readOnly: boolean;
}) {
  const queryClient = useQueryClient();
  const skillsQuery = useAgentSkills();
  const canRunImpactAnalysis = useMemo(
    () => (skillsQuery.data?.items ?? []).some((item) => item.id === "impact-analysis"),
    [skillsQuery.data],
  );
  const trigger = useTriggerRequirementPredevAnalysis();
  const clear = useClearRequirementPredevAnalysis();
  const updateReq = useUpdateRequirement();
  const teamMode = useTeamMode();
  const membersQuery = useMembers(teamMode.enabled);
  const currentMember = teamMode.currentMember;
  const memberMap = useMemo(
    () => buildMemberDisplayMap(membersQuery.data?.items),
    [membersQuery.data?.items],
  );
  const jobQuery = useRequirementPredevJob(
    requirement.id,
    !readOnly && !requirement.cancelled_at && canRunImpactAnalysis,
  );
  const collisionsQuery = useRequirementCollisions({
    requirementId: requirement.id,
    enabled: !requirement.cancelled_at && mountedRepoAliases.length > 0,
  });

  const [reportExpanded, setReportExpanded] = useState(false);
  const [copiedQuestions, setCopiedQuestions] = useState(false);

  const job = jobQuery.data?.job ?? null;
  const isJobRunning = job?.state === "queued" || job?.state === "running";
  const prevJobStateRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const prev = prevJobStateRef.current;
    const curr = job?.state;
    prevJobStateRef.current = curr;
    if ((prev === "queued" || prev === "running") && curr === "succeeded") {
      void queryClient.invalidateQueries({ queryKey: ["requirements"] });
      void queryClient.invalidateQueries({ queryKey: ["requirement-collisions"] });
      notify("前置研发分析已完成，结论已沉淀并同步至交接简报数据源", "success");
    }
  }, [job?.state, queryClient]);

  const structured = useMemo(
    () => parseStructured(requirement.predev_analysis_json),
    [requirement.predev_analysis_json],
  );
  const reportMd = (requirement.predev_analysis_md || "").trim();
  const hasSavedAnalysis = Boolean(reportMd || structured);
  const collisionItems = collisionsQuery.data?.items ?? [];

  const existingAcceptanceSet = useMemo(
    () =>
      new Set(
        (requirement.acceptance_items ?? []).map((item) =>
          item.content.replace(/\s+/g, " ").trim().toLowerCase(),
        ),
      ),
    [requirement.acceptance_items],
  );

  const unadoptedDrafts = useMemo(
    () =>
      (structured?.acceptance_drafts ?? []).filter(
        (draft) => !existingAcceptanceSet.has(draft.replace(/\s+/g, " ").trim().toLowerCase()),
      ),
    [structured?.acceptance_drafts, existingAcceptanceSet],
  );

  async function adoptAcceptanceDrafts(draftsToAdd: string[]) {
    if (!draftsToAdd.length || updateReq.isPending) return;
    const current = (requirement.acceptance_items ?? []).map((item) => item.content);
    const seen = new Set(current.map((line) => line.replace(/\s+/g, " ").trim().toLowerCase()));
    const merged = [...current];
    let added = 0;
    for (const draft of draftsToAdd) {
      const clean = draft.trim();
      const key = clean.replace(/\s+/g, " ").toLowerCase();
      if (!clean || seen.has(key)) continue;
      seen.add(key);
      merged.push(clean);
      added += 1;
    }
    if (!added) return;
    await updateReq.mutateAsync({
      id: requirement.id,
      acceptance_items: merged,
    });
    notify(`已采纳 ${added} 条验收项草案`, "success");
  }

  async function copyClarifications() {
    const questions = structured?.clarification_questions ?? [];
    if (!questions.length) return;
    const text = [
      `【${requirement.key} ${requirement.title}】开发前待澄清问题：`,
      ...questions.map((q, idx) => `${idx + 1}. ${q}`),
    ].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopiedQuestions(true);
      window.setTimeout(() => setCopiedQuestions(false), 1800);
      notify("已复制待澄清问题清单", "success");
    } catch {
      notify("浏览器未允许访问剪贴板", "warning");
    }
  }

  async function handleRunAnalysis() {
    try {
      await trigger.mutateAsync({
        requirementId: requirement.id,
        ...(mountedRepoAliases.length ? { repositories: mountedRepoAliases } : {}),
      });
      notify(
        mountedRepoAliases.length
          ? `已启动后台前置分析（锚定 ${mountedRepoAliases.length} 仓）`
          : "已启动后台前置分析",
        "success",
      );
    } catch (failure) {
      notify(failure instanceof ApiClientError ? failure.message : "启动前置研发分析失败", "error");
    }
  }

  const triggerError =
    trigger.error instanceof ApiClientError
      ? trigger.error.message
      : job?.state === "failed" && job.error
        ? job.error
        : "";

  if (!canRunImpactAnalysis && !hasSavedAnalysis && !isJobRunning && collisionItems.length === 0) {
    return null;
  }

  return (
    <section className="vd-panel rd-predev-panel" aria-label="研发前置分析与碰撞预警">
      <div className="vd-panel-head rd-predev-panel-head">
        <div className="vd-panel-title">
          <FileSearch size={15} />
          <h2>研发前置分析与碰撞预警</h2>
          {structured ? (
            <span className="rd-predev-mode-pill">
              {structured.mode === "anchored" ? "锚定多仓" : "全库发现"}
            </span>
          ) : null}
          {requirement.predev_analysis_updated_at ? (
            <small className="rd-predev-updated">
              沉淀于 {formatShortStamp(requirement.predev_analysis_updated_at)}
            </small>
          ) : null}
        </div>
        {!readOnly && !requirement.cancelled_at ? (
          <div className="rd-predev-actions">
            {canRunImpactAnalysis ? (
              <>
                <button
                  type="button"
                  className="primary rd-predev-run-btn"
                  disabled={trigger.isPending || isJobRunning}
                  onClick={() => void handleRunAnalysis()}
                >
                  {trigger.isPending || isJobRunning ? (
                    <Loader2 size={13} className="chat-step-spin" />
                  ) : hasSavedAnalysis ? (
                    <RefreshCw size={13} />
                  ) : (
                    <Sparkles size={13} />
                  )}
                  <span>
                    {trigger.isPending || isJobRunning
                      ? "后台分析中…"
                      : hasSavedAnalysis
                        ? "重新分析"
                        : mountedRepoAliases.length
                          ? `运行前置分析（锚定 ${mountedRepoAliases.length} 仓）`
                          : "运行前置分析"}
                  </span>
                </button>
                <BringToChatAction
                  className="rd-predev-chat-link"
                  handoff={buildChatHandoffState({
                    prefillSkillId: "impact-analysis",
                    prefillMentions: [
                      {
                        type: "requirement",
                        id: requirement.id,
                        label: `${requirement.key} ${requirement.title}`,
                      },
                    ],
                  })}
                >
                  <Sparkles size={12} />
                  <span>去对话深挖</span>
                </BringToChatAction>
              </>
            ) : null}
            {hasSavedAnalysis ? (
              <button
                type="button"
                className="rd-predev-clear-btn"
                disabled={clear.isPending || isJobRunning}
                title="清空已保存的前置分析"
                onClick={() =>
                  clear.mutate(requirement.id, {
                    onSuccess: () => notify("已清空前置分析结果", "success"),
                  })
                }
              >
                <Trash2 size={13} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 实时同仓活跃需求碰撞雷达 */}
      {mountedRepoAliases.length > 0 && !requirement.cancelled_at ? (
        <div
          className={
            "rd-collision-card" + (collisionItems.length > 0 ? " has-warning" : " is-clear")
          }
        >
          <div className="rd-collision-head">
            {collisionItems.length > 0 ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
            <strong>
              {collisionItems.length > 0
                ? `同仓活跃需求碰撞预警（${collisionItems.length} 条并行需求共用仓库）`
                : `同仓碰撞预检通过（${mountedRepoAliases.join("、")} 暂无其他活跃需求）`}
            </strong>
          </div>
          {collisionItems.length > 0 ? (
            <ul className="rd-collision-list">
              {collisionItems.map((hit) => (
                <li key={hit.requirement_id} className="rd-collision-item">
                  <div className="rd-collision-item-main">
                    <Link className="vd-req-key" to={"/requirements/" + hit.requirement_id}>
                      {hit.requirement_key}
                    </Link>
                    <Link className="rd-collision-title" to={"/requirements/" + hit.requirement_id}>
                      {hit.requirement_title}
                    </Link>
                    <OwnerBadge
                      owner={hit.owner}
                      memberMap={memberMap}
                      currentMember={currentMember}
                    />
                    <span className="rd-collision-release">
                      {hit.release_name ? `排期 ${hit.release_name}` : "待排期"}
                    </span>
                  </div>
                  <div className="rd-collision-item-tags">
                    {hit.shared_repository_aliases.map((alias) => (
                      <span key={alias} className="wb-repo-pill">
                        {alias}
                      </span>
                    ))}
                    {hit.overlapping_code_anchors?.length ? (
                      <span
                        className="rd-collision-overlap-pill"
                        title={hit.overlapping_code_anchors.join("\n")}
                      >
                        <GitCompareArrows size={11} />
                        预测重叠文件 {hit.overlapping_code_anchors.length} 处：
                        {hit.overlapping_code_anchors.slice(0, 2).join("、")}
                      </span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {/* 后台运行进度条 */}
      {isJobRunning && job ? (
        <div className="rd-predev-running" role="status">
          <div className="rd-predev-running-head">
            <Loader2 size={14} className="chat-step-spin" />
            <strong>正在本机客户端后台执行跨仓源码深挖与需求质检…</strong>
            <span>已完成 {job.steps.filter((s) => s.status === "completed").length} 步</span>
          </div>
          {job.steps.length > 0 ? (
            <p className="rd-predev-running-step">
              {job.steps[job.steps.length - 1]?.title}
              {job.steps[job.steps.length - 1]?.summary
                ? ` — ${job.steps[job.steps.length - 1]?.summary}`
                : ""}
            </p>
          ) : null}
        </div>
      ) : null}

      {triggerError ? (
        <div className="error-box" role="alert">
          {triggerError}
        </div>
      ) : null}

      {/* 已沉淀结构化产物 */}
      {hasSavedAnalysis ? (
        <div className="rd-predev-body">
          {structured ? (
            <>
              {/* 仓库范围核验 & 反向检漏 */}
              {structured.impacted_repos.length > 0 ||
              structured.suggested_extra_repos.length > 0 ||
              structured.unneeded_repos.length > 0 ? (
                <div className="rd-predev-block">
                  <div className="rd-predev-block-head">
                    <h3>仓库范围核验</h3>
                    {structured.verification ? (
                      <small>
                        实读 {structured.verification.touched_repos} 仓 /{" "}
                        {structured.verification.touched_files} 文件 · 坐标核验{" "}
                        {structured.verification.verified_refs}/{structured.verification.total_refs}
                      </small>
                    ) : null}
                  </div>
                  <div className="rd-predev-repo-tags">
                    {structured.impacted_repos.map((alias) => (
                      <span key={`imp-${alias}`} className="wb-repo-pill">
                        {alias}
                      </span>
                    ))}
                    {structured.suggested_extra_repos.map((hint) => (
                      <span
                        key={`extra-${hint.alias}`}
                        className="rd-predev-extra-pill"
                        title={hint.reason}
                      >
                        <AlertTriangle size={11} />
                        疑似漏仓：{hint.alias}（{hint.reason}）
                      </span>
                    ))}
                    {structured.unneeded_repos.map((hint) => (
                      <span
                        key={`unneeded-${hint.alias}`}
                        className="rd-predev-unneeded-pill"
                        title={hint.reason}
                      >
                        评估无需改动：{hint.alias}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* 需求歧义与待澄清清单 */}
              {structured.clarification_questions.length > 0 ? (
                <div className="rd-predev-block">
                  <div className="rd-predev-block-head">
                    <h3>
                      <HelpCircle size={13} />
                      需求歧义与待澄清清单（{structured.clarification_questions.length}）
                    </h3>
                    <button
                      type="button"
                      className="rd-predev-mini-btn"
                      onClick={() => void copyClarifications()}
                    >
                      {copiedQuestions ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedQuestions ? "已复制" : "复制发产品确认"}</span>
                    </button>
                  </div>
                  <ul className="rd-predev-list">
                    {structured.clarification_questions.map((question, idx) => (
                      <li key={idx}>{question}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* 建议验收项草案（可一键采纳） */}
              {structured.acceptance_drafts.length > 0 ? (
                <div className="rd-predev-block">
                  <div className="rd-predev-block-head">
                    <h3>
                      <CheckCircle2 size={13} />
                      建议验收项草案（{structured.acceptance_drafts.length}）
                    </h3>
                    {!readOnly && !requirement.cancelled_at && unadoptedDrafts.length > 0 ? (
                      <button
                        type="button"
                        className="rd-predev-adopt-all-btn"
                        disabled={updateReq.isPending}
                        onClick={() => void adoptAcceptanceDrafts(unadoptedDrafts)}
                      >
                        <Plus size={12} />
                        <span>
                          {updateReq.isPending
                            ? "采纳中…"
                            : `一键采纳全部（${unadoptedDrafts.length} 条）`}
                        </span>
                      </button>
                    ) : null}
                  </div>
                  <ul className="rd-predev-draft-list">
                    {structured.acceptance_drafts.map((draft, idx) => {
                      const adopted = existingAcceptanceSet.has(
                        draft.replace(/\s+/g, " ").trim().toLowerCase(),
                      );
                      return (
                        <li
                          key={idx}
                          className={"rd-predev-draft-item" + (adopted ? " is-adopted" : "")}
                        >
                          <span>{draft}</span>
                          {adopted ? (
                            <span className="rd-predev-adopted-tag">
                              <Check size={11} /> 已采纳
                            </span>
                          ) : !readOnly && !requirement.cancelled_at ? (
                            <button
                              type="button"
                              className="rd-predev-mini-btn"
                              disabled={updateReq.isPending}
                              onClick={() => void adoptAcceptanceDrafts([draft])}
                            >
                              <Plus size={11} /> 采纳
                            </button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}

              {/* 核心代码入口坐标 */}
              {structured.code_anchors.length > 0 ? (
                <div className="rd-predev-block">
                  <div className="rd-predev-block-head">
                    <h3>
                      <Code2 size={13} />
                      实读代码入口坐标（自动注入 .cwm-handoff.md）
                    </h3>
                  </div>
                  <div className="rd-predev-anchor-list">
                    {structured.code_anchors.slice(0, 14).map((anchor) => (
                      <code key={anchor} className="rd-predev-anchor-pill">
                        {anchor}
                      </code>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* 跨仓契约/开发顺序 & 高风险提醒 */}
              {structured.contracts_and_order.length > 0 || structured.risk_alerts.length > 0 ? (
                <div className="rd-predev-two-col">
                  {structured.contracts_and_order.length > 0 ? (
                    <div className="rd-predev-block">
                      <div className="rd-predev-block-head">
                        <h3>跨仓契约与开发顺序</h3>
                      </div>
                      <ul className="rd-predev-list">
                        {structured.contracts_and_order.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {structured.risk_alerts.length > 0 ? (
                    <div className="rd-predev-block">
                      <div className="rd-predev-block-head">
                        <h3>
                          <ShieldAlert size={13} />
                          数据模型与高风险提醒
                        </h3>
                      </div>
                      <ul className="rd-predev-list">
                        {structured.risk_alerts.map((risk, idx) => (
                          <li key={idx}>{risk}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}

          {/* 完整 Markdown 报告折叠展开 */}
          {reportMd ? (
            <div className="rd-predev-report-wrap">
              <button
                type="button"
                className="rd-predev-report-toggle"
                aria-expanded={reportExpanded}
                onClick={() => setReportExpanded((v) => !v)}
              >
                {reportExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>{reportExpanded ? "收起完整预研报告正文" : "展开完整预研报告正文"}</span>
              </button>
              {reportExpanded ? (
                <div className="markdown-body rd-markdown rd-predev-markdown">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{reportMd}</ReactMarkdown>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : !isJobRunning ? (
        canRunImpactAnalysis ? (
          <p className="vd-empty-copy">
            尚未沉淀前置研发分析。点击右上角「运行前置分析」或在对话中执行{" "}
            <code>/impact-analysis</code>
            ，即可基于本机仓库源码自动产出代码坐标、漏仓检漏、需求歧义清单与验收项草案，并在打开
            IDE/CLI 时自动写入 <code>.cwm-handoff.md</code>。
          </p>
        ) : (
          <p className="vd-empty-copy">
            内置 Skill <code>/impact-analysis</code> 已停用，如需运行前置研发分析请前往{" "}
            <Link to="/settings#settings-skills">设置 → Skills 管理</Link> 重新启用。
          </p>
        )
      ) : null}
    </section>
  );
}
