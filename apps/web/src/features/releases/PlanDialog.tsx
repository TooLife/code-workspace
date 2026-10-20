import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../shared/api/client";
import { notify } from "../../shared/ui/notifications";
import { batchName, message } from "./release-labels.ts";
import { keepDatePanel, ReleaseDateField } from "./ReleaseDateField.tsx";
import { type Batch, type Operation, type Preview, type Requirement } from "./types.ts";
export const titleFor = {
  create: "新建发布版本",
  edit: "调整发布计划",
  split: "调整排期",
  baseline: "版本编号设置",
  publish: "归档版本",
};

export function PlanDialog({
  operation,
  version,
  label,
  baseline,
}: {
  operation: Operation;
  version?: Batch;
  label?: string;
  baseline?: string;
}) {
  const client = useQueryClient(),
    navigate = useNavigate(),
    [open, setOpen] = useState(false),
    [date, setDate] = useState(""),
    [, setOrder] = useState(0),
    [notes, setNotes] = useState(""),
    [base, setBase] = useState("V1.9.12"),
    [selected, setSelected] = useState<string[]>([]),
    [preview, setPreview] = useState<Preview | null>(null);
  const dateTarget = useQuery({
    queryKey: ["release-date-preview", date, version?.id, operation],
    queryFn: () =>
      api<{ kind: "existing" | "new"; id?: string; name: string; releaseDate: string }>(
        "/release-plans/date-preview?date=" +
          encodeURIComponent(date) +
          "&sourceId=" +
          encodeURIComponent(version?.id || ""),
      ),
    enabled:
      open &&
      Boolean(date) &&
      (operation === "split" || (operation === "edit" && date !== (version?.releaseDate || ""))),
    retry: false,
  });
  const requirements = useQuery({
    queryKey: ["requirements"],
    queryFn: () => api<Requirement[]>("/requirements"),
    enabled: open && operation === "create",
  });
  const payload = () => ({
    operation,
    ...(version ? { id: version.id } : {}),
    ...(operation === "baseline"
      ? { baseline: base }
      : operation === "publish"
        ? {}
        : {
            releaseDate: date || null,
            notesMd: notes,
            ...(["create", "split"].includes(operation) ? { requirementIds: selected } : {}),
          }),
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
      if (result.merged?.toId) navigate("/versions/" + result.merged.toId);
      notify(
        result.merged
          ? "已合并到 " + batchName(result.merged.toName) + "，版本号已按日期重算"
          : operation === "publish"
            ? "版本已归档，版本号已冻结"
            : "发布计划已保存",
        "success",
      );
    },
  });
  const busy = prepare.isPending || save.isPending;
  const items =
    operation === "split"
      ? version?.requirements || []
      : (requirements.data || []).filter((r) => !r.versions?.length);
  function changeOpen(value: boolean) {
    if (busy) return;
    setOpen(value);
    if (value) {
      setDate(operation === "edit" ? version?.releaseDate || "" : "");
      setOrder(operation === "edit" ? version?.scheduleOrder || 0 : 0);
      setNotes(operation === "edit" ? version?.notesMd || "" : "");
      setBase(baseline || "V1.9.12");
      setSelected([]);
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
          className={operation === "create" || operation === "publish" ? "primary" : ""}
          disabled={operation === "split" && !(version?.requirements?.length || 0)}
        >
          {label || titleFor[operation]}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="dialog-content release-plan-dialog"
          onInteractOutside={keepDatePanel}
          onFocusOutside={keepDatePanel}
        >
          <Dialog.Title>{titleFor[operation]}</Dialog.Title>
          <Dialog.Description>
            {operation === "publish"
              ? "归档表示本版本已发布完成：冻结编号，并将关联需求和 Workspace 一并移入归档中心，不删除本地文件。请确认实际发布已经完成。"
              : operation === "split"
                ? "选择需求并调整到已有版本或新日期。支持全部需求一起调整，不移动 Workspace；原版本即使为空也会保留。"
                : "先确定日期，版本号按排期自动生成。保存前可预览所有编号变化，不移动 Workspace。"}
          </Dialog.Description>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              preview ? save.mutate() : prepare.mutate();
            }}
          >
            {!preview ? (
              <>
                {operation === "baseline" ? (
                  <label>
                    最近已发布版本
                    <input
                      value={base}
                      onChange={(e) => setBase(e.target.value)}
                      required
                      disabled={busy}
                    />
                    <small>首次基准 V1.9.12；下一个版本 V1.9.13。V1.9.99 后为 V1.10.0。</small>
                  </label>
                ) : operation === "publish" ? (
                  <div className="release-confirm">
                    <strong>{version?.releaseDate}</strong>
                    <span>{batchName(version?.name)}</span>
                    <p>归档后不可改期、拆分或调整需求。请按排期顺序归档。</p>
                  </div>
                ) : (
                  <>
                    {
                      <>
                        <div className="release-form-grid">
                          <label>
                            计划发布日期
                            <ReleaseDateField
                              value={date}
                              disabled={busy}
                              plan={
                                operation === "edit" ? { moveFrom: version?.releaseDate || "" } : {}
                              }
                              onChange={(next) => {
                                setDate(next);
                                prepare.reset();
                                save.reset();
                              }}
                            />
                          </label>
                        </div>
                        <small>
                          {operation === "split"
                            ? "一天一个版本，选择日期后自动匹配，无需手动选择版本。"
                            : operation === "edit"
                              ? "若该日期已有版本，确认后会合并需求并重算编号，而不是拒绝改期。日期留空则暂不编号。"
                              : "一天只安排一个版本；日期留空则暂不编号。"}
                        </small>
                        {(operation === "split" ||
                          (operation === "edit" &&
                            date &&
                            date !== (version?.releaseDate || ""))) &&
                          date && (
                            <div className="release-date-match" aria-live="polite">
                              {dateTarget.isFetching ? (
                                <span>正在匹配版本…</span>
                              ) : dateTarget.error ? (
                                <span role="alert">{message(dateTarget.error)}</span>
                              ) : dateTarget.data ? (
                                <>
                                  <span>
                                    {dateTarget.data.kind === "existing"
                                      ? operation === "edit"
                                        ? "该日期已有版本，将合并需求"
                                        : "该日期已有版本"
                                      : "将按日期顺序创建"}
                                  </span>
                                  <strong>{dateTarget.data.name}</strong>
                                  <small>
                                    {dateTarget.data.kind === "existing"
                                      ? operation === "edit"
                                        ? "预览确认后，本版本需求并入该版本，本版本删除，未发布版本号按日期顺延。"
                                        : "所选需求将直接归入此版本，不重复创建。"
                                      : operation === "edit"
                                        ? "保存后本版本改到此日，编号按排期重算。"
                                        : "确认保存后创建；其他未发布版本的编号将按需顺延。"}
                                  </small>
                                </>
                              ) : null}
                            </div>
                          )}
                        {!(operation === "split" && dateTarget.data?.kind === "existing") && (
                          <label>
                            计划说明
                            <textarea
                              value={notes}
                              onChange={(e) => setNotes(e.target.value)}
                              disabled={busy}
                              placeholder="本次发布的目标或注意事项"
                            />
                          </label>
                        )}
                      </>
                    }
                    {["create", "split"].includes(operation) && (
                      <fieldset className="release-pick" disabled={busy}>
                        <legend>
                          {operation === "split" ? "需要调整排期的需求" : "关联待排期需求"} ·{" "}
                          {selected.length}
                        </legend>
                        {items.map((r) => (
                          <label key={r.id}>
                            <input
                              type="checkbox"
                              checked={selected.includes(r.id)}
                              onChange={(e) =>
                                setSelected((ids) =>
                                  e.target.checked
                                    ? [...ids, r.id]
                                    : ids.filter((id) => id !== r.id),
                                )
                              }
                            />
                            <span title={r.title}>
                              <small>{r.key}</small>
                              <strong>{r.title}</strong>
                            </span>
                          </label>
                        ))}
                        {!items.length && (
                          <p>{requirements.isLoading ? "加载中…" : "暂无可选需求"}</p>
                        )}
                        {requirements.error && <p role="alert">{message(requirements.error)}</p>}
                      </fieldset>
                    )}
                  </>
                )}
              </>
            ) : (
              <div className="release-preview">
                <h3>
                  {operation === "publish"
                    ? "归档确认"
                    : preview.merged
                      ? "合并到已有版本"
                      : operation === "split"
                        ? "排期变更预览"
                        : "编号变更预览"}
                </h3>
                {preview.merged && (
                  <p>
                    将把本版本 {preview.merged.requirementCount} 个需求并入 {date} ·{" "}
                    {batchName(preview.merged.toName)}，并删除 {batchName(preview.merged.fromName)}
                    。
                  </p>
                )}
                {operation === "split" && !preview.merged && (
                  <p>
                    将 {selected.length} 个需求移至 {date || "日期待定"} · {batchName(preview.name)}
                  </p>
                )}
                {preview.name && (
                  <p>
                    {preview.changes.find((c) => c.id === preview.id)?.releaseDate ||
                      date ||
                      version?.releaseDate ||
                      "日期待定"}{" "}
                    · <strong>{batchName(preview.name)}</strong>
                  </p>
                )}
                {preview.changes.length ? (
                  <div className="release-change-list">
                    {preview.changes.map((c) => (
                      <div key={c.id}>
                        <span>{c.releaseDate || "日期待定"}</span>
                        <del>{batchName(c.from)}</del>
                        <strong>{batchName(c.to)}</strong>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p>其他版本编号不变。</p>
                )}
                <small>
                  {operation === "publish"
                    ? "本版本及关联需求、Workspace 将从日常列表移出，历史记录在归档中心查看。编号永久保留，后续版本继续顺延。"
                    : preview.merged
                      ? "确认后只保留目标日期上的一个版本；需求与 Workspace 绑定不变。"
                      : "仅保存上面的计划及编号变化，需求和 Workspace 的稳定关联保持不变。"}
                </small>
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
                className="primary"
                disabled={
                  busy ||
                  (operation === "split" &&
                    (!selected.length ||
                      !date ||
                      dateTarget.isFetching ||
                      Boolean(dateTarget.error) ||
                      !dateTarget.data))
                }
              >
                {busy
                  ? "处理中…"
                  : preview
                    ? operation === "publish"
                      ? "确认归档"
                      : "确认保存"
                    : "预览变更"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
