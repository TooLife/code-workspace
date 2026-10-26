import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { ReportNotificationDialog } from "../notifications/ReportNotificationDialog.tsx";
export function VersionAuditProgress({ versionId }: { versionId: string }) {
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
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const client = useQueryClient();
  const progress = useQuery({
    queryKey: ["audit-progress", versionId],
    queryFn: () => api<Progress | null>("/versions/" + versionId + "/audit-progress"),
    refetchInterval: (q) =>
      open || ["pending", "running"].includes(q.state.data?.state || "") ? 1500 : false,
  });
  const start = useMutation({
    mutationFn: () =>
      api<{ jobId: string }>("/versions/" + versionId + "/audits", { method: "POST", body: "{}" }),
    onSuccess: () => {
      setOpen(true);
      client.invalidateQueries({ queryKey: ["audit-progress", versionId] });
    },
  });
  const data = progress.data,
    active = start.isPending || Boolean(data && ["pending", "running"].includes(data.state)),
    finished = data?.state === "succeeded",
    failed = Boolean(data && ["failed", "cancelled", "interrupted"].includes(data.state));
  useEffect(() => {
    if (data && !["pending", "running"].includes(data.state)) {
      client.invalidateQueries({ queryKey: ["integrity-reports", versionId] });
      client.invalidateQueries({ queryKey: ["version", versionId] });
    }
  }, [data?.state, data?.runId, versionId, client]);
  useEffect(() => {
    setSaved(false);
  }, [data?.runId]);
  const sent = data?.delivery?.state === "sent";
  const stages = [
    {
      title: "拉取 version-workspace",
      text: data?.total
        ? `${data.fetched} / ${data.total} 个仓库快照已获取`
        : "准备独立审查目录与远端分支快照",
      state:
        data?.total && data.fetched === data.total
          ? "done"
          : failed || finished
            ? "warning"
            : "active",
    },
    {
      title: finished ? "审查结束" : "审查中",
      text: "逐仓库对照 staging，检查版本内提交是否进入及是否多出清单外变更",
      state: finished ? "done" : failed ? "warning" : data?.reviewing ? "active" : "waiting",
    },
    {
      title: finished ? "已完成" : failed ? "未完成" : "生成报告",
      text: finished
        ? "检查结论：" + data?.result + "；完成不代表发布通过"
        : failed
          ? "任务异常或中断，请查看日志"
          : "保存报告与固定 SHA 快照",
      state: finished ? "done" : failed ? "warning" : "waiting",
    },
    {
      title: sent ? "已推送通知" : "推送通知",
      text: sent
        ? "平台已确认接收"
        : data?.delivery
          ? data.delivery.message
          : finished
            ? "等待手动预览并确认发送"
            : "审查完成后可发送",
      state: sent
        ? "done"
        : data?.delivery && data.delivery.state !== "pending"
          ? "warning"
          : "waiting",
    },
  ];
  return (
    <>
      <button
        className="primary"
        disabled={start.isPending || progress.isLoading}
        onClick={() => {
          setOpen(true);
          if (!data && !start.isPending) start.mutate();
        }}
      >
        {data || start.isPending ? "查看进度" : "版本审查"}
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content audit-progress-dialog">
            <Dialog.Title>版本审查进度</Dialog.Title>
            <Dialog.Description>
              独立拉取、逐仓库检查、保存报告，通知由你确认后发送。关闭窗口不会停止任务。
            </Dialog.Description>
            {progress.error && <ErrorState error={progress.error} />}{" "}
            {start.error && <ErrorState error={start.error} />}
            <ol className="audit-progress-steps">
              {stages.map((stage, index) => (
                <li key={index} className={"audit-step " + stage.state}>
                  <span className="audit-step-number">
                    {stage.state === "done" ? "✓" : index + 1}
                  </span>
                  <div>
                    <strong>{stage.title}</strong>
                    <p>{stage.text}</p>
                  </div>
                </li>
              ))}
            </ol>
            {data?.error && <p role="alert">{data.error}</p>}
            {data?.workspaceFile && (
              <p className="integrity-path">Workspace：{data.workspaceFile}</p>
            )}
            <details open={active}>
              <summary>运行日志</summary>
              <pre className="audit-progress-log">{data?.logs.join("\n") || "正在准备任务…"}</pre>
            </details>
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button">关闭</button>
              </Dialog.Close>
              {finished && Boolean(data?.localResult) && (
                <button
                  onClick={async () => {
                    try {
                      await api(`/versions/${versionId}/local-reports`, {
                        method: "POST",
                        body: JSON.stringify(data.localResult),
                      });
                      setSaved(true);
                      void client.invalidateQueries();
                    } catch (error) {
                      window.alert((error as Error).message);
                    }
                  }}
                  disabled={saved}
                >
                  {saved ? "报告已保存到中心" : "保存审查报告到中心"}
                </button>
              )}
              {finished && data && (!data.localResult || saved) && (
                <ReportNotificationDialog reportId={data.runId} />
              )}
              <button type="button" disabled={active} onClick={() => start.mutate()}>
                {data ? "重新审查" : "开始审查"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
