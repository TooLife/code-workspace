import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { type Repository } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function RepositoryActions({ repository }: { repository: Repository }) {
  const client = useQueryClient(),
    navigate = useNavigate();
  const [edit, setEdit] = useState(false),
    [remove, setRemove] = useState(false),
    [confirmation, setConfirmation] = useState("");
  const save = useMutation({
    mutationFn: (body: {
      subpath: string;
      remoteUrl: string;
      reviewEnabled: boolean;
      aiSummaryEnabled: boolean;
      commitCompareBranch: string;
    }) => api("/repositories/" + repository.id, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => {
      setEdit(false);
      client.invalidateQueries();
    },
  });
  const deletion = useMutation({
    mutationFn: () => api("/repositories/" + repository.id, { method: "DELETE", body: "{}" }),
    onSuccess: () => {
      setRemove(false);
      client.invalidateQueries();
      navigate("/repositories");
    },
  });
  return (
    <div className="workspace-actions">
      <Dialog.Root
        open={edit}
        onOpenChange={(value) => {
          if (!save.isPending) {
            setEdit(value);
            save.reset();
          }
        }}
      >
        <Dialog.Trigger asChild>
          <button>编辑仓库</button>
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content">
            <Dialog.Title>编辑仓库</Dialog.Title>
            <Dialog.Description>
              修改仓库来源，不移动本地文件，也不修改已有 Workspace 挂载路径。
            </Dialog.Description>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                save.mutate({
                  subpath: String(form.get("subpath") || "").trim(),
                  remoteUrl: String(form.get("remoteUrl") || "").trim(),
                  reviewEnabled: form.get("reviewEnabled") === "on",
                  aiSummaryEnabled: form.get("aiSummaryEnabled") === "on",
                  commitCompareBranch: String(form.get("commitCompareBranch") || "").trim(),
                });
              }}
            >
              <label>
                仓库别名
                <input value={repository.alias} readOnly />
                <small>别名用于现有挂载和需求关联，暂不支持修改。</small>
              </label>
              <label>
                远程仓库地址
                <input
                  name="remoteUrl"
                  defaultValue={repository.remoteUrl || ""}
                  placeholder="https://host/team/repo.git 或 git@host:team/repo.git"
                />
                <small>支持 HTTPS / SSH，可仅登记远程地址；请勿填写密码或令牌。</small>
              </label>
              <label>
                子目录
                <input
                  name="subpath"
                  defaultValue={repository.subpath || ""}
                  placeholder="可选，相对仓库根目录"
                />
              </label>
              <label>
                Commit 对比分支
                <input
                  name="commitCompareBranch"
                  required
                  maxLength={200}
                  defaultValue={repository.commitCompareBranch || "production"}
                  placeholder="production 或 origin/main"
                />
                <small>Workspace 提交记录将拉取此远端分支的最新提交进行对比。</small>
              </label>
              <label className="repository-review-toggle">
                <input
                  type="checkbox"
                  name="reviewEnabled"
                  defaultChecked={
                    repository.reviewEnabled !== 0 && repository.reviewEnabled !== false
                  }
                />
                参与版本审查
              </label>
              <label className="repository-review-toggle">
                <input
                  type="checkbox"
                  name="aiSummaryEnabled"
                  defaultChecked={
                    repository.aiSummaryEnabled !== 0 && repository.aiSummaryEnabled !== false
                  }
                />
                自动 AI 仓库摘要
              </label>
              {save.error && <ErrorState error={save.error} />}
              <div className="dialog-actions">
                <Dialog.Close asChild>
                  <button type="button" disabled={save.isPending}>
                    取消
                  </button>
                </Dialog.Close>
                <button className="primary" disabled={save.isPending}>
                  {save.isPending ? "保存中" : "保存修改"}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root
        open={remove}
        onOpenChange={(value) => {
          if (!deletion.isPending) {
            setRemove(value);
            setConfirmation("");
            deletion.reset();
          }
        }}
      >
        <Dialog.Trigger asChild>
          <button className="repository-delete">删除仓库</button>
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content">
            <Dialog.Title>删除仓库登记</Dialog.Title>
            <Dialog.Description>
              仅移除工作台登记和仓库目录配置，不删除本地仓库、文件或远端仓库。有需求或 Workspace
              引用时禁止删除。
            </Dialog.Description>
            {Boolean(repository.requirements?.length) && (
              <p role="alert">
                当前有 {repository.requirements?.length} 个关联需求，请先解除关联。
              </p>
            )}
            <label>
              输入 {repository.alias} 确认
              <input
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="off"
              />
            </label>
            {deletion.error && <ErrorState error={deletion.error} />}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button disabled={deletion.isPending}>取消</button>
              </Dialog.Close>
              <button
                className="repository-delete"
                disabled={
                  deletion.isPending ||
                  confirmation !== repository.alias ||
                  Boolean(repository.requirements?.length)
                }
                onClick={() => deletion.mutate()}
              >
                {deletion.isPending ? "删除中" : "确认删除"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
