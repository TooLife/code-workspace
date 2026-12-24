from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.core.exceptions import AppError


@dataclass(frozen=True)
class NormalizedPipelineEvent:
    source: str
    stage: str  # "ci" | "deploy"
    status: str
    repo_hint: str
    argocd_app: str
    branch: str
    environment: str
    commit_sha: str
    summary: str
    external_url: str


def _infer_env_from_branch(branch: str, explicit_env: str = "") -> str:
    env = explicit_env.strip().lower()
    if env:
        return env
    low = branch.strip().lower()
    if low in {"test", "testing", "qa", "sit"} or low.endswith("-test"):
        return "test"
    if low in {"staging", "stage", "uat", "pre"} or low.endswith("-staging"):
        return "staging"
    if low in {"prod", "production", "main", "master"}:
        return "production"
    return low or "test"


def normalize_ci_status(raw: str) -> str:
    val = (raw or "").strip().lower()
    if val in {"success", "succeeded", "passed", "ok", "completed", "green"}:
        return "succeeded"
    if val in {"failed", "failure", "error", "canceled", "cancelled", "aborted", "red"}:
        return "failed"
    if val in {"timeout", "timed_out"}:
        return "timeout"
    if val in {"skipped"}:
        return "skipped"
    if val in {"running", "in_progress", "building", "started"}:
        return "running"
    return "pending"


def normalize_deploy_status(sync_status: str, health_status: str = "") -> str:
    sync = (sync_status or "").strip().lower()
    health = (health_status or "").strip().lower()
    if health in {"degraded", "missing"}:
        return "degraded"
    if sync in {"failed", "error", "failure"} or health in {"failed", "error"}:
        return "failed"
    if sync in {"timeout", "timed_out"}:
        return "timeout"
    if sync in {"skipped"}:
        return "skipped"
    if sync in {"synced", "succeeded", "success", "ok", "deployed"}:
        if health in {"", "healthy", "ok", "succeeded"}:
            return "synced"
        if health in {"progressing", "suspended"}:
            return "syncing"
        return "degraded"
    if sync in {"syncing", "running", "outofsync", "progressing", "in_progress"} or health in {
        "progressing"
    }:
        return "syncing"
    return "pending"


def _normalize_gitlab(payload: dict[str, Any]) -> NormalizedPipelineEvent:
    attrs = payload.get("object_attributes")
    if not isinstance(attrs, dict):
        attrs = {}
    project = payload.get("project")
    if not isinstance(project, dict):
        project = {}
    branch = str(attrs.get("ref") or payload.get("ref") or "").strip()
    branch = branch.removeprefix("refs/heads/")
    sha = str(attrs.get("sha") or payload.get("checkout_sha") or "").strip()
    raw_status = str(attrs.get("status") or payload.get("status") or "running")
    repo_hint = str(
        project.get("path_with_namespace") or project.get("name") or payload.get("repo") or ""
    ).strip()
    url = str(attrs.get("url") or project.get("web_url") or "").strip()
    status = normalize_ci_status(raw_status)
    summary = f"GitLab Pipeline ({branch or 'unknown'}) 状态：{raw_status}"
    return NormalizedPipelineEvent(
        source="webhook_gitlab",
        stage="ci",
        status=status,
        repo_hint=repo_hint,
        argocd_app="",
        branch=branch,
        environment=_infer_env_from_branch(branch),
        commit_sha=sha,
        summary=summary,
        external_url=url,
    )


def _normalize_github(payload: dict[str, Any]) -> NormalizedPipelineEvent:
    wf = payload.get("workflow_run")
    if not isinstance(wf, dict):
        wf = payload.get("check_run") if isinstance(payload.get("check_run"), dict) else {}
    repo = payload.get("repository")
    if not isinstance(repo, dict):
        repo = {}
    branch = str(wf.get("head_branch") or payload.get("ref") or "").strip()
    sha = str(wf.get("head_sha") or payload.get("after") or "").strip()
    raw_status = str(wf.get("conclusion") or wf.get("status") or payload.get("status") or "running")
    repo_hint = str(repo.get("name") or repo.get("full_name") or "").strip()
    url = str(wf.get("html_url") or "").strip()
    wf_name = str(wf.get("name") or "GitHub Actions").strip()
    status = normalize_ci_status(raw_status)
    summary = f"{wf_name} ({branch or 'unknown'}) 状态：{raw_status}"
    return NormalizedPipelineEvent(
        source="webhook_github",
        stage="ci",
        status=status,
        repo_hint=repo_hint,
        argocd_app="",
        branch=branch,
        environment=_infer_env_from_branch(branch),
        commit_sha=sha,
        summary=summary,
        external_url=url,
    )


