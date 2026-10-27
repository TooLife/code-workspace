import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-account-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return {
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    watch: false,
  };
}
const page = { host: "127.0.0.1:46321", origin: "http://127.0.0.1:46321" };
const call = (app, method, url, payload, cookie) =>
  app.inject({ method, url, payload, headers: cookie ? { ...page, cookie } : page });

test("HTTPS workbench sessions require secure cookies while local HTTP remains usable", async (t) => {
  for (const origin of ["https://workbench.example", "http://127.0.0.1:46321"]) {
    const app = await buildServer({ ...fixture(t), publicOrigin: origin });
    t.after(() => app.close());
    const headers = { host: new URL(origin).host, origin };
    for (const url of ["/api/auth/setup", "/api/auth/login"]) {
      const response = await app.inject({
        method: "POST",
        url,
        headers,
        payload: { username: "cookie-test", password: "test-password-123" },
      });
      assert.equal(response.statusCode, 200, response.body);
      const cookie = response.headers["set-cookie"];
      assert.equal(/; Secure(?:;|$)/i.test(cookie), origin.startsWith("https:"));
      assert.match(cookie, /; HttpOnly/i);
      assert.match(cookie, /; SameSite=Strict/i);
    }
  }
});

test("first account, invite registration, per-user settings and workspace creator", async (t) => {
  const app = await buildServer(fixture(t));
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/api/settings" })).json().code, "LOGIN_REQUIRED");
  assert.equal(
    (
      await call(app, "POST", "/api/auth/register", {
        username: "bob",
        password: "password1",
        code: "NONE",
      })
    ).statusCode,
    409,
  );

  const setup = await call(app, "POST", "/api/auth/setup", {
    username: "ada",
    password: "password1",
  });
  assert.equal(setup.statusCode, 200, setup.body);
  const ada = setup.headers["set-cookie"].split(";")[0];
  assert.equal((await call(app, "GET", "/api/settings", undefined, ada)).json().parentFolder, "");
  const saved = await call(
    app,
    "PATCH",
    "/api/settings",
    { parentFolder: fixtureParent(app), workspaceSources: [], tools: { cursor: "cursor" } },
    ada,
  );
  assert.equal(saved.statusCode, 409, saved.body);
  assert.equal(saved.json().code, "ASSISTANT_REQUIRED");

  const invite = await call(app, "POST", "/api/auth/invites", {}, ada);
  assert.equal(invite.statusCode, 200, invite.body);
  const listed = await call(app, "GET", "/api/auth/invites", undefined, ada);
  assert.equal(listed.json()[0].code, invite.json().code);
  assert.equal(listed.json()[0].usedAt, null);

  const again = await call(app, "POST", "/api/auth/setup", {
    username: "other",
    password: "password1",
  });
  assert.equal(again.statusCode, 409);
  const missing = await call(app, "POST", "/api/auth/register", {
    username: "bea",
    password: "password2",
    code: "WRONG",
  });
  assert.equal(missing.statusCode, 400);
  const registered = await call(app, "POST", "/api/auth/register", {
    username: "bea",
    password: "password2",
    code: invite.json().code,
  });
  assert.equal(registered.statusCode, 200, registered.body);
  const bea = registered.headers["set-cookie"].split(";")[0];
  assert.equal(
    (await call(app, "GET", "/api/auth/invites", undefined, ada)).json()[0].usedBy,
    "bea",
  );
  const reused = await call(app, "POST", "/api/auth/register", {
    username: "cam",
    password: "password3",
    code: invite.json().code,
  });
  assert.equal(reused.statusCode, 400);
  const badLogin = await call(app, "POST", "/api/auth/login", {
    username: "bea",
    password: "nope",
  });
  assert.equal(badLogin.statusCode, 401);

  const beaSettings = await call(app, "GET", "/api/settings", undefined, bea);
  assert.equal(beaSettings.json().parentFolder, "");
  assert.notEqual(beaSettings.json().tools.cursor, undefined);
  // Group robots belong to the workbench: a second account sees the same configuration, so
  // switching accounts never hides a webhook that was already set up.
  const first = await call(
    app,
    "PATCH",
    "/api/settings/notifications/review",
    { platform: "feishu", clear: true },
    bea,
  );
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(
    (await call(app, "GET", "/api/settings/notifications", undefined, ada)).json().review.platform,
    "feishu",
  );
  const second = await call(
    app,
    "PATCH",
    "/api/settings/notifications/review",
    { platform: "wecom", clear: true },
    ada,
  );
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(
    (await call(app, "GET", "/api/settings/notifications", undefined, bea)).json().review.platform,
    "wecom",
  );
  for (const [method, url] of [
    ["GET", "/api/settings/ai"],
    ["PATCH", "/api/settings/ai"],
    ["POST", "/api/settings/ai/models"],
    ["POST", "/api/settings/ai/test"],
  ]) {
    const response = await call(app, method, url, method === "GET" ? undefined : {}, ada);
    assert.equal(response.statusCode, 404, `${method} ${url}: ${response.body}`);
  }

  assert.equal(
    (await call(app, "POST", "/api/workspaces", { slug: "empty-root", repositories: [] }, bea))
      .statusCode,
    400,
  );
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-user-root-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  assert.equal(
    (await call(app, "PATCH", "/api/settings", { parentFolder: folder, workspaceSources: [] }, bea))
      .statusCode,
    409,
  );

  const req = await call(
    app,
    "POST",
    "/api/requirements",
    { key: "REQ-OWNER", title: "Owner" },
    bea,
  );
  const repo = await call(
    app,
    "POST",
    "/api/repositories",
    { alias: "demo", remoteUrl: "https://example.com/demo.git" },
    bea,
  );
  const virtual = await call(
    app,
    "POST",
    "/api/requirements/" + req.json().id + "/virtual-workspace",
    { name: "owned", repositories: [{ repositoryId: repo.json().id, branch: "main" }] },
    bea,
  );
  assert.equal(virtual.statusCode, 201, virtual.body);
  const workspaces = await call(app, "GET", "/api/workspaces", undefined, bea);
  const owned = workspaces.json().find((item) => item.slug === "owned");
  assert.equal(owned.creatorName, "bea");
  const reindexed = await call(app, "GET", "/api/workspaces", undefined, bea);
  assert.equal(reindexed.json().find((item) => item.slug === "owned").creatorName, "bea");

  await call(app, "POST", "/api/auth/logout", {}, ada);
  assert.equal((await call(app, "GET", "/api/settings", undefined, ada)).statusCode, 401);
});

function fixtureParent(app) {
  return app.workbench.contexts.current().parent;
}
