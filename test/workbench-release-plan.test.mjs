import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildServer } from "./helpers/server.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function apply(app, body) {
  const preview = await app.inject({
    method: "POST",
    url: "/api/release-plans/preview",
    payload: body,
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const saved = await app.inject({
    method: "POST",
    url: "/api/release-plans/apply",
    payload: { ...body, token: preview.json().token },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  return saved.json();
}

test("editing a version onto an occupied date merges requirements and renumbers", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-merge-date-"));
  const settingsFile = path.join(parent, "settings.json");
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });
  t.after(() => app.close());
  const firstReq = (
    await app.inject({
      method: "POST",
      url: "/api/requirements",
      payload: { key: "REQ-A", title: "First" },
    })
  ).json();
  const secondReq = (
    await app.inject({
      method: "POST",
      url: "/api/requirements",
      payload: { key: "REQ-B", title: "Second" },
    })
  ).json();
  const earlier = await apply(app, {
    operation: "create",
    releaseDate: "2026-10-09",
    notesMd: "target notes",
    requirementIds: [firstReq.id],
  });
  const later = await apply(app, {
    operation: "create",
    releaseDate: "2026-10-10",
    notesMd: "source notes",
    requirementIds: [secondReq.id],
  });
  assert.equal(earlier.name, "V1.9.13");
  assert.equal(later.name, "V1.9.14");
  const blocked = await app.inject({
    method: "POST",
    url: "/api/release-plans/preview",
    payload: { operation: "create", releaseDate: "2026-10-09", requirementIds: [] },
  });
  assert.equal(blocked.statusCode, 409);
  assert.match(blocked.json().error, /该日期已有版本/);
  const preview = await app.inject({
    method: "POST",
    url: "/api/release-plans/preview",
    payload: {
      operation: "edit",
      id: later.id,
      releaseDate: "2026-10-09",
      notesMd: "source notes",
    },
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const result = preview.json();
  assert.equal(result.merged.requirementCount, 1);
  assert.equal(result.merged.fromId, later.id);
  assert.equal(result.merged.toId, earlier.id);
  assert.equal(result.name, "V1.9.13");
  const saved = await apply(app, {
    operation: "edit",
    id: later.id,
    releaseDate: "2026-10-09",
    notesMd: "source notes",
  });
  assert.equal(saved.id, earlier.id);
  assert.equal(saved.name, "V1.9.13");
  const target = (await app.inject({ method: "GET", url: "/api/versions/" + earlier.id })).json();
  assert.deepEqual(target.requirements.map((item) => item.key).sort(), ["REQ-A", "REQ-B"]);
  assert.match(target.notesMd, /target notes/);
  assert.match(target.notesMd, /source notes/);
  const gone = await app.inject({ method: "GET", url: "/api/versions/" + later.id });
  assert.equal(gone.statusCode, 404);
  const listed = (await app.inject({ method: "GET", url: "/api/versions" }))
    .json()
    .filter((item) => item.releaseDate);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "V1.9.13");
});
