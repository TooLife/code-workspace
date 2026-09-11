export function reviewLabel(status: string) { return status === "PASS" ? "审查通过" : "审查不通过"; }
export function readableReport(snapshot: any, result: string, createdAt: string, runId: string) {
  const safe = (value: unknown) => String(value ?? "").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
  return ["# " + snapshot.version.name + " 发布完整性报告", "结果：" + reviewLabel(result), "审查时间：" + createdAt,
    ...snapshot.results.flatMap((repo: any) => ["", "## " + repo.alias, ...(repo.error ? [repo.error] : []), ...(repo.status === "CONFLICT" ? ["合并冲突，检查未完成"] : []),
      "| 版本内分支 | 是否包含 |", "| --- | --- |",
      ...repo.branches.map((b: any) => `| ${safe(b.name)} | ${!b.expectedCommits ? "未完成检查" : b.missingCommits.length ? "未包含" : "已包含"} |`),
      ...((repo.nonVersionEntries || []).length ? ["", "| 非版本内分支 / commit ID | 结果 |", "| --- | --- |", ...repo.nonVersionEntries.map((entry: any) => `| ${safe(entry.name || entry.sha)} | ${safe(entry.reason)} |`)] : [])])].join("\n");
}
