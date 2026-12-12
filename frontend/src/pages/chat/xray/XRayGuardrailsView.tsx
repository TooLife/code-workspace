import { ArrowUpRight, FileCheck2, Gauge, ShieldAlert } from "lucide-react";
import { useMemo } from "react";
import type { AgentXRayEvent } from "../../../api/xray.ts";
import { XRayConceptInlineBadges } from "./XRayConceptBadge.tsx";
import { XRaySourceBadge } from "./XRayJsonTree.tsx";

type LedgerEntry = {
  repo: string;
  path: string;
  source?: string;
  lineStart?: number;
  lineEnd?: number;
  startLine?: number;
  endLine?: number;
  note?: string;
};

type LedgerVerification = {
  totalRefsChecked: number;
  verifiedCount: number;
  touchedRepos: string[];
  touchedFilesCount: number;
  abbreviatedRefs?: Array<{
    raw: string;
    repo: string;
    abbreviatedPath: string;
    resolvedPath: string;
  }>;
  unverifiedRefs?: Array<{
    raw: string;
    repo: string;
    path: string;
    reason: string;
  }>;
};

export function XRayGuardrailsView({
  events,
  onJumpToSeq,
}: {
  events: AgentXRayEvent[];
  onJumpToSeq: (seq: number) => void;
}) {
  const guardrails = useMemo(() => events.filter((ev) => ev.kind === "guardrail_event"), [events]);
  const budgets = useMemo(() => events.filter((ev) => ev.kind === "budget_tick"), [events]);
  const ledgers = useMemo(() => events.filter((ev) => ev.kind === "evidence_ledger"), [events]);

  return (
    <div className="xray-section-stack">
      <section className="xray-card">
        <header className="xray-layer-head">
          <div className="xray-layer-title">
            <ShieldAlert size={14} />
            <strong>护栏触发明细（Guardrail Telemetry）</strong>
          </div>
          <span className="xray-badge is-warn">共 {guardrails.length} 次触发</span>
        </header>
        <div className="xray-card-body">
          {guardrails.length === 0 ? (
            <p className="xray-meta-inline">本轮运行未触发任何护栏拦截或降级兜底。</p>
          ) : (
            guardrails.map((ev) => {
              const rule = typeof ev.data.rule === "string" ? ev.data.rule : "guardrail";
              const hasTruncationPair =
                ev.data.rawResult !== undefined && typeof ev.data.modelVisibleContent === "string";
              const hasRejectedFindings = Array.isArray(ev.data.rejectedFindings);
              const hasPriorMerge =
                ev.data.parsedBeforeMerge !== undefined && ev.data.mergedFinal !== undefined;

              return (
                <article className="xray-guardrail-item" key={ev.seq}>
                  <div className="xray-tree-event-row">
                    <div className="xray-card-head-left">
                      <code className="xray-seq">#{String(ev.seq).padStart(3, "0")}</code>
                      <span className="xray-tag is-guardrail_event">{rule}</span>
                      <span className="xray-badge">{ev.agentId}</span>
                      <strong>{ev.title}</strong>
                      {ev.source ? <XRaySourceBadge source={ev.source} compact /> : null}
                    </div>
                    <button
                      type="button"
                      className="xray-mini-btn"
                      onClick={() => onJumpToSeq(ev.seq)}
                    >
                      <span>全量原文</span>
                      <ArrowUpRight size={11} />
                    </button>
                  </div>

                  <XRayConceptInlineBadges event={ev} />

                  {hasTruncationPair ? (
                    <div className="xray-diff-split">
                      <div className="xray-code-block">
                        <div className="xray-code-head">
                          <span>
                            工具原始完整返回（{String(ev.data.originalChars ?? "")} 字符）
                          </span>
                        </div>
                        <pre>{JSON.stringify(ev.data.rawResult, null, 2)}</pre>
                      </div>
                      <div className="xray-code-block is-warn">
                        <div className="xray-code-head">
                          <span>
                            模型实际看到的截断包装（上限 {String(ev.data.limitChars ?? "")}）
                          </span>
                        </div>
                        <pre>{String(ev.data.modelVisibleContent)}</pre>
                      </div>
                    </div>
                  ) : hasRejectedFindings ? (
                    <div className="xray-diff-split">
                      <div className="xray-code-block">
                        <div className="xray-code-head">
                          <span>白名单通过（{String(ev.data.acceptedCount ?? 0)} 条）</span>
                        </div>
                        <pre>{JSON.stringify(ev.data.acceptedFindings, null, 2)}</pre>
                      </div>
                      <div className="xray-code-block is-error">
                        <div className="xray-code-head">
                          <span>
                            白名单拦截丢弃（{String(ev.data.rejectedCount ?? 0)} 条幻觉 /{" "}
                            {Array.isArray(ev.data.strippedAbsoluteFiles)
                              ? ev.data.strippedAbsoluteFiles.length
                              : 0}{" "}
                            条越界路径）
                          </span>
                        </div>
                        <pre>
                          {JSON.stringify(
                            {
                              rejectedFindings: ev.data.rejectedFindings,
                              strippedAbsoluteFiles: ev.data.strippedAbsoluteFiles,
                            },
                            null,
                            2,
                          )}
                        </pre>
                      </div>
                    </div>
                  ) : hasPriorMerge ? (
                    <div className="xray-diff-split">
                      <div className="xray-code-block">
                        <div className="xray-code-head">
                          <span>合并前（模型输出 + 旧版用户修订）</span>
                        </div>
                        <pre>
                          {JSON.stringify(
                            {
                              priorRevision: ev.data.priorRevision,
                              parsedBeforeMerge: ev.data.parsedBeforeMerge,
                            },
                            null,
                            2,
                          )}
                        </pre>
                      </div>
                      <div className="xray-code-block is-tool">
                        <div className="xray-code-head">
                          <span>合并后最终画像（保留用户修订）</span>
                        </div>
                        <pre>{JSON.stringify(ev.data.mergedFinal, null, 2)}</pre>
                      </div>
                    </div>
                  ) : (
                    <div className="xray-code-block">
                      <pre>{JSON.stringify(ev.data, null, 2)}</pre>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </section>

      <section className="xray-card">
        <header className="xray-layer-head">
          <div className="xray-layer-title">
            <Gauge size={14} />
            <strong>四维预算水位演化（Budget Telemetry）</strong>
          </div>
          <span className="xray-badge">{budgets.length} 个采样点</span>
        </header>
        <div className="xray-card-body">
          {budgets.length === 0 ? (
            <p className="xray-meta-inline">
              当前档案无预算水位采样点（历史旧 Trace 不含逐轮水位）。
            </p>
          ) : (
            <div className="xray-table-wrap">
              <table className="xray-table">
                <thead>
                  <tr>
                    <th>Seq</th>
                    <th>Agent</th>
                    <th>Round</th>
                    <th>Tokens / 上限</th>
                    <th>工具轮 / 上限</th>
                    <th>剩余时间 / 预留</th>
                    <th>失败次数</th>
                    <th>强制收口</th>
                    <th>代码位置</th>
                  </tr>
                </thead>
                <tbody>
                  {budgets.map((ev) => {
                    const d = ev.data;
                    const tokens =
                      d.tokens !== undefined
                        ? `${String(d.tokens)} / ${String(d.maxTokens ?? "-")}`
                        : `in=${String(d.lastPromptTokens ?? "-")} (sum ${String(d.totalPromptTokens ?? "-")})`;
                    const rounds =
                      d.toolRounds !== undefined
                        ? `${String(d.toolRounds)} / ${String(d.maxToolRounds ?? "-")}`
                        : `${String(d.round ?? "-")} / ${String(d.maxRounds ?? "-")}`;
                    const timeStr =
                      typeof d.remainingMs === "number"
                        ? `${Math.round(d.remainingMs / 1000)}s / ${Math.round(Number(d.reserveMs || 0) / 1000)}s`
                        : "-";
                    const failStr =
                      d.failed !== undefined
                        ? `${String(d.failed)} / ${String(d.maxFailures ?? "-")}`
                        : "-";
                    const reasons = Array.isArray(d.forceReasons)
                      ? (d.forceReasons as string[]).join(", ")
                      : "";
                    return (
                      <tr key={ev.seq} className={d.forced ? "is-forced-row" : undefined}>
                        <td>
                          <button
                            type="button"
                            className="xray-mini-btn"
                            onClick={() => onJumpToSeq(ev.seq)}
                          >
                            #{ev.seq}
                          </button>
                        </td>
                        <td>
                          <code>{ev.agentId}</code>
                        </td>
                        <td>{ev.round ?? "-"}</td>
                        <td>{tokens}</td>
                        <td>{rounds}</td>
                        <td>{timeStr}</td>
                        <td>{failStr}</td>
                        <td>{d.forced ? reasons || "forced" : "正常"}</td>
                        <td>{ev.source ? <XRaySourceBadge source={ev.source} compact /> : "-"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <section className="xray-card">
        <header className="xray-layer-head">
          <div className="xray-layer-title">
            <FileCheck2 size={14} />
            <strong>证据账本与坐标核验（Evidence Ledger）</strong>
          </div>
          <span className="xray-badge is-ok">{ledgers.length} 份账本</span>
        </header>
        <div className="xray-card-body">
          {ledgers.length === 0 ? (
            <p className="xray-meta-inline">
              本轮运行未涉及代码证据账本（运行 <code>/code-search</code>{" "}
              后可在此查看全部实读文件与逐条坐标核验）。
            </p>
          ) : (
            ledgers.map((ev) => {
              const verification = (ev.data.verification ?? null) as LedgerVerification | null;
              const observed = Array.isArray(ev.data.observedEntries)
                ? (ev.data.observedEntries as LedgerEntry[])
                : [];
              return (
                <div className="xray-section-stack" key={ev.seq}>
                  {ev.source ? (
                    <div className="xray-ide-inspector-source">
                      <span className="xray-meta-inline">核验代码位置</span>
                      <XRaySourceBadge source={ev.source} />
                    </div>
                  ) : null}
                  <XRayConceptInlineBadges event={ev} />
                  {verification ? (
                    <>
                      <div className="xray-kpi-strip">
                        <div className="xray-kpi-item">
                          <span>实读仓库</span>
                          <strong>{verification.touchedRepos.length}</strong>
                        </div>
                        <div className="xray-kpi-item">
                          <span>实读源码文件</span>
                          <strong>{verification.touchedFilesCount}</strong>
                        </div>
                        <div className="xray-kpi-item">
                          <span>坐标核验通过</span>
                          <strong>
                            {verification.verifiedCount} / {verification.totalRefsChecked}
                          </strong>
                        </div>
                        <div className="xray-kpi-item">
                          <span>路径缩写匹配</span>
                          <strong>{verification.abbreviatedRefs?.length ?? 0}</strong>
                        </div>
                        <div className="xray-kpi-item">
                          <span>未核实 / 疑似幻觉</span>
                          <strong>{verification.unverifiedRefs?.length ?? 0}</strong>
                        </div>
                      </div>

                      {verification.unverifiedRefs?.length ||
                      verification.abbreviatedRefs?.length ? (
                        <div className="xray-table-wrap">
                          <table className="xray-table">
                            <thead>
                              <tr>
                                <th>状态</th>
                                <th>仓库</th>
                                <th>报告原始坐标</th>
                                <th>说明 / 匹配结果</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(verification.unverifiedRefs || []).map((item, idx) => (
                                <tr key={`unv-${idx}`} className="is-forced-row">
                                  <td>
                                    <span className="xray-badge is-danger">未核实</span>
                                  </td>
                                  <td>
                                    <code>{item.repo}</code>
                                  </td>
                                  <td>
                                    <code>{item.raw}</code>
                                  </td>
                                  <td>{item.reason}</td>
                                </tr>
                              ))}
                              {(verification.abbreviatedRefs || []).map((item, idx) => (
                                <tr key={`abbr-${idx}`}>
                                  <td>
                                    <span className="xray-badge is-warn">缩写已匹配</span>
                                  </td>
                                  <td>
                                    <code>{item.repo}</code>
                                  </td>
                                  <td>
                                    <code>{item.raw}</code>
                                  </td>
                                  <td>
                                    实际文件：<code>{item.resolvedPath}</code>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : null}
                    </>
                  ) : null}

                  {observed.length > 0 ? (
                    <div className="xray-table-wrap">
                      <table className="xray-table">
                        <thead>
                          <tr>
                            <th>#</th>
                            <th>仓库</th>
                            <th>工具实读/命中文件（0 隐藏全清单）</th>
                            <th>来源工具</th>
                            <th>行段</th>
                          </tr>
                        </thead>
                        <tbody>
                          {observed.map((entry, idx) => (
                            <tr key={`${entry.repo}-${entry.path}-${idx}`}>
                              <td>{idx + 1}</td>
                              <td>
                                <code>{entry.repo}</code>
                              </td>
                              <td>
                                <code>{entry.path}</code>
                              </td>
                              <td>{entry.source || "-"}</td>
                              <td>
                                {entry.lineStart !== undefined
                                  ? `L${entry.lineStart}${entry.lineEnd ? `-L${entry.lineEnd}` : ""}`
                                  : entry.startLine !== undefined
                                    ? `L${entry.startLine}${entry.endLine ? `-L${entry.endLine}` : ""}`
                                    : "-"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
