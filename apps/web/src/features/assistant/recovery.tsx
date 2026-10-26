import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { dismissNotice, notify, type NoticeAction } from "../../shared/ui/notifications.tsx";
import {
  assistantAccount,
  assistantAuthenticated,
  assistantSnapshot,
  subscribeAssistant,
} from "./controller.ts";
import { type AssistantJob, latestPerWorkspace } from "./recovery-jobs.ts";
import { assistantTransport, materialize } from "./transport.ts";

const PENDING_NOTICE = "assistant-recovery:pending";
const JOB_PREFIX = "assistant-recovery:job:";

/**
 * Unfinished local work is reported through toasts rather than a strip above the page: it is a
 * transient condition, and a permanent banner displaced the layout and outlived its cause.
 */
export function AssistantRecoveryNotice() {
  const queryClient = useQueryClient();
  const state = useSyncExternalStore(subscribeAssistant, assistantSnapshot);
  const [attempt, setAttempt] = useState(0);
  const published = useRef(new Set<string>());
  const createKey = "cwm.pending-create." + window.location.origin + "." + assistantAccount();
  const editKey = "cwm.pending-edit." + assistantAccount();
  const createPending = sessionStorage.getItem(createKey);
  const pending = createPending || sessionStorage.getItem(editKey);
  const jobs = useQuery({
    queryKey: ["assistant-jobs", assistantAccount()],
    queryFn: () => assistantAuthenticated<AssistantJob[]>("/jobs"),
    enabled: state.status === "connected",
    refetchInterval: state.status === "connected" ? 5000 : false,
  });

  function publish(
    key: string,
    message: string,
    kind: "warning" | "error",
    actions: NoticeAction[] = [],
  ) {
    published.current.add(key);
    notify(message, kind, key, { sticky: true, actions });
  }

  useEffect(() => {
    const keep = new Set<string>();
    if (state.status !== "connected") {
      for (const key of published.current) dismissNotice(key);
      published.current = keep;
      return;
    }
    if (pending) {
      keep.add(PENDING_NOTICE);
      const resume = async () => {
        const saved = JSON.parse(pending);
        const input = JSON.parse(saved.input);
        try {
          await assistantTransport(input.url, {
            method: createPending ? "POST" : "PUT",
            body: JSON.stringify(input.body),
          });
          notify("已继续上次的 Workspace 操作", "success");
        } catch (cause) {
          notify((cause as Error).message, "error");
        }
        setAttempt((value) => value + 1);
      };
      publish(
        PENDING_NOTICE,
        createPending ? "上次的 Workspace 创建还没完成" : "上次的 Workspace 编辑还没完成",
        "warning",
        [{ label: "继续", onPress: () => void resume() }],
      );
    }
    for (const [workspaceId, job] of latestPerWorkspace(jobs.data || [])) {
      const key = JOB_PREFIX + workspaceId;
      keep.add(key);
      const slug = job.input.slug || workspaceId;
      if (["queued", "running"].includes(job.state)) {
        publish(key, "正在准备「" + slug + "」的本地副本", "warning");
        continue;
      }
      publish(key, "「" + slug + "」的本地副本未完成：" + (job.error || job.state), "error", [
        {
          label: "核验并重试",
          onPress: () => {
            void materialize(workspaceId, job.id.replace("local:", ""))
              .then(() => queryClient.invalidateQueries())
              .catch((cause) => notify((cause as Error).message, "error"));
          },
        },
      ]);
    }
    for (const key of published.current) if (!keep.has(key)) dismissNotice(key);
    published.current = keep;
    // `attempt` re-reads sessionStorage, so a resumed operation republishes from scratch.
  }, [state.status, jobs.data, pending, attempt]);

  useEffect(
    () => () => {
      for (const key of published.current) dismissNotice(key);
      published.current = new Set();
    },
    [],
  );
  return null;
}
