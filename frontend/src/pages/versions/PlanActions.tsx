import { ApiClientError, apiFetch } from "../../api/client.ts";
import { useArchiveRelease, useSplitRelease, useUpdateRelease } from "../../api/hooks.ts";
import type { Release, Requirement } from "../../api/types.ts";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ModalPortal } from "../../components/Ui.tsx";
import { batchName } from "./release-calendar.ts";
import { ReleaseDateField } from "./ReleaseDateField.tsx";

export type PlanChange = {
  id: string;
  release_date: string | null;
  from_name: string;
  to_name: string;
};

export type PlanPreview = {
  summary: string;
  token: string;
  merged?: boolean;
  name?: string;
  changes?: PlanChange[];
};

export function ReleaseChangeList({ changes }: { changes?: PlanChange[] }) {
  if (!changes?.length) return <p>其他版本编号不变。</p>;
  return (
    <div className="release-change-list">
      {changes.map((change) => (
        <div key={change.id}>
          <span>{change.release_date || "日期待定"}</span>
          <del>{batchName(change.from_name)}</del>
          <strong>{batchName(change.to_name)}</strong>
        </div>
      ))}
    </div>
  );
}

function planSavedMessage(preview: PlanPreview, fallback: string) {
  return preview.merged
    ? `已合并到 ${batchName(preview.name || fallback)}，版本号已按日期重算`
    : "发布计划已保存";
}

export function PublishReleaseDialog({ release }: { release: Release }) {
  const archive = useArchiveRelease();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const pending = archive.isPending || previewing;
  return (
    <>
      <button
        type="button"
        className="primary"
        onClick={() => {
          setPreview(null);
          setPreviewError("");
          setOpen(true);
        }}
      >
        归档版本
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !pending && setOpen(false)} />
          <div className="dialog-content release-plan-dialog" role="dialog" aria-label="归档版本">
            <h2>归档版本</h2>
            <p>
              归档表示本版本已发布完成：冻结编号，并将关联需求和 Workspace
              一并移入归档中心，不删除本地文件。请确认实际发布已经完成。
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (!preview) {
                  setPreviewing(true);
                  setPreviewError("");
                  void apiFetch<PlanPreview>(
                    `/api/releases/${release.id}/plan-preview?operation=publish`,
                  )
                    .then((result) => setPreview(result))
                    .catch((reason: unknown) => {
                      setPreviewError(reason instanceof Error ? reason.message : "无法预览");
                    })
                    .finally(() => setPreviewing(false));
                  return;
                }
                archive.mutate(release.id, {
                  onSuccess: () => {
                    setOpen(false);
                    navigate("/versions/" + release.id, {
                      replace: true,
                      state: { planNotice: "版本已归档，版本号已冻结" },
                    });
                  },
                });
              }}
            >
              {preview ? (
                <div className="release-preview">
                  <h3>归档确认</h3>
                  {preview.name ? (
                    <p>
                      {release.release_date || "日期待定"} · <strong>{preview.name}</strong>
                    </p>
                  ) : null}
                  <ReleaseChangeList changes={preview.changes} />
                  <small>
                    本版本及关联需求、Workspace
                    将从日常列表移出，历史记录在归档中心查看。编号永久保留，后续版本继续顺延。
                  </small>
                </div>
              ) : (
                <div className="release-confirm">
                  <strong>{release.release_date || "日期待定"}</strong>
                  <span>{batchName(release.name)}</span>
                  <p>归档后不可改期、拆分或调整需求。请按排期顺序归档。</p>
                </div>
              )}
              {previewError ? <p role="alert">{previewError}</p> : null}
              {archive.error instanceof ApiClientError ? (
                <p role="alert">{archive.error.message}</p>
              ) : null}
              <div className="dialog-actions">
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => (preview ? setPreview(null) : setOpen(false))}
                >
                  {preview ? "返回调整" : "取消"}
                </button>
                <button className="primary" type="submit" disabled={pending}>
                  {pending ? "处理中…" : preview ? "确认归档" : "预览变更"}
                </button>
              </div>
            </form>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}

export function PlanActions({
  release,
  requirements,
}: {
  release: Release;
  requirements: Requirement[];
}) {
  const [mode, setMode] = useState<"edit" | "split" | null>(null);
  if (release.archived_at) return null;
  return (
    <>
      {release.published_at ? null : (
        <button type="button" onClick={() => setMode("edit")}>
          调整发布计划
        </button>
      )}
      <button type="button" disabled={!requirements.length} onClick={() => setMode("split")}>
        调整排期
      </button>
      {mode ? (
        <PlanDialog
          mode={mode}
          release={release}
          requirements={requirements}
          onClose={() => setMode(null)}
        />
      ) : null}
    </>
  );
}

