const releaseHolidays = new Set([
  "2026-01-01",
  "2026-01-02",
  "2026-01-03",
  "2026-02-15",
  "2026-02-16",
  "2026-02-17",
  "2026-02-18",
  "2026-02-19",
  "2026-02-20",
  "2026-02-21",
  "2026-02-22",
  "2026-02-23",
  "2026-04-04",
  "2026-04-05",
  "2026-04-06",
  "2026-05-01",
  "2026-05-02",
  "2026-05-03",
  "2026-05-04",
  "2026-05-05",
  "2026-06-19",
  "2026-06-20",
  "2026-06-21",
  "2026-09-25",
  "2026-09-26",
  "2026-09-27",
  "2026-10-01",
  "2026-10-02",
  "2026-10-03",
  "2026-10-04",
  "2026-10-05",
  "2026-10-06",
  "2026-10-07",
]);

export function daysUntilRelease(date?: string | null) {
  if (!date) return "日期待定";
  const [year, month, day] = date.split("-").map(Number);
  if (!year || !month || !day) return "日期待定";
  const today = new Date();
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const target = Date.UTC(year, month - 1, day);
  if (target === start) return "今天发布";
  const from = Math.min(start, target);
  const to = Math.max(start, target);
  let days = 0;
  for (let time = from + 86400000; time <= to; time += 86400000) {
    const point = new Date(time);
    const key =
      point.getUTCFullYear() +
      "-" +
      String(point.getUTCMonth() + 1).padStart(2, "0") +
      "-" +
      String(point.getUTCDate()).padStart(2, "0");
    if (!releaseHolidays.has(key)) days += 1;
  }
  return (target > start ? "还有 " : "已过 ") + days + " 天";
}

export function batchName(name?: string) {
  return !name || name.startsWith("待定") ? "未编号" : name;
}

export function releaseDisplayName(
  release: { name?: string | null; release_date?: string | null },
  numberingEnabled = true,
) {
  if (!numberingEnabled) return release.release_date || "日期待定";
  return batchName(release.name || undefined);
}

export function nextReleaseName(name: string) {
  const match = /^V?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/i.exec(name);
  if (!match) return "";
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return `V${major}.${minor + (patch === 99 ? 1 : 0)}.${patch === 99 ? 0 : patch + 1}`;
}

export function isoDay(date = new Date()) {
  return (
    date.getFullYear() +
    "-" +
    String(date.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(date.getDate()).padStart(2, "0")
  );
}

export function shiftMonth(month: string, delta: number) {
  const [year, index] = month.split("-").map(Number);
  const next = new Date(year, index - 1 + delta, 1);
  return next.getFullYear() + "-" + String(next.getMonth() + 1).padStart(2, "0");
}

export function monthDays(month: string) {
  const [year, index] = month.split("-").map(Number);
  const lead = (new Date(year, index - 1, 1).getDay() + 6) % 7;
  const count = new Date(year, index, 0).getDate();
  const cells: Array<string | ""> = Array.from({ length: lead }, () => "");
  for (let day = 1; day <= count; day += 1) {
    cells.push(year + "-" + String(index).padStart(2, "0") + "-" + String(day).padStart(2, "0"));
  }
  while (cells.length % 7) cells.push("");
  return cells;
}

export type ReleaseShift = { kind: "new" | "changed" | "removed"; from: string; to: string };

export function releaseShifts(
  slots: Array<{ date: string; name: string }>,
  latest: string,
  reserved: Set<string>,
  taken: Set<string>,
  selected: string,
  moveFrom?: string,
) {
  const result = new Map<string, ReleaseShift>();
  if (!selected || !latest) return result;
  const moving = Boolean(moveFrom && moveFrom !== selected);
  const rows = slots
    .filter((slot) => !(moving && slot.date === moveFrom))
    .map((slot) => ({ date: slot.date, name: slot.name }));
  const occupied =
    rows.some((slot) => slot.date === selected) || (taken.has(selected) && selected !== moveFrom);
  if (!occupied) rows.push({ date: selected, name: "" });
  rows.sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : 0));
  let current = latest;
  const assigned = new Map<string, string>();
  for (const row of rows) {
    current = nextReleaseName(current);
    while (current && reserved.has(current)) current = nextReleaseName(current);
    if (current) assigned.set(row.date, current);
  }
  for (const slot of slots) {
    if (moving && slot.date === moveFrom && !assigned.has(slot.date)) {
      result.set(slot.date, { kind: "removed", from: slot.name, to: "" });
      continue;
    }
    const to = assigned.get(slot.date);
    if (to && to !== slot.name) result.set(slot.date, { kind: "changed", from: slot.name, to });
  }
  if (!occupied && assigned.get(selected)) {
    result.set(selected, { kind: "new", from: "", to: assigned.get(selected) || "" });
  }
  return result;
}

export function auditLabel(result?: string) {
  if (!result) return "";
  if (result === "PASS") return "审查通过";
  if (result === "STALE") return "需重新审查";
  return "审查未通过";
}
