import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Requirement } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function OptionalRequirementField({
  busy,
  selected,
  onPick,
  onClear,
}: {
  busy: boolean;
  selected: Requirement | null;
  onPick: (id: string) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState("");
  const requirements = useApiQuery<Requirement[]>(["requirements"], "/requirements");
  const items = (requirements.data || []).filter((item) =>
    [item.key, item.title, item.workspaceSlug || ""]
      .join(" ")
      .toLowerCase()
      .includes(search.toLowerCase()),
  );
  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) return;
    setSearch("");
    setPicked(selected?.id || "");
  }
  return (
    <>
      <div className="we-requirement-link">
        <button type="button" disabled={busy} onClick={() => changeOpen(true)}>
          {selected ? selected.key + " · " + selected.title : "选择需求"}
        </button>
        {selected && (
          <button type="button" disabled={busy} onClick={onClear}>
            清除
          </button>
        )}
      </div>
      <Dialog.Root open={open} onOpenChange={changeOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay we-requirement-overlay" />
          <Dialog.Content className="dialog-content we-requirement-dialog">
            <Dialog.Title>选择需求</Dialog.Title>
            <Dialog.Description>
              创建后关联该需求。需求已有 Workspace 时会再增加一个，不改写已有仓库映射。可不选。
            </Dialog.Description>
            <input
              placeholder="搜索编号或标题"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              disabled={busy}
            />
            <div className="binding-options">
              {items.map((item) => (
                <label className="simple-option" key={item.id}>
                  <input
                    type="radio"
                    name="create-requirement"
                    checked={picked === item.id}
                    disabled={busy}
                    onChange={() => setPicked(item.id)}
                  />
                  <span>
                    {item.key} · {item.title}
                  </span>
                </label>
              ))}
            </div>
            {!items.length && <p>{requirements.isLoading ? "加载需求…" : "没有可关联的需求。"}</p>}
            {requirements.error && <ErrorState error={requirements.error} />}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button">取消</button>
              </Dialog.Close>
              <button
                type="button"
                className="primary"
                disabled={!picked || busy}
                onClick={() => {
                  onPick(picked);
                  setOpen(false);
                }}
              >
                确认
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
