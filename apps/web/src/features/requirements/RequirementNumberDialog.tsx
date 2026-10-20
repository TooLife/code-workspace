import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { type Requirement } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function RequirementNumberDialog({ requirement }: { requirement: Requirement }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const mutation = useMutation({
    mutationFn: () =>
      api("/requirements/" + requirement.id, {
        method: "PATCH",
        body: JSON.stringify({ key: "#" + value.trim().replace(/^#/, "") }),
      }),
    onSuccess: async () => {
      await client.invalidateQueries();
      setOpen(false);
    },
  });
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button type="button">补录编号</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content">
          <Dialog.Title>补录需求编号</Dialog.Title>
          <Dialog.Description>
            替换临时编号，需求内容、Workspace 和版本关联均保留。
          </Dialog.Description>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              mutation.mutate();
            }}
          >
            <label>
              正式编号
              <input
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder="#31584"
                pattern="#?[0-9]+"
                required
              />
            </label>
            {mutation.error && <ErrorState error={mutation.error} />}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button">取消</button>
              </Dialog.Close>
              <button className="primary" disabled={mutation.isPending}>
                保存编号
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
