import { useReplaceReleaseRequirements } from "../../api/hooks.ts";
import { ApiClientError } from "../../api/client.ts";
import type { Release, Requirement, TeamMember } from "../../api/types.ts";
import { useState } from "react";
import { formatOwnerLabel } from "../../components/OwnerFilter.tsx";
import { ModalPortal } from "../../components/Ui.tsx";

export function VersionRequirementsDialog({
  release,
  requirements,
  memberMap,
}: {
  release: Release;
  requirements: Requirement[];
  memberMap?: Map<string, TeamMember>;
}) {
  const replace = useReplaceReleaseRequirements();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const needle = search.trim().toLowerCase();
  const activeRequirements = requirements.filter((item) => !item.cancelled_at);
  const activeIds = new Set(activeRequirements.map((item) => item.id));
  const items = activeRequirements.filter(
    (item) => !needle || `${item.key} ${item.title}`.toLowerCase().includes(needle),
  );
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setSelected((release.requirement_ids ?? []).filter((id) => activeIds.has(id)));
          setSearch("");
          replace.reset();
          setOpen(true);
        }}
      >
        管理需求
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !replace.isPending && setOpen(false)} />
          <div className="dialog-content" role="dialog" aria-label="管理版本需求">
            <h2>管理版本需求</h2>
            <p>一个需求只能关联一个版本。取消勾选可解除关联，需求和 Workspace 均保留。</p>
            <input
              aria-label="搜索需求"
              placeholder="搜索需求编号或标题"
              value={search}
              disabled={replace.isPending}
              onChange={(event) => setSearch(event.target.value)}
            />
            <p className="muted">已选 {selected.length} 个需求</p>
            <div className="binding-options">
              {items.length ? (
                items.map((item) => (
                  <label className="simple-option" key={item.id}>
                    <input
                      type="checkbox"
                      checked={selected.includes(item.id)}
                      disabled={replace.isPending}
                      onChange={(event) =>
                        setSelected((ids) =>
                          event.target.checked
                            ? [...ids, item.id]
                            : ids.filter((id) => id !== item.id),
                        )
                      }
                    />
                    <span>
                      {item.key} · {item.title}
                      {item.owner ? `（${formatOwnerLabel(item.owner, memberMap)}）` : ""}
                    </span>
                  </label>
                ))
              ) : (
                <p>没有匹配的需求</p>
              )}
            </div>
            {replace.error instanceof ApiClientError ? (
              <p role="alert">{replace.error.message}</p>
            ) : null}
            <small className="muted">变更后请重新执行版本审查；历史审查报告保留原快照。</small>
            <div className="dialog-actions">
              <button type="button" disabled={replace.isPending} onClick={() => setOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={replace.isPending}
                onClick={() =>
                  replace.mutate(
                    { id: release.id, requirement_ids: selected },
                    { onSuccess: () => setOpen(false) },
                  )
                }
              >
                {replace.isPending ? "保存中" : "保存关联"}
              </button>
            </div>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}
