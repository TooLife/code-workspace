import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { JobPanel } from "../jobs/JobPanel.tsx";
import {
  assistantAccount,
  assistantAuthenticated,
  assistantSnapshot,
  subscribeAssistant,
} from "./controller.ts";
import { assistantTransport, materialize } from "./transport.ts";

export function RecoveryPanel() {
  const queryClient = useQueryClient();
  const state = useSyncExternalStore(subscribeAssistant, assistantSnapshot);
  const [error, setError] = useState("");
  const [current, setCurrent] = useState("");
  const key = "cwm.pending-create." + window.location.origin + "." + assistantAccount();
  const createPending = sessionStorage.getItem(key);
  const editPending = sessionStorage.getItem("cwm.pending-edit." + assistantAccount());
  const pending = createPending || editPending;
  const jobs = useQuery({
    queryKey: ["assistant-jobs", assistantAccount()],
    queryFn: () =>
      assistantAuthenticated<
        Array<{ id: string; state: string; input: { workspaceId?: string; slug?: string } }>
      >("/jobs"),
    enabled: state.status === "connected",
    refetchInterval: state.status === "connected" ? 5000 : false,
  });
  const active =
    jobs.data?.filter((job) => job.input.workspaceId && job.state !== "succeeded") || [];
  if (!pending && !active.length && !current && !error) return null;
  return (
    <aside className="assistant-recovery">
      {pending && (
        <button
          onClick={async () => {
            try {
              const saved = JSON.parse(pending);
              const input = JSON.parse(saved.input);
              const result = (await assistantTransport(input.url, {
                method: createPending ? "POST" : "PUT",
                body: JSON.stringify(input.body),
              })) as { jobId: string };
              setCurrent(result.jobId);
              setError("");
            } catch (cause) {
              setError((cause as Error).message);
            }
          }}
        >
          {createPending ? "继续上次 Workspace 创建" : "继续同步 Workspace 编辑"}
        </button>
      )}
      {active.map((job) => (
        <div key={job.id}>
          <button onClick={() => setCurrent(job.id)}>
            当前电脑任务：{job.input.slug || job.id}
          </button>
          {["failed", "interrupted", "cancelled"].includes(job.state) && (
            <button
              onClick={async () => {
                try {
                  await materialize(job.input.workspaceId!, job.id.replace("local:", ""));
                  setCurrent(job.id);
                  await queryClient.invalidateQueries({ queryKey: ["job", job.id] });
                  await jobs.refetch();
                } catch (cause) {
                  setError((cause as Error).message);
                }
              }}
            >
              核验并重试
            </button>
          )}
        </div>
      ))}
      {current && <JobPanel key={current} jobId={current} />}
      {error && <p role="alert">{error}</p>}
    </aside>
  );
}
