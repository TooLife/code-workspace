import { ApiClientError, apiFetch } from "../../api/client.ts";
import { useScheduleRequirement, useVersionNumbering } from "../../api/hooks.ts";
import type { Release, Requirement } from "../../api/types.ts";
import { ModalPortal, notify, ScheduleCalendar } from "../../components/Ui.tsx";
import { releaseDisplayName } from "../versions/release-calendar.ts";
import { ReleaseDateField } from "../versions/ReleaseDateField.tsx";
import { useState } from "react";

export function ScheduleListDialog({
  requirement,
  release,
  compactTrigger = false,
  onScheduled,
}: {
  requirement: Requirement;
  release?: Release;
  compactTrigger?: boolean;
  onScheduled?: (updated: Release) => void;
}) {
  const schedule = useScheduleRequirement();
  const numbering = useVersionNumbering();
  const numberingEnabled = numbering.data?.enabled !== false;
  const releaseLabel = release ? releaseDisplayName(release, numberingEnabled) : "";
  const showReleaseVersion =
    Boolean(release?.release_date) &&
    Boolean(releaseLabel) &&
    releaseLabel !== release?.release_date;
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState("");
  const [preview, setPreview] = useState<{ summary: string; token: string } | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const label = release ? "调整发布日期：" + (release.release_date || "日期待定") : "安排发布日期";
  const busy = pending || schedule.isPending;

  function openDialog() {
    setDate("");
    setPreview(null);
    setError("");
    setOpen(true);
  }

  return (
    <>
      <button
        type="button"
        className={
          "requirement-date-trigger " +
          (release?.release_date ? "scheduled" : "unscheduled") +
          (compactTrigger ? " compact" : "")
        }
        aria-label={label}
        title={release ? "点击调整排期" : "点击选择发布日期"}
        onClick={openDialog}
      >
        <ScheduleCalendar />
        {release?.release_date ? (
          <span className="requirement-date-inline">
            <strong>{release.release_date}</strong>
            {showReleaseVersion ? <small>{releaseLabel}</small> : null}
          </span>
        ) : (
          <span className="requirement-date-inline">
            <strong>安排日期</strong>
          </span>
        )}
      </button>
      {open ? (
        <ModalPortal>
          <div className="dialog-overlay" onClick={() => !busy && setOpen(false)} />
          <div className="dialog-content requirement-date-dialog" role="dialog" aria-label={label}>
            <h2>{release ? "调整需求排期" : "需求排期"}</h2>
            <p>选择发布日期，自动归入已有版本或创建新版本。</p>
            <div className="requirement-date-subject">
              <small>{requirement.key}</small>
              <strong>{requirement.title}</strong>
              {release ? (
                <span>
                  当前排期：{release.release_date || "日期待定"}
                  {showReleaseVersion ? ` · ${releaseLabel}` : ""}
                </span>
              ) : null}
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (!date) return;
                if (!preview) {
                  setPending(true);
                  setError("");
                  void apiFetch<{ summary: string; token: string }>(
                    `/api/requirements/${requirement.id}/schedule-preview?release_date=${date}`,
                  )
                    .then(setPreview)
                    .catch((reason: unknown) => {
                      setError(reason instanceof ApiClientError ? reason.message : "无法预览");
                    })
                    .finally(() => setPending(false));
                  return;
                }
                schedule.mutate(
                  {
                    requirement_id: requirement.id,
                    release_date: date,
                    expected_release_id: release?.id ?? null,
                    token: preview.token,
                  },
                  {
                    onSuccess: (updatedRelease) => {
                      setOpen(false);
                      if (onScheduled) onScheduled(updatedRelease);
                      else notify("需求排期已更新", "success");
                    },
                  },
                );
              }}
            >
              <label>
                计划发布日期
                <ReleaseDateField
                  value={date}
                  disabled={busy}
                  plan={{ moveFrom: release?.release_date || "", allowExistingActive: true }}
                  onChange={(next) => {
                    setDate(next);
                    setPreview(null);
                  }}
                />
              </label>
              {preview ? (
                <div className="requirement-date-confirm">
                  <p>{preview.summary}</p>
                </div>
              ) : null}
              {error ? <p role="alert">{error}</p> : null}
              {schedule.error instanceof ApiClientError ? (
                <p role="alert">{schedule.error.message}</p>
              ) : null}
              <div className="dialog-actions">
                <button type="button" disabled={busy} onClick={() => setOpen(false)}>
                  取消
                </button>
                <button className="primary" disabled={busy || !date}>
                  {busy ? "处理中…" : preview ? "确认排期" : "预览排期"}
                </button>
              </div>
            </form>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}
