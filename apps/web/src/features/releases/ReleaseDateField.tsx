import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../shared/api/client";
import {
  isoDay,
  monthDays,
  releaseShifts,
  shiftMonth,
  type ReleaseShift,
} from "./release-calendar.ts";
import { batchName } from "./release-labels.ts";
import { ScheduleCalendar } from "./ScheduleCalendar.tsx";
import { type Batch, type Numbering } from "./types.ts";
export function keepDatePanel(event: { target: EventTarget | null; preventDefault: () => void }) {
  if (event.target instanceof Element && event.target.closest(".release-date-panel"))
    event.preventDefault();
}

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
  plan?: { moveFrom?: string };
}) {
  const versions = useQuery({ queryKey: ["versions"], queryFn: () => api<Batch[]>("/versions") });
  const archives = useQuery({
    queryKey: ["archives"],
    queryFn: () => api<{ versions: Batch[] }>("/archives"),
  });
  const numbering = useQuery({
    queryKey: ["version-numbering"],
    queryFn: () => api<Numbering>("/settings/version-numbering"),
    enabled: Boolean(plan),
  });
  const scheduled = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of archives.data?.versions || [])
      if (row.releaseDate) map.set(row.releaseDate, batchName(row.name));
    for (const row of versions.data || [])
      if (row.releaseDate) map.set(row.releaseDate, batchName(row.name));
    return map;
  }, [archives.data, versions.data]);
  const archivedDates = useMemo(() => {
    const set = new Set<string>();
    for (const row of archives.data?.versions || []) if (row.releaseDate) set.add(row.releaseDate);
    return set;
  }, [archives.data]);
  const forecast = useMemo(() => {
    if (!plan || !value || value < isoDay() || archivedDates.has(value) || !numbering.data?.latest)
      return new Map<string, ReleaseShift>();
    const reserved = new Set<string>(),
      taken = new Set<string>(),
      slots: Array<{ date: string; name: string }> = [];
    for (const row of archives.data?.versions || []) {
      if (row.name) reserved.add(row.name);
      if (row.releaseDate) taken.add(row.releaseDate);
    }
    for (const row of versions.data || []) {
      if (row.publishedAt || row.archivedAt) {
        if (row.name) reserved.add(row.name);
        if (row.releaseDate) taken.add(row.releaseDate);
        continue;
      }
      if (row.releaseDate) slots.push({ date: row.releaseDate, name: batchName(row.name) });
    }
    return releaseShifts(
      slots,
      numbering.data.latest,
      reserved,
      taken,
      value,
      plan.moveFrom || undefined,
    );
  }, [archives.data, numbering.data, plan, value, versions.data]);
  const [expanded, setExpanded] = useState(false),
    [month, setMonth] = useState(() => (value || isoDay()).slice(0, 7)),
    [hover, setHover] = useState(""),
    [box, setBox] = useState({ top: 0, left: 0, width: 360 }),
    root = useRef<HTMLDivElement>(null),
    panel = useRef<HTMLDivElement>(null);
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
  const focus = hover || value,
    focusShift = focus ? forecast.get(focus) : undefined,
    focusName =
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
              const shift = forecast.get(day),
                locked = Boolean(plan) && (day < isoDay() || archivedDates.has(day)),
                caption =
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
                  {caption && <small>{caption}</small>}
                </button>
              );
            })}
          </div>
          <div className="release-date-foot">
            <span>
              {focus ||
                (versions.isLoading || archives.isLoading
                  ? "正在加载已排期日期…"
                  : "悬停日期查看版本号")}
            </span>
            <strong className={focusShift?.kind === "changed" ? "is-shift" : undefined}>
              {focusName || (focus ? "未排期" : "")}
            </strong>
            {value && (
              <button
                type="button"
                onClick={() => {
                  onChange("");
                  setHover("");
                }}
              >
                清除
              </button>
            )}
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
        <ScheduleCalendar />
      </button>
      {popup}
    </div>
  );
}
