import { BookOpen, CheckCircle2, Circle, Compass, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { AgentXRayEvent } from "../../../api/xray.ts";
import {
  AGENT_LAYERS,
  analyzeRunConcepts,
  conceptsForEvent,
  type AgentConcept,
} from "../../../lib/agent-xray-concepts.ts";

export function XRayConceptInlineBadges({ event }: { event: AgentXRayEvent }) {
  const concepts = useMemo(() => conceptsForEvent(event), [event]);
  const [active, setActive] = useState<AgentConcept | null>(null);
  if (!concepts.length) return null;

  return (
    <div className="xray-concept-inline">
      {concepts.map((concept) => {
        const isSelected = active?.id === concept.id;
        return (
          <button
            key={concept.id}
            type="button"
            className={"xray-concept-chip" + (isSelected ? " is-active" : "")}
            title={`专业术语：${concept.termEn}（点击查看原理与源码位置）`}
            onClick={(e) => {
              e.stopPropagation();
              setActive(isSelected ? null : concept);
            }}
          >
            <BookOpen size={10} />
            <span>{concept.termZh}</span>
            {concept.pitfallId ? <code>{concept.pitfallId}</code> : null}
          </button>
        );
      })}
      {active ? (
        <div className="xray-concept-popover" role="note" onClick={(e) => e.stopPropagation()}>
          <div className="xray-concept-pop-head">
            <div>
              <strong>{active.termZh}</strong>
              <span className="xray-concept-en">{active.termEn}</span>
              {active.pitfallId ? (
                <span className="xray-badge is-warn">{active.pitfallId}</span>
              ) : null}
            </div>
            <button
              type="button"
              className="xray-mini-btn"
              aria-label="关闭术语说明"
              onClick={() => setActive(null)}
            >
              <X size={11} />
            </button>
          </div>
          <p className="xray-concept-summary">{active.summary}</p>
          <div className="xray-concept-detail">
            <div>
              <strong>为什么必须这样设计：</strong>
              <span>{active.whyItMatters}</span>
            </div>
            <div>
              <strong>本次观察重点：</strong>
              <span>{active.whatToObserve}</span>
            </div>
            <div className="xray-concept-files">
              <strong>本项目落点：</strong>
              {active.sourceFiles.map((file) => (
                <code key={file}>{file}</code>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function XRayConceptMap({
  events,
  onJumpToSeq,
}: {
  events: AgentXRayEvent[];
  onJumpToSeq: (seq: number) => void;
}) {
  const analysis = useMemo(() => analyzeRunConcepts(events), [events]);
  const byId = useMemo(
    () => new Map(analysis.matches.map((m) => [m.concept.id, m])),
    [analysis.matches],
  );

  return (
    <div className="xray-section-stack">
      <div className="xray-concept-banner">
        <div className="xray-concept-banner-left">
          <Compass size={16} />
          <div>
            <strong>AI Agent 全链路 8 层专业知识图谱</strong>
            <p>
              本次运行真实触发并点亮{" "}
              <strong>
                {analysis.litCount} / {analysis.totalCount}
              </strong>{" "}
              项核心机制（其余未触发项同样完整列出，点击已点亮的 Seq
              标签可直接定位到真实事件现场）。
            </p>
          </div>
        </div>
      </div>

      {AGENT_LAYERS.map((layer) => {
        const layerMatches = analysis.matches.filter((m) => m.concept.layer === layer.id);
        const layerLit = layerMatches.filter((m) => m.matchedSeqs.length > 0).length;
        return (
          <section className="xray-card" key={layer.id}>
            <header className="xray-layer-head">
              <div className="xray-layer-title">
                <span className="xray-tag is-wire">L{layer.order}</span>
                <strong>{layer.titleZh}</strong>
                <span className="xray-concept-en">{layer.titleEn}</span>
              </div>
              <span className={"xray-badge " + (layerLit > 0 ? "is-ok" : "")}>
                已点亮 {layerLit} / {layerMatches.length}
              </span>
            </header>
            <p className="xray-layer-tagline">{layer.tagline}</p>

            <div className="xray-concept-grid">
              {layerMatches.map(({ concept }) => {
                const hit = byId.get(concept.id);
                const seqs = hit?.matchedSeqs ?? [];
                const isLit = seqs.length > 0;
                return (
                  <article
                    key={concept.id}
                    className={"xray-concept-card" + (isLit ? " is-lit" : " is-unlit")}
                  >
                    <div className="xray-concept-card-head">
                      <span className="xray-concept-card-status">
                        {isLit ? <CheckCircle2 size={13} /> : <Circle size={13} />}
                        <strong>{concept.termZh}</strong>
                      </span>
                      <div className="xray-concept-card-tags">
                        {concept.pitfallId ? (
                          <span className="xray-badge is-warn">{concept.pitfallId}</span>
                        ) : null}
                        <span className={"xray-badge " + (isLit ? "is-ok" : "")}>
                          {isLit ? `命中 ${seqs.length} 次` : "本次未触发"}
                        </span>
                      </div>
                    </div>
                    <div className="xray-concept-en">{concept.termEn}</div>
                    <p className="xray-concept-summary">{concept.summary}</p>
                    <div className="xray-concept-detail">
                      <div>
                        <strong>工程原理：</strong>
                        <span>{concept.whyItMatters}</span>
                      </div>
                      <div>
                        <strong>观察要点：</strong>
                        <span>{concept.whatToObserve}</span>
                      </div>
                      <div className="xray-concept-files">
                        <strong>源码坐标：</strong>
                        {concept.sourceFiles.map((file) => (
                          <code key={file}>{file}</code>
                        ))}
                      </div>
                    </div>
                    {isLit ? (
                      <div className="xray-concept-hits">
                        <span>直达现场：</span>
                        {seqs.slice(0, 12).map((seq) => (
                          <button
                            key={seq}
                            type="button"
                            className="xray-mini-btn is-primary"
                            onClick={() => onJumpToSeq(seq)}
                          >
                            #{String(seq).padStart(3, "0")}
                          </button>
                        ))}
                        {seqs.length > 12 ? (
                          <span className="xray-meta-inline">+{seqs.length - 12} 条</span>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
