import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/client";
import { localApi } from "../assistant/controller.ts";

type ReviewJob = {
  state: string;
  error?: string;
  result?: {
    findings: unknown[];
    summary: string;
    model: string;
    finishedAt: string;
    rounds: number;
    status: string;
    error?: string;
    trace: { steps: number; tools: string[]; durationMs: number; model: string };
  };
};

export function AiBranchReview({
  versionId,
  runId,
  autostart,
  onState,
}: {
  versionId: string;
  runId: string;
  autostart: boolean;
  onState: (state: "idle" | "running" | "done" | "failed") => void;
}) {
  const client = useQueryClient();
  const starting = useRef(false);
  const [jobId, setJobId] = useState("");
  const [posted, setPosted] = useState("");
  const [error, setError] = useState("");
  const settings = useQuery({
    queryKey: ["ai-settings", versionId],
    queryFn: () => localApi<{ configured: boolean }>("/ai/settings"),
  });
  const job = useQuery({
    queryKey: ["ai-branch-review", jobId],
    enabled: Boolean(jobId),
    queryFn: () => localApi<ReviewJob>("/jobs/" + jobId.replace("local:", "")),
    refetchInterval: (query) =>
      ["queued", "pending", "running"].includes(query.state.data?.state || "") ? 1500 : false,
  });
  const running = ["queued", "pending", "running"].includes(job.data?.state || "");
  const configured = Boolean(settings.data?.configured);

  useEffect(() => {
    if (!autostart || !configured || jobId || starting.current) return;
    starting.current = true;
    void localApi<{ jobId: string }>("/ai/branch-review", {
      method: "POST",
      body: JSON.stringify({ runId }),
    })
      .then((queued) => setJobId(queued.jobId))
      .catch((failure: Error) => {
        starting.current = false;
        setError(failure.message);
        onState("failed");
      });
  }, [autostart, configured, jobId, onState, runId]);

  useEffect(() => {
    if (!autostart) return;
    if (!configured && settings.isSuccess) onState("failed");
    else if (running) onState("running");
    else if (job.data?.state === "succeeded") onState("done");
    else if (job.data && !running) onState("failed");
  }, [autostart, configured, job.data, onState, running, settings.isSuccess]);

  useEffect(() => {
    const result = job.data?.state === "succeeded" ? job.data.result : undefined;
    if (!result || posted === jobId) return;
    setPosted(jobId);
    void api("/versions/" + versionId + "/integrity-reports/" + runId + "/semantic-review", {
      method: "POST",
      body: JSON.stringify(result),
    })
      .then(() => {
        void client.invalidateQueries({ queryKey: ["integrity-reports", versionId] });
        void client.invalidateQueries({ queryKey: ["version", versionId] });
        void client.invalidateQueries({ queryKey: ["ai-trace", runId] });
      })
      .catch((failure: Error) => {
        setError(failure.message);
        onState("failed");
      });
  }, [client, job.data, jobId, onState, posted, runId, versionId]);

  return (
    <>
      {running && <p className="ir-note">正在比对 staging 内容…</p>}
      {(error || job.data?.error) && <p role="alert">{error || job.data?.error}</p>}
      {autostart && !configured && settings.isSuccess && (
        <p className="ir-note">请先在顶部「Workspace 助手」中配置 AI 模型</p>
      )}
    </>
  );
}
