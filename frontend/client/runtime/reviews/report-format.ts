export function reviewLabel(status: string) {
  return status === "PASS" ? "审查通过" : "审查不通过";
}
export function inclusionLabel(
  branch: {
    expectedCommits?: string[];
    missingCommits?: string[];
    unresolved?: string;
    equivalentCommits?: unknown[];
  },
  incomplete: boolean,
) {
  if (branch.unresolved) return "分支异常：" + branch.unresolved;
  if (incomplete || !branch.expectedCommits) return "未完成检查";
  const missing = branch.missingCommits || [];
  if (!missing.length && (branch.equivalentCommits || []).length) return "已包含（提交号不同）";
  if (!missing.length) return "已包含";
  const shorts = missing.map((sha) => sha.slice(0, 7));
  return shorts.length <= 3
    ? "未包含（" + shorts.join("、") + "）"
    : "未包含（" + shorts.length + " 个提交）";
}
export function uncoveredRequirementLabel(item: { key?: string; title?: string }) {
  return [item.key, item.title].filter(Boolean).join(" ");
}
export function uncoveredRequirementLines(
  items: Array<{ key?: string; title?: string }> | undefined,
) {
  if (!items?.length) return [];
  return ["需求未配置仓库：", ...items.map((item) => "- " + uncoveredRequirementLabel(item))];
}
export function readableReport(snapshot: any, result: string, createdAt: string, _runId: string) {
  const safe = (value: unknown) =>
    String(value ?? "")
      .replace(/\|/g, "\\|")
      .replace(/[\r\n]+/g, " ");
  return [
    "# " + snapshot.version.name + " 发布完整性报告",
    "结果：" + reviewLabel(result),
    "审查时间：" + createdAt,
    ...uncoveredRequirementLines(snapshot.uncoveredRequirements),
    ...snapshot.results.flatMap((repo: any) => {
      const unresolved = (repo.branches || []).filter((branch: any) => branch.unresolved);
      return [
        "",
        "## " + repo.alias,
        ...(repo.error ? [repo.error] : []),
        ...(unresolved.length
          ? [
              "分支异常（远端不存在，可能尚未推送；同仓库其他分支已照常检查）：" +
                unresolved.map((branch: any) => branch.name).join("、"),
            ]
          : []),
        ...(repo.status === "CONFLICT" ? ["staging 合入 production 存在冲突"] : []),
        "| 版本内分支 | staging 是否包含 |",
        "| --- | --- |",
        ...repo.branches.map(
          (b: any) => `| ${safe(b.name)} | ${inclusionLabel(b, repo.status === "ERROR")} |`,
        ),
        ...((repo.nonVersionEntries || []).length
          ? [
              "",
              "| staging 多出的非版本内分支 / commit ID | 结果 |",
              "| --- | --- |",
              ...repo.nonVersionEntries.map(
                (entry: any) => `| ${safe(entry.name || entry.sha)} | ${safe(entry.reason)} |`,
              ),
            ]
          : []),
      ];
    }),
  ].join("\n");
}
