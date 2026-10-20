import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { type Requirement, type Version } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function VersionRequirementsDialog({ version }: { version: Version }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const requirements = useQuery({
    queryKey: ["requirements"],
    queryFn: () => api<Requirement[]>("/requirements"),
    enabled: open,
  });
  const mutation = useMutation({
    mutationFn: () =>
      api<Version>("/versions/" + version.id + "/requirements", {
        method: "PUT",
        body: JSON.stringify({ requirementIds: selected }),
      }),
    onSuccess: async (updated) => {
      client.setQueryData(["version", version.id], updated);
      await client.invalidateQueries();
      setOpen(false);
    },
  });
  function changeOpen(next: boolean) {
    if (mutation.isPending) return;
    if (next) {
      setSelected((version.requirements || []).map((item) => item.id));
      setSearch("");
      mutation.reset();
    }
    setOpen(next);
  }
  const items = (requirements.data || [])
    .filter((item) => !item.versions?.some((v) => v.id !== version.id))
    .filter((item) => (item.key + " " + item.title).toLowerCase().includes(search.toLowerCase()));
  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <button type="button">管理需求</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content">
          <Dialog.Title>管理版本需求</Dialog.Title>
          <Dialog.Description>
            一个需求只能关联一个版本。取消勾选可解除关联，需求和 Workspace 均保留。
          </Dialog.Description>
          <input
            aria-label="搜索需求"
            placeholder="搜索需求编号或标题"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            disabled={mutation.isPending}
          />
          <p>已选 {selected.length} 个需求</p>
          <div className="binding-options">
            {items.map((item) => (
              <label className="simple-option" key={item.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(item.id)}
                  disabled={
                    mutation.isPending || Boolean(item.versions?.some((v) => v.id !== version.id))
                  }
                  onChange={(event) =>
                    setSelected((ids) =>
                      event.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id),
                    )
                  }
                />
                <span>
                  {item.key} · {item.title}
                  {item.versions?.some((v) => v.id !== version.id) && (
                    <small className="version-owner-hint">
                      已关联{" "}
                      {item.versions
                        .filter((v) => v.id !== version.id)
                        .map((v) => v.name)
                        .join("、")}
                      ，请先解除原关联
                    </small>
                  )}
                </span>
              </label>
            ))}
          </div>
          {requirements.isLoading && <p>正在加载需求…</p>}
          {!requirements.isLoading && !requirements.error && !items.length && <p>没有匹配的需求</p>}
          {requirements.error && <ErrorState error={requirements.error} />}{" "}
          {mutation.error && <ErrorState error={mutation.error} />}
          <small>变更后请重新执行版本审查；历史审查报告保留原快照。</small>
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button disabled={mutation.isPending}>取消</button>
            </Dialog.Close>
            <button
              className="primary"
              disabled={mutation.isPending || requirements.isLoading || Boolean(requirements.error)}
              onClick={() => mutation.mutate()}
            >
              {mutation.isPending ? "保存中" : "保存关联"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
