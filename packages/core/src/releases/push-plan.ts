export type PushPlanRepository = { alias: string; branches: string[] };

export type PushPlanInput = {
  projectName: string;
  versionName: string;
  versionType: string;
  releaseDate: string | null;
  requirements: Array<{ key: string; title: string }>;
  wiki: string;
  scripts: string;
  configs: string;
  repositories: PushPlanRepository[];
};

export const PUSH_PLAN_DEFAULT_TYPE = "小版本";
export const PUSH_PLAN_DEFAULT_PROJECT = "中台 - 供端商品域";

const filled = (value: string) => (value.trim() ? value.trim() : "-");

/**
 * The handover text is filled in by people and read by whoever runs the release, so every
 * section stays in the template even when it is empty; a missing heading reads as "forgotten".
 * An empty numbered section keeps the template's blank rows to write into.
 */
export function renderPushPlan(input: PushPlanInput): string {
  const requirements = input.requirements.length
    ? input.requirements.map((item, index) => index + 1 + ". 【" + item.key + "】" + item.title)
    : ["1. "];
  const repositories: string[] = input.repositories.length
    ? input.repositories.map((repository, index) => {
        const branches = repository.branches.length
          ? repository.branches.map((branch) => "    - " + branch)
          : ["    - "];
        return [index + 1 + ". " + repository.alias, ...branches].join("\n");
      })
    : ["1. "];
  return [
    "## 版本信息",
    "【项目名称：】" + filled(input.projectName),
    "【版本号：】" + filled(input.versionName),
    "【版本类型：】" + filled(input.versionType),
    "【发版日期：】" + (input.releaseDate || "待定"),
    "【上线主要内容：】",
    ...requirements,
    "",
    "【wiki：】" + filled(input.wiki),
    "",
    "",
    "## 脚本-mysql&mongodb&pg",
    filled(input.scripts),
    "",
    "",
    "## 配置",
    filled(input.configs),
    "",
    "",
    "## 仓库",
    repositories.join("\n\n"),
  ].join("\n");
}