function PlanDialog({
  mode,
  release,
  requirements,
  onClose,
}: {
  mode: "edit" | "split";
  release: Release;
  requirements: Requirement[];
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const update = useUpdateRelease();
  const split = useSplitRelease();
  const pending = update.isPending || split.isPending;
  const error = update.error || split.error;
  const [date, setDate] = useState(mode === "edit" ? release.release_date || "" : "");
  const [notes, setNotes] = useState(mode === "edit" ? release.notes_md : "");
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const busy = pending || previewing;
  const title = mode === "edit" ? "调整发布计划" : "调整排期";
  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={() => !busy && onClose()} />
      <div className="dialog-content release-plan-dialog" role="dialog" aria-label={title}>
        <h2>{title}</h2>
        <p>
          {mode === "edit"
            ? "改到已有版本的日期时，当前版本的需求会并入该版本。"
            : "把选中的需求移到目标日期。该日期已有版本时直接并入。"}
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!preview) {
              const params = new URLSearchParams({ operation: mode, release_date: date });
              selected.forEach((id) => params.append("requirement_ids", id));
              setPreviewing(true);
              setPreviewError("");
              void apiFetch<PlanPreview>(
                `/api/releases/${release.id}/plan-preview?${params.toString()}`,
              )
                .then((result) => setPreview(result))
                .catch((reason: unknown) => {
                  setPreviewError(reason instanceof Error ? reason.message : "无法预览");
                })
                .finally(() => setPreviewing(false));
              return;
            }
            if (mode === "edit") {
              update.mutate(
                {
                  id: release.id,
                  release_date: date || null,
                  notes_md: notes,
                  token: preview.token,
                },
                {
                  onSuccess: (result) => {
                    onClose();
                    navigate("/versions/" + result.id, {
                      replace: result.id === release.id,
                      state: { planNotice: planSavedMessage(preview, result.name) },
                    });
                  },
                },
              );
              return;
            }
            split.mutate(
              {
                id: release.id,
                release_date: date,
                requirement_ids: selected,
                token: preview.token,
              },
              {
                onSuccess: (result) => {
                  onClose();
                  navigate("/versions/" + result.id, {
                    state: { planNotice: planSavedMessage(preview, result.name) },
                  });
                },
              },
            );
          }}
        >
          {preview ? (
            <div className="release-preview">
              <h3>
                {preview.merged
                  ? "合并到已有版本"
                  : mode === "split"
                    ? "排期变更预览"
                    : "编号变更预览"}
              </h3>
              <p>{preview.summary}</p>
              {preview.name ? (
                <p>
                  {date || "日期待定"} · <strong>{batchName(preview.name)}</strong>
                </p>
              ) : null}
              {preview.merged ? null : <ReleaseChangeList changes={preview.changes} />}
              <small>
                {preview.merged
                  ? "确认后只保留目标日期上的一个版本；需求与 Workspace 绑定不变。"
                  : "仅保存上面的计划及编号变化，需求和 Workspace 的稳定关联保持不变。"}
              </small>
            </div>
          ) : (
            <>
              <div className="release-form-grid">
                <label>
                  计划发布日期
                  <ReleaseDateField
                    value={date}
                    disabled={busy}
                    plan={
                      mode === "edit"
                        ? { moveFrom: release.release_date || "" }
                        : { allowExistingActive: true }
                    }
                    onChange={(next) => {
                      setDate(next);
                      setPreview(null);
                    }}
                  />
                  <small>一天只安排一个版本；日期留空则暂不编号。</small>
                </label>
              </div>
              {mode === "edit" ? (
                <label>
                  计划说明
                  <textarea
                    aria-label="版本说明"
                    value={notes}
                    disabled={busy}
                    placeholder="本次发布的目标或注意事项"
                    onChange={(event) => {
                      setNotes(event.target.value);
                      setPreview(null);
                    }}
                  />
                </label>
              ) : (
                <fieldset className="release-pick" disabled={busy}>
                  <legend>需要调整排期的需求 · {selected.length}</legend>
                  {requirements.map((requirement) => (
                    <label key={requirement.id}>
                      <input
                        type="checkbox"
                        checked={selected.includes(requirement.id)}
                        onChange={(event) => {
                          setPreview(null);
                          setSelected((current) =>
                            event.target.checked
                              ? [...current, requirement.id]
                              : current.filter((id) => id !== requirement.id),
                          );
                        }}
                      />
                      <span title={requirement.title}>
                        <small>{requirement.key}</small>
                        <strong>{requirement.title}</strong>
                      </span>
                    </label>
                  ))}
                </fieldset>
              )}
            </>
          )}
          {previewError ? <p role="alert">{previewError}</p> : null}
          {error ? <p role="alert">{error instanceof Error ? error.message : "保存失败"}</p> : null}
          <div className="dialog-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => (preview ? setPreview(null) : onClose())}
            >
              {preview ? "返回调整" : "取消"}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={busy || (mode === "split" && selected.length === 0)}
            >
              {busy ? "处理中…" : preview ? "确认保存" : "预览变更"}
            </button>
          </div>
        </form>
      </div>
    </ModalPortal>
  );
}
