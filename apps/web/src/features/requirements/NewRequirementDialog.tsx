import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Repository, type Requirement } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function NewRequirementDialog() {
  const client = useQueryClient();
  const repos = useApiQuery<Repository[]>(["repositories"], "/repositories");
  const [open, setOpen] = useState(false);
  const mutation = useMutation({
    mutationFn: (body: unknown) =>
      api<Requirement>("/requirements", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["requirements"] });
      setOpen(false);
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const selected =
      repos.data?.filter((repo) => form.getAll("repositories").includes(repo.id)) ?? [];
    mutation.mutate({
      key: form.get("key"),
      title: form.get("title"),
      contentMd: form.get("content"),
      acceptanceItems: String(form.get("acceptance") || "")
        .split("\n")
        .filter(Boolean)
        .map((content) => ({ content })),
      repositories: selected.map((repo) => ({
        repositoryId: repo.id,
        branch: String(form.get(`branch-${repo.id}`) || "main"),
        mode: "worktree",
      })),
    });
  }
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button className="primary">新建需求</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content">
          <Dialog.Title>创建需求</Dialog.Title>
          <Dialog.Description>
            需求只描述内容、验收和仓库映射，不包含优先级或进度。
          </Dialog.Description>
          <form onSubmit={submit}>
            <label>
              需求编号
              <input name="key" placeholder="REQ-105" required />
            </label>
            <label>
              标题
              <input name="title" placeholder="例如：工作台启动桥接" required />
            </label>
            <label>
              需求内容
              <textarea name="content" rows={5} placeholder="支持 Markdown" />
            </label>
            <label>
              验收项
              <textarea name="acceptance" rows={3} placeholder="每行一项" />
            </label>
            <fieldset>
              <legend>关联仓库</legend>
              {repos.data?.map((repo) => (
                <label className="repo-option" key={repo.id}>
                  <input type="checkbox" name="repositories" value={repo.id} />
                  <span>
                    {repo.alias}
                    <small>{repo.path}</small>
                  </span>
                  <input
                    name={`branch-${repo.id}`}
                    defaultValue="main"
                    aria-label={`${repo.alias} 分支`}
                  />
                </label>
              ))}
            </fieldset>
            {mutation.error && <ErrorState error={mutation.error} />}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button">取消</button>
              </Dialog.Close>
              <button className="primary" disabled={mutation.isPending}>
                {mutation.isPending ? "创建中" : "创建需求"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
