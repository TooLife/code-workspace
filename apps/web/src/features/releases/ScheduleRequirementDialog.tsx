import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { notify } from "../../shared/ui/notifications";
import { keepDatePanel, ReleaseDateField } from "./ReleaseDateField.tsx";
import { ScheduleCalendar } from "./ScheduleCalendar.tsx";
import { batchName, message } from "./release-labels.ts";
import { type Preview, type Requirement } from "./types.ts";
export function ScheduleRequirementDialog({
  requirement,
  onScheduled,
  compactTrigger = false,
}: {
  requirement: Requirement;
  onScheduled?: (version: { id: string; name: string }) => void;
  tagTrigger?: boolean;
  compactTrigger?: boolean;
}) {
  const client = useQueryClient(),
    [open, setOpen] = useState(false),
    [date, setDate] = useState(""),
    [preview, setPreview] = useState<Preview | null>(null),
    current = requirement.versions?.[0];
  const target = useQuery({
    queryKey: ["release-date-preview", date, current?.id],
    queryFn: () =>
      api<{ kind: "existing" | "new"; name: string; releaseDate: string }>(
        "/release-plans/date-preview?date=" +
          encodeURIComponent(date) +
          "&sourceId=" +
          encodeURIComponent(current?.id || ""),
      ),
    enabled: open && Boolean(date),
    retry: false,
  });
  const payload = () => ({
    operation: "schedule",
    requirementId: requirement.id,
    expectedVersionId: current?.id || null,
    releaseDate: date,
  });
  const prepare = useMutation({
    mutationFn: () =>
      api<Preview>("/release-plans/preview", { method: "POST", body: JSON.stringify(payload()) }),
    onSuccess: setPreview,
  });
  const save = useMutation({
    mutationFn: () =>
      api<Preview>("/release-plans/apply", {
        method: "POST",
        body: JSON.stringify({ ...payload(), token: preview?.token }),
      }),
    onSuccess: (result) => {
      setOpen(false);
      void client.invalidateQueries();
      if (result.id && result.name) onScheduled?.({ id: result.id, name: result.name });
      notify("需求排期已更新", "success");
    },
  });
  const busy = prepare.isPending || save.isPending;
  function changeOpen(value: boolean) {
    if (busy) return;
    setOpen(value);
    if (value) {
      setDate("");
      setPreview(null);
      prepare.reset();
      save.reset();
    }
  }
  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className={
            "requirement-date-trigger " +
            (current?.releaseDate ? "scheduled" : "unscheduled") +
            (compactTrigger ? " compact" : "")
          }
          aria-label={
            current ? "调整发布日期：" + (current.releaseDate || "日期待定") : "安排发布日期"
          }
          title={current ? "点击调整排期" : "点击选择发布日期"}
        >
          <ScheduleCalendar />
          <span>
            {current?.releaseDate ? (
              <>
                <strong>{current.releaseDate}</strong>
                <small>{batchName(current.name)}</small>
              </>
            ) : (
              <>
                <strong>安排日期</strong>
                <small>待排期</small>
              </>
            )}
          </span>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="dialog-content requirement-date-dialog"
          onInteractOutside={keepDatePanel}
          onFocusOutside={keepDatePanel}
        >
          <Dialog.Title>{current ? "调整需求排期" : "需求排期"}</Dialog.Title>
          <Dialog.Description>选择发布日期，自动归入已有版本或创建新版本。</Dialog.Description>
          <div className="requirement-date-subject">
            <small>{requirement.key}</small>
            <strong>{requirement.title}</strong>
            {current && (
              <span>
                当前排期：{current.releaseDate || "日期待定"} · {batchName(current.name)}
              </span>
            )}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              preview ? save.mutate() : prepare.mutate();
            }}
          >
            {!preview ? (
              <>
                <label>
                  计划发布日期
                  <ReleaseDateField
                    value={date}
                    disabled={busy}
                    plan={{}}
                    onChange={(next) => {
                      setDate(next);
                      prepare.reset();
                      save.reset();
                    }}
                  />
                </label>
                <div
                  className={"requirement-date-destination " + (target.error ? "error" : "")}
                  aria-live="polite"
                >
                  {!date ? (
                    <span>选择日期后，这里会显示对应版本号。</span>
                  ) : target.isFetching ? (
                    <span>正在匹配版本…</span>
                  ) : target.error ? (
                    <span role="alert">{message(target.error)}</span>
                  ) : target.data ? (
                    <>
                      <small>
                        {target.data.kind === "existing" ? "归入已有版本" : "将创建新版本"}
                      </small>
                      <strong>{target.data.name}</strong>
                      <span>
                        {target.data.kind === "existing"
                          ? "保存后将需求安排到该版本。"
                          : "版本号按日期顺延，确认后才会创建。"}
                      </span>
                    </>
                  ) : null}
                </div>
              </>
            ) : (
              <div className="requirement-date-confirm">
                <small>将安排至</small>
                <strong>{date}</strong>
                <span>{batchName(preview.name)}</span>
                {preview.changes.length > 0 && (
                  <div className="release-change-list">
                    {preview.changes.map((c) => (
                      <div key={c.id}>
                        <span>{c.releaseDate || "日期待定"}</span>
                        <del>{batchName(c.from)}</del>
                        <strong>{batchName(c.to)}</strong>
                      </div>
                    ))}
                  </div>
                )}
                <small>只调整需求排期，不移动 Workspace 或本地文件。</small>
              </div>
            )}
            {(prepare.error || save.error) && (
              <p role="alert">{message(prepare.error || save.error)}</p>
            )}
            <div className="dialog-actions">
              {preview ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setPreview(null);
                    prepare.reset();
                    save.reset();
                  }}
                >
                  返回调整
                </button>
              ) : (
                <Dialog.Close asChild>
                  <button type="button" disabled={busy}>
                    取消
                  </button>
                </Dialog.Close>
              )}
              <button
                type="submit"
                className="primary"
                disabled={
                  busy ||
                  (!preview &&
                    (!date || target.isFetching || Boolean(target.error) || !target.data))
                }
              >
                {busy ? "处理中…" : preview ? "确认排期" : "预览排期"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
