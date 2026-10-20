import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type ReportAnalysis } from "./IntegrityReport";
export function UncoveredRequirementMark({
  versionId,
  requirementId,
}: {
  versionId: string;
  requirementId: string;
}) {
  const reports = useApiQuery<{ analysis?: ReportAnalysis }[]>(
    ["integrity-reports", versionId],
    "/versions/" + versionId + "/integrity-reports",
  );
  if (
    !reports.data?.[0]?.analysis?.uncoveredRequirements?.some((item) => item.id === requirementId)
  )
    return null;
  return <small className="version-requirement-uncovered">未配置仓库</small>;
}
