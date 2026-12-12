import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useReleases, useVersionNumbering } from "../../api/hooks.ts";
import type { Release } from "../../api/types.ts";
import {
  batchName,
  isoDay,
  monthDays,
  releaseDisplayName,
  releaseShifts,
  type ReleaseShift,
  shiftMonth,
} from "./release-calendar.ts";

export function ReleaseDateField({
  value,
  disabled,
  onChange,
  label = "计划发布日期",
  compact = false,
  plan,
}: {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  label?: string;
  compact?: boolean;
  plan?: { moveFrom?: string; allowExistingActive?: boolean };
}) {
  const releases = useReleases(100, true);
  const numbering = useVersionNumbering(plan != null);
  const rows = releases.data?.items ?? [];
  const numberingEnabled = numbering.data?.enabled !== false;
  const scheduled = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row.release_date) map.set(row.release_date, releaseDisplayName(row, numberingEnabled));
    }
    return map;
  }, [numberingEnabled, rows]);
  const archivedDates = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) {
      if (row.archived_at && row.release_date) set.add(row.release_date);
    }
    return set;
  }, [rows]);
  const activeDates = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) {
      if (!row.archived_at && row.release_date) set.add(row.release_date);
    }
    return set;
  }, [rows]);
  const forecast = useMemo(() => {
    if (
      !plan ||
      !value ||
      value < isoDay() ||
      archivedDates.has(value) ||
      !numberingEnabled ||
      !numbering.data?.latest
    ) {
      return new Map<string, ReleaseShift>();
    }
    return forecastShifts(rows, numbering.data.latest, archivedDates, value, plan.moveFrom);
  }, [archivedDates, numbering.data, numberingEnabled, plan, rows, value]);
  const [expanded, setExpanded] = useState(false);
  const [month, setMonth] = useState(() => (value || isoDay()).slice(0, 7));
  const [hover, setHover] = useState("");
  const [box, setBox] = useState({ top: 0, left: 0, width: 360 });
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  function place() {
    const rect = root.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(Math.max(rect.width, 560), window.innerWidth - 16);
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
    const below = rect.bottom + 6;
    setBox({
      top: below + 400 > window.innerHeight && rect.top > 400 ? Math.max(8, rect.top - 406) : below,
      left,
      width,
    });
  }
  useLayoutEffect(() => {
    if (expanded) place();
  }, [expanded]);
  useEffect(() => {
    if (!expanded) return;
    function close(event: MouseEvent) {
      const target = event.target as Node;
      if (root.current?.contains(target) || panel.current?.contains(target)) return;
      setExpanded(false);
    }
    document.addEventListener("mousedown", close);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [expanded]);
  const focus = hover || value;
  const focusShift = focus ? forecast.get(focus) : undefined;
  const focusName =
    focusShift?.kind === "new"
      ? focusShift.to
      : focusShift?.kind === "changed"
        ? focusShift.from + " → " + focusShift.to
        : focusShift?.kind === "removed"
          ? ""
          : focus
            ? scheduled.get(focus) || ""
            : "";
  function openPanel() {
    if (disabled) return;
    setMonth((value || isoDay()).slice(0, 7));
    setHover("");
    setExpanded(true);
  }
  const popup = expanded
    ? createPortal(
        <div
          className="release-date-panel"
          ref={panel}
          style={{ top: box.top, left: box.left, width: box.width }}
        >
          <div className="release-date-nav">
            <button
              type="button"
              aria-label="上个月"
              onClick={() => setMonth((current) => shiftMonth(current, -1))}
            >
              ‹
            </button>
            <strong>
              {month.slice(0, 4)}年{Number(month.slice(5))}月
            </strong>
            <button
              type="button"
              aria-label="下个月"
              onClick={() => setMonth((current) => shiftMonth(current, 1))}
            >
              ›
            </button>
          </div>
          <div className="release-date-week">
            {"一二三四五六日".split("").map((day) => (
              <span key={day}>{day}</span>
            ))}
          </div>
          <div className="release-date-grid" onMouseLeave={() => setHover("")}>
            {monthDays(month).map((day, index) => {
              if (!day) return <span key={"empty-" + index} />;
              const shift = forecast.get(day);
              const locked =
                Boolean(plan) &&
                (archivedDates.has(day) ||
                  (day < isoDay() && !(plan?.allowExistingActive && activeDates.has(day))));
              const caption =
                shift?.kind === "removed"
                  ? ""
                  : shift?.kind === "new"
                    ? shift.to
                    : shift?.kind === "changed"
                      ? shift.from + "→" + shift.to
                      : scheduled.get(day) || "";
              return (
                <button
                  type="button"
                  key={day}
                  className={
                    "release-date-day" +
                    (caption && shift?.kind !== "changed" && shift?.kind !== "new"
                      ? " scheduled"
                      : "") +
                    (shift?.kind === "changed" ? " shifted" : "") +
                    (day === value ? " selected" : "") +
                    (day === isoDay() ? " today" : "") +
                    (locked ? " is-past" : "")
                  }
                  title={caption || undefined}
                  aria-label={day + (caption ? " " + caption : "")}
                  aria-disabled={locked || undefined}
                  onMouseEnter={() => setHover(day)}
                  onClick={() => {
                    if (locked) return;
                    onChange(day);
                    if (!plan) setExpanded(false);
                  }}
                >
                  <b>{Number(day.slice(8))}</b>
                  {caption ? <small>{caption}</small> : null}
                </button>
              );
            })}
          </div>
          <div className="release-date-foot">
            <span>
              {focus || (releases.isLoading ? "正在加载已排期日期…" : "悬停日期查看版本号")}
            </span>
            <strong className={focusShift?.kind === "changed" ? "is-shift" : undefined}>
              {focusName || (focus ? "未排期" : "")}
            </strong>
            {value ? (
              <button
                type="button"
                onClick={() => {
                  onChange("");
                  setHover("");
                }}
              >
                清除
              </button>
            ) : null}
          </div>
        </div>,
        document.body,
      )
    : null;
  return (
    <div
      className={"release-date-field" + (compact ? " compact" : "") + (expanded ? " open" : "")}
      ref={root}
    >
      <button
        type="button"
        className={"release-date-trigger" + (value ? "" : " is-empty")}
        disabled={disabled}
        aria-expanded={expanded}
        aria-label={value ? label + " " + value : label}
        onClick={() => (expanded ? setExpanded(false) : openPanel())}
      >
        <span>
          {value
            ? value.split("-").join(compact ? "/" : " / ")
            : compact
              ? "年/月/日"
              : "年 / 月 / 日"}
        </span>
        <svg
          width="17"
          height="17"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          <rect x="4" y="5" width="16" height="16" rx="3" />
          <path d="M8 3v4m8-4v4M4 11h16m-12 5h3" />
        </svg>
      </button>
      {popup}
    </div>
  );
}

function forecastShifts(
  rows: Release[],
  latest: string,
  archivedDates: Set<string>,
  value: string,
  moveFrom?: string,
) {
  const reserved = new Set<string>();
  const taken = new Set<string>();
  const slots: Array<{ date: string; name: string }> = [];
  for (const row of rows) {
    if (row.published_at || row.archived_at) {
      if (row.name) reserved.add(row.name);
      if (row.release_date) taken.add(row.release_date);
      continue;
    }
    if (row.release_date) slots.push({ date: row.release_date, name: batchName(row.name) });
  }
  for (const date of archivedDates) taken.add(date);
  return releaseShifts(slots, latest, reserved, taken, value, moveFrom);
}
