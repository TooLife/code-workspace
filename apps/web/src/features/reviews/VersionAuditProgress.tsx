import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { ReportNotificationDialog } from "../notifications/ReportNotificationDialog.tsx";
import { AiBranchReview } from "./AiBranchReview.tsx";
import { AgentTraceDialog } from "./SemanticReview.tsx";

const ACK = "cwm.ai-branch-review.ack";

type Progress = {
  jobId: string;
  runId: string;
  state: string;
  error?: string;
  logs: string[];
  result: string | null;
  total: number;
  fetched: number;
  reviewing: boolean;
  delivery: { state: string; message: string } | null;
  workspaceFile: string | null;
  localResult?: unknown;
};

type AiState = "idle" | "running" | "done" | "failed";

export function VersionAuditProgress({ versionId }: { versionId: string }) {
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [aiRun, setAiRun] = useState("");
  const [aiState, setAiState] = useState<AiState>("idle");
  const [traceOpen, setTraceOpen] = useState(false);
  const client = useQueryClient();
  const reports = useQuery({
    queryKey: ["integrity-reports", versionId],
    queryFn: () => api<Array<{ id: string }>>("/versions/" + versionId + "/integrity-reports"),
    enabled: open,
  });
  const progress = useQuery({
    queryKey: ["audit-progress", versionId],
    queryFn: () => api<Progress | null>("/versions/" + versionId + "/audit-progress"),
    enabled: open,
    refetchInterval: (query) =>
      ["pending", "running"].includes(query.state.data?.state || "") ? 1500 : false,
  });
  const start = useMutation({
    mutationFn: () =>
      api<{ jobId: string }>("/versions/" + versionId + "/audits", { method: "POST", body: "{}" }),
    onSuccess: () => {
      setSaved(false);
      setSaveError("");
      setAiRun("");
      setAiState("idle");
      client.invalidateQueries({ queryKey: ["audit-progress", versionId] });
    },
  });
  const data = progress.data,
    active = start.isPending || Boolean(data && ["pending", "running"].includes(data.state)),
    finished = data?.state === "succeeded",
    failed = Boolean(data && ["failed", "cancelled", "interrupted"].includes(data.state));
  useEffect(() => {
    if (!open || !armed || start.isPending || progress.isPending || progress.isFetching) return;
    setArmed(false);
    if (data) return;
    if (localStorage.getItem(ACK) === "1") start.mutate();
    else setConfirming(true);
  }, [armed, data, open, progress.isFetching, progress.isPending, start.isPending, start.mutate]);
  useEffect(() => {
    if (!finished || !data?.localResult || !data.runId || data.jobId !== start.data?.jobId) return;
    if (saved || saveError) return;
    let cancelled = false;
    void api("/versions/" + versionId + "/local-reports", {
      method: "POST",
      body: JSON.stringify(data.localResult),
    })
      .then(() => {
        if (cancelled) return;
        setSaved(true);
        setAiRun(data.runId);
        void client.invalidateQueries({ queryKey: ["integrity-reports", versionId] });
        void client.invalidateQueries({ queryKey: ["version", versionId] });
      })
      .catch((error: Error) => {
        if (!cancelled) setSaveError(error.message);
      });
    return () => {
      cancelled = true;
    };
  }, [
    client,
    data?.jobId,
    data?.localResult,
    data?.runId,
    finished,
    saveError,
    saved,
    start.data?.jobId,
    versionId,
  ]);
  useEffect(() => {
    if (data && !["pending", "running"].includes(data.state))
      client.invalidateQueries({ queryKey: ["version", versionId] });
  }, [client, data?.runId, data?.state, versionId]);
  const stages = reviewStages(data, { finished, failed, aiState });
  function begin() {
    setConfirming(false);
    localStorage.setItem(ACK, "1");
    start.mutate();
  }
  return (
    <>
      <button
        className="primary"
        disabled={start.isPending}
        onClick={() => {
          setOpen(true);
          setArmed(true);
        }}
      >
        {active || aiState === "running" ? "审查中" : data ? "查看进度" : "Staging内容审查"}
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content audit-progress-dialog">
            <Dialog.Title>Staging内容审查</Dialog.Title>
            <Dialog.Description>
              拉取仓库快照后由 AI 比对 staging。关闭窗口不会停止任务。
            </Dialog.Description>
            {confirming && (
              <div className="semantic-confirm" role="group" aria-label="确认 Staging 内容审查">
                <p>会在本机拉取仓库快照，并用 AI 比对个人分支是否进入 staging。</p>
                <div className="dialog-actions">
                  <button type="button" onClick={() => setConfirming(false)}>
                    取消
                  </button>
                  <button type="button" className="primary" onClick={begin}>
                    确认并审查
                  </button>
                </div>
              </div>
            )}
            {progress.error && <ErrorState error={progress.error} />}
            {start.error && <ErrorState error={start.error} />}
            <ol className="audit-progress-steps">
              {stages.map((stage, index) => (
                <li key={stage.title} className={"audit-step " + stage.state}>
                  <span className="audit-step-number">
                    {stage.state === "done" ? "✓" : index + 1}
                  </span>
                  <div>
                    <strong>
                      {stage.title}
                      {stage.trace && (
                        <button
                          type="button"
                          className="audit-step-link"
                          disabled={!data?.runId || (aiState === "idle" && !finished)}
                          onClick={() => setTraceOpen(true)}
                        >
                          处理明细
                        </button>
                      )}
                    </strong>
                    <p>{stage.text}</p>
                  </div>
                </li>
              ))}
            </ol>
            {(data?.error || saveError) && <p role="alert">{data?.error || saveError}</p>}
            {finished && data && (
              <AiBranchReview
                versionId={versionId}
                runId={data.runId}
                autostart={aiRun === data.runId}
                onState={setAiState}
              />
            )}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button">关闭</button>
              </Dialog.Close>
              {(saved || reports.data?.some((report) => report.id === data?.runId)) && data && (
                <ReportNotificationDialog reportId={data.runId} />
              )}
              <button type="button" disabled={active || aiState === "running"} onClick={begin}>
                {data ? "重新审查" : "开始审查"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {data?.runId && (
        <AgentTraceDialog
          runId={data.runId}
          open={traceOpen}
          live={aiState === "running"}
          onOpenChange={setTraceOpen}
        />
      )}
    </>
  );
}

function reviewStages(
  data: Progress | null | undefined,
  flags: { finished: boolean; failed: boolean; aiState: AiState },
) {
  const { finished, failed, aiState } = flags;
  const snapshotDone = Boolean(data?.total && data.fetched === data.total) || finished;
  return [
    {
      title: "拉取仓库快照",
      text: data?.total
        ? `${data.fetched} / ${data.total} 个仓库快照已获取`
        : "准备独立审查目录与远端分支快照",
      state: !data ? "waiting" : snapshotDone ? "done" : failed ? "warning" : "active",
      trace: false,
    },
    {
      title:
        aiState === "done"
          ? "AI 比对完成"
          : aiState === "failed"
            ? "AI 比对未完成"
            : "AI 比对 staging",
      text: "按补丁和提交说明判断个人分支是否进入 staging",
      state:
        aiState === "done"
          ? "done"
          : aiState === "failed"
            ? "warning"
            : aiState === "running" || (finished && aiState === "idle")
              ? "active"
              : "waiting",
      trace: true,
    },
  ];
}
