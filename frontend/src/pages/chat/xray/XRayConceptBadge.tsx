import { BookOpen, CheckCircle2, Circle, Compass, Layers, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { AgentXRayEvent } from "../../../api/xray.ts";
import {
  AGENT_LAYERS,
  AGENT_STUDY_TRACKS,
  analyzeRunConcepts,
  conceptsForEvent,
  type AgentConcept,
  type AgentStudyTrackId,
} from "../../../lib/agent-xray-concepts.ts";

const TRACK_LABEL_MAP: Record<AgentStudyTrackId, string> = {
  architecture: "核心架构",
  tools: "工具工程",
  workflow: "工作流状态机",
  memory: "记忆系统",
  multi_agent: "多 Agent 协作",
};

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
              <span className="xray-badge is-accent">{TRACK_LABEL_MAP[active.track]}</span>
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
            <div>
              <strong>学习与架构要点：</strong>
              <span>{active.studyNote}</span>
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
  const [selectedTrack, setSelectedTrack] = useState<AgentStudyTrackId | "all">("all");
  const [onlyLit, setOnlyLit] = useState(false);

  const byId = useMemo(
    () => new Map(analysis.matches.map((m) => [m.concept.id, m])),
    [analysis.matches],
  );

  const activeTechCount = analysis.architectureStack.filter((item) => item.active).length;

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
              项核心机制（激活 {activeTechCount}/{analysis.architectureStack.length}{" "}
              类架构与技术组件；未触发项同样完整列出源码与原理，便于系统学习）。
            </p>
          </div>
        </div>
      </div>

      <section className="xray-card" aria-label="本轮架构与技术栈全景">
        <header className="xray-layer-head">
          <div className="xray-layer-title">
            <Layers size={14} />
            <strong>本轮架构、工具、工作流与记忆技术全景</strong>
          </div>
          <span className="xray-badge is-ok">
            激活 {activeTechCount} / {analysis.architectureStack.length}
          </span>
        </header>
        <div className="xray-arch-grid">
          {analysis.architectureStack.map((item) => (
            <button
              key={item.id}
              type="button"
              className={"xray-arch-card" + (item.active ? " is-lit" : "")}
              onClick={() => setSelectedTrack(selectedTrack === item.track ? "all" : item.track)}
              title="点击按所属学习模块筛选下方知识点"
            >
              <div className="xray-arch-card-head">
                <span className="xray-arch-card-title">
                  {item.active ? <CheckCircle2 size={12} /> : <Circle size={12} />}
                  <strong>{item.label}</strong>
                </span>
                <span className={"xray-badge " + (item.active ? "is-ok" : "")}>
                  {item.active ? `${item.hitCount} 事件` : "未激活"}
                </span>
              </div>
              <span className="xray-arch-card-detail">{item.detail}</span>
            </button>
          ))}
        </div>
      </section>

      <div className="xray-track-bar" role="toolbar" aria-label="按学习轨道筛选知识点">
        <button
          type="button"
          className={"xray-mini-btn" + (selectedTrack === "all" ? " is-primary" : "")}
          onClick={() => setSelectedTrack("all")}
        >
          全部模块 ({analysis.totalCount})
        </button>
        {AGENT_STUDY_TRACKS.map((track) => {
          const trackItems = analysis.matches.filter((m) => m.concept.track === track.id);
          const trackLit = trackItems.filter((m) => m.matchedSeqs.length > 0).length;
          return (
            <button
              key={track.id}
              type="button"
              className={"xray-mini-btn" + (selectedTrack === track.id ? " is-primary" : "")}
              title={track.focus}
              onClick={() => setSelectedTrack(selectedTrack === track.id ? "all" : track.id)}
            >
              {track.labelZh} ({trackLit}/{trackItems.length})
            </button>
          );
        })}
        <button
          type="button"
          className={"xray-mini-btn" + (onlyLit ? " is-primary" : "")}
          onClick={() => setOnlyLit((v) => !v)}
        >
          {onlyLit ? "显示全部" : `仅看已点亮 (${analysis.litCount})`}
        </button>
      </div>

      {AGENT_LAYERS.map((layer) => {
        const layerMatches = analysis.matches.filter((m) => {
          if (m.concept.layer !== layer.id) return false;
          if (selectedTrack !== "all" && m.concept.track !== selectedTrack) return false;
          if (onlyLit && m.matchedSeqs.length === 0) return false;
          return true;
        });
        if (layerMatches.length === 0) return null;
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
                        <span className="xray-badge is-accent">
                          {TRACK_LABEL_MAP[concept.track]}
                        </span>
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
                      <div>
                        <strong>核心学习要点：</strong>
                        <span>{concept.studyNote}</span>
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
