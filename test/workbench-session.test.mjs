import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-session-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return {
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    watch: false,
  };
}

test("opening the page no longer creates a session without an account", async (t) => {
  const app = await buildServer(fixture(t));
  t.after(() => app.close());
  const denied = await app.inject({ url: "/api/settings" });
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.json().code, "LOGIN_REQUIRED");
  const session = await app.inject({
    method: "POST",
    url: "/api/session",
    headers: { host: "127.0.0.1:46321", origin: "http://127.0.0.1:46321" },
    payload: {},
  });
  assert.equal(session.statusCode, 401);
});
