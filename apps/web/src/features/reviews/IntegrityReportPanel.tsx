import { useState } from "react";
import { formatTime } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { ReportNotificationDialog } from "../notifications/ReportNotificationDialog.tsx";
import { IntegrityReport, reviewLabel, type ReportAnalysis } from "./IntegrityReport";
export function IntegrityReportPanel({ versionId }: { versionId: string }) {
  type Report = {
    id: string;
    result: string;
    createdAt: string;
    reportMd: string;
    stale: boolean;
    workspaceFile: string;
    analysis?: ReportAnalysis;
  };
  const reports = useApiQuery<Report[]>(
    ["integrity-reports", versionId],
    "/versions/" + versionId + "/integrity-reports",
  );
  const [selected, setSelected] = useState("");
  const report = reports.data?.find((r) => r.id === selected) || reports.data?.[0];
  return (
    <article className="panel integrity-panel">
      <div className="panel-heading">
        <h3>发布完整性报告</h3>
        {report && <ReportNotificationDialog reportId={report.id} />}
      </div>
      <p className="muted">
        按仓库检查 staging 是否包含当前版本分支与提交，以及是否多出清单外分支。
      </p>
      {reports.error && <ErrorState error={reports.error} />}{" "}
      {!report ? (
        <p>暂无完整性报告，点击上方“版本审查”开始。</p>
      ) : (
        <>
          <div className="ir-toolbar">
            <span className={"ir-status ir-" + report.result}>{reviewLabel(report.result)}</span>
            <label>
              历史报告
              <select value={report.id} onChange={(e) => setSelected(e.target.value)}>
                {reports.data?.map((r) => (
                  <option key={r.id} value={r.id}>
                    {formatTime(r.createdAt)} · {reviewLabel(r.result)}
                    {r.stale ? " · 已过期" : ""}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {report.stale && <p className="restart-banner">版本信息或需求范围已变化，请重新审查。</p>}
          {report.analysis ? (
            <IntegrityReport analysis={report.analysis} />
          ) : (
            <p className="muted">此报告缺少分支清单，请重新审查。</p>
          )}
        </>
      )}
    </article>
  );
}
