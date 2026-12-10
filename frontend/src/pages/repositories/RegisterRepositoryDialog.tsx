import { useState } from "react";
import { createPortal } from "react-dom";
import { ApiClientError } from "../../api/client.ts";
import { useCreateRepository } from "../../api/hooks.ts";

export function RegisterRepositoryButton({ disabled = false }: { disabled?: boolean }) {
  const create = useCreateRepository();
  const [open, setOpen] = useState(false);
  const [alias, setAlias] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [subpath, setSubpath] = useState("");
  const [compare, setCompare] = useState("production");
  const [review, setReview] = useState(true);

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
      {open
        ? createPortal(
            <>
              <div className="dialog-overlay we-nested-overlay" onClick={close} />
              <div className="dialog-content we-nested-dialog" role="dialog" aria-label="新增仓库">
                <h2>新增仓库</h2>
                <p>登记仓库别名和来源，不克隆代码，也不创建本地目录。</p>
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    create.mutate(
                      {
                        alias: alias.trim(),
                        remote_url: remoteUrl.trim(),
                        subpath: subpath.trim(),
                        commit_compare_branch: compare.trim() || "production",
                        review_enabled: review,
                      },
                      {
                        onSuccess: () => {
                          setAlias("");
                          setRemoteUrl("");
                          setSubpath("");
                          setCompare("production");
                          setReview(true);
                          setOpen(false);
                        },
                      },
                    );
                  }}
                >
                  <label>
                    仓库别名
                    <input
                      aria-label="仓库别名"
                      value={alias}
                      required
                      placeholder="ms-price"
                      onChange={(event) => setAlias(event.target.value)}
                    />
                    <small>仅支持字母、数字、点、下划线和短横线，保存后不可修改。</small>
                  </label>
                  <label>
                    远程仓库地址
                    <input
                      aria-label="远程仓库地址"
                      value={remoteUrl}
                      required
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
                    Commit 对比分支
                    <input
                      aria-label="Commit 对比分支"
                      value={compare}
                      required
                      maxLength={200}
                      placeholder="production 或 origin/main"
                      onChange={(event) => setCompare(event.target.value)}
                    />
                    <small>Workspace 提交记录将拉取此远端分支的最新提交进行对比。</small>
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
                  {create.error instanceof ApiClientError ? (
                    <p role="alert">{create.error.message}</p>
                  ) : null}
                  <div className="dialog-actions">
                    <button type="button" disabled={create.isPending} onClick={close}>
                      取消
                    </button>
                    <button className="primary" disabled={create.isPending}>
                      {create.isPending ? "保存中" : "确认新增"}
                    </button>
                  </div>
                </form>
              </div>
            </>,
            document.body,
          )
        : null}
    </>
  );
}
