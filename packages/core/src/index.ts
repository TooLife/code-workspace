import type { AuditFinding, AuditResult } from "@code-workspace/contracts";

const WORKSPACE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function validateWorkspaceSlug(value: string): boolean {
  return WORKSPACE_SLUG.test(value) && value !== "." && value !== ".." && !value.includes("..");
}

export function assertWorkspaceSlug(value: string): void {
  if (!validateWorkspaceSlug(value)) {
    throw new Error("Workspace 标识只能包含字母、数字、点、下划线和短横线");
  }
}

interface ExpectedRepository {
  alias: string;
  branch?: string;
}

interface ActualRepository {
  alias: string;
  branch?: string;
  pathExists?: boolean;
}

interface AuditRequirement {
  id: string;
  key: string;
  title: string;
  expectedRepositories: ExpectedRepository[];
  acceptanceItems: Array<{ id: string; content: string; checkedAt: string | null }>;
  workspace: null | {
    id: string;
    filePath: string;
    kind?: string;
    repositories: ActualRepository[];
  };
}

interface AuditInput {
  version: { id: string; name: string };
  requirements: AuditRequirement[];
}

export interface VersionAudit {
  result: AuditResult;
  findings: AuditFinding[];
  snapshot: AuditInput;
  report: string;
}

export function auditVersion(input: AuditInput): VersionAudit {
  const findings: AuditFinding[] = [];

  for (const requirement of input.requirements) {
    if (!requirement.workspace) {
      findings.push({
        kind: "missing_workspace",
        severity: "FAIL",
        message: `${requirement.key} 尚未关联 Workspace`,
        evidence: { requirementId: requirement.id },
      });
    } else {
      if (requirement.workspace.kind === "virtual") findings.push({
        kind: "virtual_workspace", severity: "WARN",
        message: requirement.key + " 使用虚拟 Workspace，仅记录分支，尚未核验实际代码",
        evidence: { requirementId: requirement.id, workspaceId: requirement.workspace.id },
      });
      const expected = new Map(requirement.expectedRepositories.map((repo) => [repo.alias, repo]));
      const actual = new Map(requirement.workspace.repositories.map((repo) => [repo.alias, repo]));

      for (const [alias, repository] of expected) {
        const mounted = actual.get(alias);
        if (!mounted) {
          findings.push({
            kind: "missing_repository",
            severity: "FAIL",
            message: `${requirement.key} 的 Workspace 缺少仓库 ${alias}`,
            evidence: { requirementId: requirement.id, alias },
          });
          continue;
        }
        if (mounted.pathExists === false) {
          findings.push({
            kind: "missing_path",
            severity: "FAIL",
            message: `${requirement.key} 的仓库路径不存在：${alias}`,
            evidence: { requirementId: requirement.id, alias },
          });
        }
        if (repository.branch && mounted.branch !== repository.branch) {
          findings.push({
            kind: "branch_mismatch",
            severity: "FAIL",
            message: `${requirement.key} 的 ${alias} 分支不匹配`,
            evidence: {
              requirementId: requirement.id,
              alias,
              expected: repository.branch,
              actual: mounted.branch ?? "",
            },
          });
        }
      }

      for (const alias of actual.keys()) {
        if (!expected.has(alias)) {
          findings.push({
            kind: "extra_repository",
            severity: "WARN",
            message: `${requirement.key} 的 Workspace 包含额外仓库 ${alias}`,
            evidence: { requirementId: requirement.id, alias },
          });
        }
      }
    }

    for (const item of requirement.acceptanceItems) {
      if (!item.checkedAt) {
        findings.push({
          kind: "unchecked_acceptance",
          severity: "FAIL",
          message: `${requirement.key} 有未确认验收项：${item.content}`,
          evidence: { requirementId: requirement.id, acceptanceItemId: item.id },
        });
      }
    }
  }

  const result: AuditResult = findings.some((finding) => finding.severity === "FAIL")
    ? "FAIL"
    : findings.length
      ? "WARN"
      : "PASS";
  const snapshot = structuredClone(input);
  return { result, findings, snapshot, report: renderVersionReport(snapshot, result, findings) };
}

export function renderVersionReport(
  input: AuditInput,
  result: AuditResult,
  findings: AuditFinding[],
): string {
  const repositories = [...new Set(input.requirements.flatMap((item) => item.expectedRepositories.map((repo) => repo.alias)))];
  const lines = [
    `# 版本报告：${input.version.name}`,
    "",
    `- 审查结果：${result}`,
    `- 需求数量：${input.requirements.length}`,
    `- 聚合仓库：${repositories.length ? repositories.join("、") : "无"}`,
    "",
    "## 需求",
    "",
    ...input.requirements.map((item) => `- ${item.key} ${item.title}`),
    "",
    "## 审查发现",
    "",
    ...(findings.length ? findings.map((finding) => `- [${finding.severity}] ${finding.message}`) : ["- 未发现结构问题"]),
    "",
  ];
  return lines.join("\n");
}
