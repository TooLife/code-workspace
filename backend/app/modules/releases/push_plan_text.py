from __future__ import annotations

from app.modules.releases.schemas import PushPlanResponse


def _filled(value: str) -> str:
    return value.strip() or "-"


def render_push_plan(plan: PushPlanResponse) -> str:
    requirements = (
        [
            f"{index}. 【{item.key}】{item.title}"
            for index, item in enumerate(plan.requirements, start=1)
        ]
        if plan.requirements
        else ["1. "]
    )
    if plan.repositories:
        repositories: list[str] = []
        for index, repository in enumerate(plan.repositories, start=1):
            branches = (
                [f"    - {branch}" for branch in repository.branches]
                if repository.branches
                else ["    - "]
            )
            repositories.append("\n".join([f"{index}. {repository.alias}", *branches]))
    else:
        repositories = ["1. "]
    return "\n".join(
        [
            "## 版本信息",
            "【项目名称：】" + _filled(plan.project_name),
            "【版本号：】" + _filled(plan.version_name),
            "【版本类型：】" + _filled(plan.version_type),
            "【发版日期：】" + (plan.release_date or "待定"),
            "【上线主要内容：】",
            *requirements,
            "",
            "【wiki：】" + _filled(plan.wiki),
            "",
            "",
            "## 脚本-mysql&mongodb&pg",
            _filled(plan.scripts),
            "",
            "",
            "## 配置",
            _filled(plan.configs),
            "",
            "",
            "## 仓库",
            "\n\n".join(repositories),
        ]
    )
