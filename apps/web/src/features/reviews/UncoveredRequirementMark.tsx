import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type ReportAnalysis } from "./IntegrityReport";
export function UncoveredRequirementMark({
  versionId,
  requirementId,
  enabled = true,
}: {
  versionId: string;
  requirementId: string;
  enabled?: boolean;
}) {
  const reports = useApiQuery<{ analysis?: ReportAnalysis }[]>(
    ["integrity-reports", versionId],
    "/versions/" + versionId + "/integrity-reports",
    enabled,
  );
  if (
    !reports.data?.[0]?.analysis?.uncoveredRequirements?.some((item) => item.id === requirementId)
  )
    return null;
  return <small className="version-requirement-uncovered">未配置仓库</small>;
}