def _normalize_argocd(payload: dict[str, Any]) -> NormalizedPipelineEvent:
    app_obj = payload.get("app") if isinstance(payload.get("app"), dict) else {}
    metadata = app_obj.get("metadata") if isinstance(app_obj.get("metadata"), dict) else {}
    status_obj = app_obj.get("status") if isinstance(app_obj.get("status"), dict) else {}
    sync_obj = status_obj.get("sync") if isinstance(status_obj.get("sync"), dict) else {}
    health_obj = status_obj.get("health") if isinstance(status_obj.get("health"), dict) else {}

    app_name = str(
        payload.get("app_name")
        or payload.get("application")
        or metadata.get("name")
        or (payload.get("app") if isinstance(payload.get("app"), str) else "")
        or ""
    ).strip()
    sync_status = str(
        payload.get("sync_status") or sync_obj.get("status") or payload.get("status") or ""
    ).strip()
    health_status = str(payload.get("health_status") or health_obj.get("status") or "").strip()
    revision = str(
        payload.get("revision") or payload.get("commit_sha") or sync_obj.get("revision") or ""
    ).strip()
    env = _infer_env_from_branch(
        str(payload.get("branch") or app_name), str(payload.get("environment") or payload.get("env") or "")
    )
    repo_hint = str(payload.get("repo") or payload.get("repo_alias") or "").strip()
    url = str(payload.get("url") or payload.get("external_url") or "").strip()
    norm_status = normalize_deploy_status(sync_status, health_status)
    summary = str(payload.get("summary") or "").strip() or (
        f"ArgoCD {app_name or repo_hint or 'app'}：sync={sync_status or norm_status}"
        + (f", health={health_status}" if health_status else "")
    )
    return NormalizedPipelineEvent(
        source="webhook_argocd",
        stage="deploy",
        status=norm_status,
        repo_hint=repo_hint,
        argocd_app=app_name,
        branch=str(payload.get("branch") or env).strip(),
        environment=env,
        commit_sha=revision,
        summary=summary,
        external_url=url,
    )


def _normalize_generic(payload: dict[str, Any]) -> NormalizedPipelineEvent:
    stage_raw = str(payload.get("stage") or "ci").strip().lower()
    stage = "deploy" if stage_raw in {"deploy", "argocd", "cd"} else "ci"
    repo_hint = str(
        payload.get("repo") or payload.get("repo_alias") or payload.get("project") or ""
    ).strip()
    argocd_app = str(payload.get("argocd_app") or payload.get("app") or "").strip()
    branch = str(payload.get("branch") or payload.get("target_branch") or "test").strip()
    env = _infer_env_from_branch(branch, str(payload.get("environment") or payload.get("env") or ""))
    commit_sha = str(payload.get("commit_sha") or payload.get("sha") or payload.get("revision") or "").strip()
    raw_status = str(payload.get("status") or "running").strip()
    health_status = str(payload.get("health_status") or "").strip()
    status = (
        normalize_deploy_status(raw_status, health_status)
        if stage == "deploy"
        else normalize_ci_status(raw_status)
    )
    summary = str(payload.get("summary") or payload.get("message") or "").strip() or (
        f"{'部署' if stage == 'deploy' else 'CI 构建'}状态：{raw_status}"
    )
    url = str(payload.get("url") or payload.get("external_url") or "").strip()
    return NormalizedPipelineEvent(
        source="webhook_generic",
        stage=stage,
        status=status,
        repo_hint=repo_hint,
        argocd_app=argocd_app,
        branch=branch,
        environment=env,
        commit_sha=commit_sha,
        summary=summary,
        external_url=url,
    )


def normalize_webhook_payload(provider: str, payload: dict[str, Any]) -> NormalizedPipelineEvent:
    key = (provider or "").strip().lower()
    if key == "gitlab":
        return _normalize_gitlab(payload)
    if key == "github":
        return _normalize_github(payload)
    if key == "argocd":
        return _normalize_argocd(payload)
    if key in {"generic", "jenkins", "custom"}:
        return _normalize_generic(payload)
    raise AppError(
        f"不支持的 Webhook 来源：{provider}（仅支持 gitlab / github / argocd / generic）",
        code="UNSUPPORTED_WEBHOOK_PROVIDER",
        status_code=400,
    )
