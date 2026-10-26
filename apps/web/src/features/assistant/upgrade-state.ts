export interface AssistantUpgradeStatus {
  version: string;
  latest: string;
  available: boolean;
  upgradeable: boolean;
  reason: string;
  error: string;
  busy: boolean;
  previous?: {
    target: string;
    state: "running" | "ok" | "failed";
    error?: string;
    startedAt?: string;
    finishedAt?: string;
  };
}

/** The upgrade this page started, so its own attempt is distinguishable from an older record. */
export interface UpgradeAttempt {
  target: string;
  startedAt: number;
}

/** Past this an attempt is abandoned: the install was killed, or npm left the daemon down. */
const STALE_MS = 5 * 60_000;

function at(value: unknown): number {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * The upgrade still in flight, or "" when nothing is pending.
 *
 * Watching the connection cannot answer this: the old build answers the very first heartbeat after
 * npm has already replaced it, so the page reads "已连接" throughout an upgrade that is still
 * running, and again once it is over. A panel that waits for a disconnect/reconnect pair therefore
 * keeps saying "正在升级…" next to an already-updated version badge. What actually moves is the
 * version the assistant reports, so that is what settles the panel.
 *
 * `reported` gathers every running version the page knows about: /upgrade is re-polled during an
 * upgrade, the heartbeat's capabilities are 30 seconds behind, and either reaching the target means
 * the install landed.
 */
export function pendingUpgrade(
  attempt: UpgradeAttempt | undefined,
  status: AssistantUpgradeStatus | undefined,
  reported: readonly string[],
  now = Date.now(),
): string {
  const previous = status?.previous;
  // A reload mid-upgrade has no attempt of its own; the record upgrade.mjs left on disk does, but
  // only while it is recent, or an install killed long ago would keep this waiting.
  const recorded =
    previous?.state === "running" && now - at(previous.startedAt) < STALE_MS ? previous.target : "";
  const target = attempt?.target || recorded;
  if (!target) return "";
  if (reported.includes(target)) return "";
  if (!attempt) return target;
  // upgrade.mjs records the outcome: "ok" after a successful install, "failed" after putting the
  // old build back. Only an outcome that came after this page asked settles the panel; an older one
  // belongs to an earlier attempt the user is retrying.
  if (previous?.target === target && previous.state !== "running") {
    if (at(previous.finishedAt ?? previous.startedAt) >= attempt.startedAt) return "";
  }
  if (now - attempt.startedAt > STALE_MS) return "";
  return target;
}
