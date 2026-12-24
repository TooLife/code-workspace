import { useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import { useCreateRepository } from "../../api/hooks.ts";
import { useTeamMode } from "../../api/local.ts";
import type { Repository, RepositoryPipelineConfig } from "../../api/types.ts";
import { ModalPortal } from "../../components/Ui.tsx";

export type RepositoryFormValues = {
  alias: string;
  remote_url: string;
  subpath: string;
  commit_compare_branch: string;
  review_enabled: boolean;
  pipeline_config?: RepositoryPipelineConfig;
};

export function RepositoryFormDialog({
  title,
  description,
  repository,
  pending,
  error,
  nested = false,
  onClose,
  onSubmit,
}: {
  title: string;
  description: string;
  repository?: Repository;
  pending: boolean;
  error: string;
  nested?: boolean;
  onClose: () => void;
  onSubmit: (body: RepositoryFormValues) => void;
}) {
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const [alias, setAlias] = useState(repository?.alias || "");
  const [remoteUrl, setRemoteUrl] = useState(repository?.remote_url || "");
  const [subpath, setSubpath] = useState(repository?.subpath || "");
  const [compare, setCompare] = useState(repository?.commit_compare_branch || "production");
  const [review, setReview] = useState(repository?.review_enabled !== false);
  const [ciProjectKey, setCiProjectKey] = useState(
    repository?.pipeline_config?.ci_project_key || "",
  );
  const [argoAppTest, setArgoAppTest] = useState(
    repository?.pipeline_config?.argocd_app_test || "",
  );
  const [argoAppStaging, setArgoAppStaging] = useState(
    repository?.pipeline_config?.argocd_app_staging || "",
  );
  const [wikiUrl, setWikiUrl] = useState(repository?.pipeline_config?.wiki_url || "");

  return (
    <ModalPortal>
      <div
        className={nested ? "dialog-overlay we-nested-overlay" : "dialog-overlay"}
        onClick={() => !pending && onClose()}
      />
      <div
        className={nested ? "dialog-content we-nested-dialog" : "dialog-content"}
        role="dialog"
        aria-label={title}
      >
        <h2>{title}</h2>
        <p>{description}</p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit({
              alias: alias.trim(),
              remote_url: remoteUrl.trim(),
              subpath: subpath.trim(),
              commit_compare_branch: compare.trim() || "production",
              review_enabled: review,
              ...(teamEnabled
                ? {
                    pipeline_config: {
                      ci_project_key: ciProjectKey.trim(),
                      argocd_app_test: argoAppTest.trim(),
                      argocd_app_staging: argoAppStaging.trim(),
                      wiki_url: wikiUrl.trim(),
                    },
                  }
                : {}),
            });
          }}
        >
          <label>
            仓库别名
            <input
              aria-label="仓库别名"
              value={alias}
              required
              pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,119}"
              placeholder="ms-price"
              onChange={(event) => setAlias(event.target.value)}
            />
            <small>
              {repository
                ? "仅支持字母、数字、点、下划线和短横线；修改别名不影响已挂载的 Workspace 目录。"
                : "仅支持字母、数字、点、下划线和短横线。"}
            </small>
          </label>
          <label>
            远程仓库地址
            <input
              aria-label="远程仓库地址"
              value={remoteUrl}
              required={!repository}
              placeholder="https://host/team/repo.git 或 git@host:team/repo.git"
              onChange={(event) => setRemoteUrl(event.target.value)}
            />
            <small>支持 HTTPS / SSH；请勿填写密码或令牌。</small>
          </label>
          <label>
            子目录
            <input
              aria-label="子目录"
              value={subpath}
              placeholder="可选，相对仓库根目录"
              onChange={(event) => setSubpath(event.target.value)}
            />
          </label>
          <label>
            基线分支
            <input
              aria-label="基线分支"
              value={compare}
              required
              maxLength={200}
              placeholder="production 或 origin/main"
              onChange={(event) => setCompare(event.target.value)}
            />
            <small>新建分支的默认来源，同时作为提交记录与版本审查的对比基线。</small>
          </label>
          <label className="repository-review-toggle">
            <input
              type="checkbox"
              aria-label="参与版本审查"
              checked={review}
              onChange={(event) => setReview(event.target.checked)}
            />
            <span>参与版本审查</span>
          </label>
          {teamEnabled ? (
            <details className="repo-pipeline-fold">
              <summary>选填：流水线与 Wiki 绑定（CI/CD · ArgoCD · 文档地址）</summary>
              <label>
                CI/CD 项目标识（ci_project_key）
                <input
                  aria-label="CI/CD 项目标识"
                  value={ciProjectKey}
                  placeholder="例如 group/order-service"
                  onChange={(event) => setCiProjectKey(event.target.value)}
                />
              </label>
              <label>
                ArgoCD test 应用名
                <input
                  aria-label="ArgoCD test 应用名"
                  value={argoAppTest}
                  placeholder="例如 order-service-test"
                  onChange={(event) => setArgoAppTest(event.target.value)}
                />
              </label>
              <label>
                ArgoCD staging 应用名
                <input
                  aria-label="ArgoCD staging 应用名"
                  value={argoAppStaging}
                  placeholder="例如 order-service-staging"
                  onChange={(event) => setArgoAppStaging(event.target.value)}
                />
              </label>
              <label>
                仓库 Wiki / 接口文档链接
                <input
                  aria-label="仓库 Wiki 链接"
                  value={wikiUrl}
                  placeholder="https://wiki.company.internal/..."
                  onChange={(event) => setWikiUrl(event.target.value)}
                />
              </label>
            </details>
          ) : null}
          {error ? <p role="alert">{error}</p> : null}
          <div className="dialog-actions">
            <button type="button" disabled={pending} onClick={onClose}>
              取消
            </button>
            <button className="primary" disabled={pending}>
              {pending ? "保存中" : repository ? "保存修改" : "确认新增"}
            </button>
          </div>
        </form>
      </div>
    </ModalPortal>
  );
}

export function RegisterRepositoryButton({ disabled = false }: { disabled?: boolean }) {
  const create = useCreateRepository();
  const [open, setOpen] = useState(false);

  function close() {
    if (create.isPending) return;
    setOpen(false);
    create.reset();
  }

  return (
    <>
      <button
        type="button"
        className="we-recognize-toggle"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        新增
      </button>
      {open ? (
        <RepositoryFormDialog
          nested
          title="新增仓库"
          description="登记仓库别名和来源，不克隆代码，也不创建本地目录。"
          pending={create.isPending}
          error={create.error instanceof ApiClientError ? create.error.message : ""}
          onClose={close}
          onSubmit={(body) =>
            create.mutate(body, {
              onSuccess: () => setOpen(false),
            })
          }
        />
      ) : null}
    </>
  );
}
