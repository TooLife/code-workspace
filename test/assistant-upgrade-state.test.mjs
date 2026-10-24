import assert from "node:assert/strict";
import test from "node:test";
import { pendingUpgrade } from "../apps/web/src/features/assistant/upgrade-state.ts";

const now = Date.parse("2026-10-24T00:00:00.000Z");
/** @type {import("../apps/web/src/features/assistant/upgrade-state.ts").UpgradeAttempt} */
const attempt = { target: "0.3.8", startedAt: now - 5_000 };
/** @type {(over?: object) => import("../apps/web/src/features/assistant/upgrade-state.ts").AssistantUpgradeStatus} */
const status = (over = {}) => ({
  version: "0.3.7",
  latest: "0.3.8",
  available: true,
  upgradeable: true,
  reason: "",
  error: "",
  busy: false,
  ...over,
});

test("an upgrade this page started stays pending until the new version answers", () => {
  // The old build answers the first heartbeat after npm replaced it, so the page can read
  // "connected" for the whole install; the version is what has to settle the panel.
  assert.equal(pendingUpgrade(attempt, status(), ["0.3.7"], now), "0.3.8");
  // The panel passes what /upgrade reports alongside the heartbeat's capabilities: either reaching
  // the target is enough, and the older of the two must not hold the panel back.
  assert.equal(pendingUpgrade(attempt, status(), ["0.3.8", "0.3.7"], now), "");
  assert.equal(pendingUpgrade(attempt, status(), ["0.3.8"], now), "");
});

test("a reload mid-upgrade picks the attempt up from the record on disk", () => {
  const running = status({
    previous: {
      target: "0.3.8",
      state: "running",
      startedAt: new Date(now - 20_000).toISOString(),
    },
  });
  assert.equal(pendingUpgrade(undefined, running, ["0.3.7"], now), "0.3.8");
  // An install killed long ago must not keep the page waiting forever.
  const stale = status({
    previous: {
      target: "0.3.8",
      state: "running",
      startedAt: new Date(now - 900_000).toISOString(),
    },
  });
  assert.equal(pendingUpgrade(undefined, stale, ["0.3.7"], now), "");
});

test("an outcome recorded after the click settles it; an older failure does not", () => {
  const failed = (at) =>
    status({
      previous: {
        target: "0.3.8",
        state: "failed",
        error: "ETARGET",
        startedAt: new Date(at).toISOString(),
        finishedAt: new Date(at + 3_000).toISOString(),
      },
    });
  // The failure the user is looking at predates their retry, which is still running.
  assert.equal(pendingUpgrade(attempt, failed(now - 60_000), ["0.3.7"], now), "0.3.8");
  // A failure recorded after the retry is this attempt's result: stop saying "正在升级…".
  assert.equal(pendingUpgrade(attempt, failed(now - 1_000), ["0.3.7"], now), "");
});

test("nothing is pending without a click or a running record", () => {
  assert.equal(pendingUpgrade(undefined, status(), ["0.3.7"], now), "");
  assert.equal(pendingUpgrade(attempt, status(), ["0.3.7"], now + 900_000), "");
});
