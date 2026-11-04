import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { type Repository } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { notify } from "../../shared/ui/notifications";
export function NewRepositoryDialog({
  trigger,
  embedded = false,
}: { trigger?: ReactNode; embedded?: boolean } = {}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const create = useMutation({
    mutationFn: (body: {
      alias: string;
      subpath: string;
      remoteUrl: string;
      reviewEnabled: boolean;
      aiSummaryEnabled: boolean;
      commitCompareBranch: string;
    }) => api<Repository>("/repositories", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: (repository) => {
      setOpen(false);
      void client.invalidateQueries({ queryKey: ["repositories"] });
      notify("仓库已登记", "success");
      if (!embedded) navigate("/repositories/" + repository.id);
    },
  });
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!create.isPending) {
          setOpen(value);
          create.reset();
        }
      }}
    >
      <Dialog.Trigger asChild>
        {trigger ?? (
          <button type="button" className="primary">
            新增仓库
          </button>
        )}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay
          className={embedded ? "dialog-overlay we-nested-overlay" : "dialog-overlay"}
        />
        <Dialog.Content className={embedded ? "dialog-content we-nested-dialog" : "dialog-content"}>
          <Dialog.Title>新增仓库</Dialog.Title>
          <Dialog.Description>
            登记仓库别名和来源，不克隆代码，也不创建本地目录。
          </Dialog.Description>
          <form
            key={open ? "open" : "closed"}
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              create.mutate({
                alias: String(form.get("alias") || "").trim(),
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
              <input name="alias" required placeholder="ms-price" />
              <small>仅支持字母、数字、点、下划线和短横线，保存后不可修改。</small>
            </label>
            <label>
              远程仓库地址
              <input
                name="remoteUrl"
                required
                placeholder="https://host/team/repo.git 或 git@host:team/repo.git"
              />
              <small>支持 HTTPS / SSH；请勿填写密码或令牌。</small>
            </label>
            <label>
              子目录
              <input name="subpath" placeholder="可选，相对仓库根目录" />
            </label>
            <label>
              Commit 对比分支
              <input
                name="commitCompareBranch"
                required
                maxLength={200}
                defaultValue="production"
                placeholder="production 或 origin/main"
              />
              <small>Workspace 提交记录将拉取此远端分支的最新提交进行对比。</small>
            </label>
            <label className="repository-review-toggle">
              <input type="checkbox" name="reviewEnabled" defaultChecked />
              参与版本审查
            </label>
            <label className="repository-review-toggle">
              <input type="checkbox" name="aiSummaryEnabled" />
              自动 AI 仓库摘要
            </label>
            {create.error && <ErrorState error={create.error} />}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button" disabled={create.isPending}>
                  取消
                </button>
              </Dialog.Close>
              <button className="primary" disabled={create.isPending}>
                {create.isPending ? "保存中" : "确认新增"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
