import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { backupDatabase, openDatabase } from "../apps/app-server/src/infrastructure/database.ts";

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-backup-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dataDirectory = path.join(directory, ".workbench");
  fs.mkdirSync(path.join(dataDirectory, "backups"), { recursive: true });
  const db = openDatabase(dataDirectory);
  t.after(() => db.close());
  return { dataDirectory, backupDirectory: path.join(dataDirectory, "backups"), db };
}

const names = (directory) => fs.readdirSync(directory).sort();

test("rotation keeps only the newest seven daily snapshots", async (t) => {
  const { backupDirectory, dataDirectory, db } = fixture(t);
  for (let day = 1; day <= 10; day += 1) {
    const date = `2026-01-${String(day).padStart(2, "0")}`;
    fs.writeFileSync(path.join(backupDirectory, `workbench-${date}.sqlite`), "stale");
  }

  await backupDatabase(db, dataDirectory);

  const daily = names(backupDirectory).filter((name) => name.startsWith("workbench-"));
  assert.equal(daily.length, 7);
  // The seven newest survive: January 5th onward, plus today's snapshot written first.
  const today = `workbench-${new Date().toISOString().slice(0, 10)}.sqlite`;
  assert.deepEqual(
    daily.filter((name) => name !== today),
    [
      "workbench-2026-01-05.sqlite",
      "workbench-2026-01-06.sqlite",
      "workbench-2026-01-07.sqlite",
      "workbench-2026-01-08.sqlite",
      "workbench-2026-01-09.sqlite",
      "workbench-2026-01-10.sqlite",
    ],
  );
  assert.ok(fs.existsSync(path.join(backupDirectory, today)), "today's snapshot is written");
});

test("pre-change safety copies survive rotation", async (t) => {
  const { backupDirectory, dataDirectory, db } = fixture(t);
  const keep = [
    "before-migration-1793000000000.sqlite",
    "before-upgrade-2026-10-27T11-00-29.sqlite",
    "manual-1793000000000.sqlite",
  ];
  for (const name of keep) fs.writeFileSync(path.join(backupDirectory, name), "safety");
  for (let day = 1; day <= 10; day += 1) {
    const date = `2026-01-${String(day).padStart(2, "0")}`;
    fs.writeFileSync(path.join(backupDirectory, `workbench-${date}.sqlite`), "stale");
  }

  await backupDatabase(db, dataDirectory);

  const remaining = names(backupDirectory);
  for (const name of keep) assert.ok(remaining.includes(name), name + " must not be rotated away");

  const daily = remaining.filter((name) => name.startsWith("workbench-"));
  assert.equal(daily.length, 7, "daily snapshots rotate down to seven");
  for (const name of daily) assert.match(name, /^workbench-\d{4}-\d{2}-\d{2}\.sqlite$/);
  assert.ok(
    daily.includes(`workbench-${new Date().toISOString().slice(0, 10)}.sqlite`),
    "today's snapshot is written before rotation",
  );
});

test("unrelated files in the backup directory are left alone", async (t) => {
  const { backupDirectory, dataDirectory, db } = fixture(t);
  const others = [
    "workspace-abc-1793000000000.json",
    "before-shared-switch.sqlite-wal",
    "notes.md",
  ];
  for (const name of others) fs.writeFileSync(path.join(backupDirectory, name), "keep");
  for (let day = 1; day <= 9; day += 1) {
    const date = `2026-01-${String(day).padStart(2, "0")}`;
    fs.writeFileSync(path.join(backupDirectory, `workbench-${date}.sqlite`), "stale");
  }

  await backupDatabase(db, dataDirectory);

  const remaining = names(backupDirectory);
  for (const name of others) assert.ok(remaining.includes(name), name + " must be preserved");
});
