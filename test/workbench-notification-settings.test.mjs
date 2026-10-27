import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildServer } from "./helpers/server.mjs";

const WECOM =
  "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=628024a9-7af4-4c66-b75e-1d89bdd4ee6a";

async function withApp(run) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-notify-"));
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    await run(app, app.workbench.contexts.current().db);
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

const patch = (app, purpose, body) =>
  app.inject({ method: "PATCH", url: "/api/settings/notifications/" + purpose, payload: body });

test("a webhook is saved without any OS credential store and read back in full", async () => {
  await withApp(async (app, db) => {
    const saved = await patch(app, "review", { platform: "wecom", webhook: WECOM });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().review.configured, true);
    assert.equal(saved.json().review.webhook, WECOM);

    const read = (await app.inject({ method: "GET", url: "/api/settings/notifications" })).json();
    assert.equal(read.review.webhook, WECOM, "the settings page can show the full webhook");
    assert.equal(read.review.credentialStorage, "workbench-database");

    // Stored as the value itself, so no keychain is involved and a backup stays usable.
    const row = db
      .prepare("SELECT value_json FROM application_settings WHERE key='notifications'")
      .get();
    assert.equal(JSON.parse(row.value_json).review.webhookRef, WECOM);
  });
});

test("a feishu signing secret is stored and returned like the webhook", async () => {
  await withApp(async (app) => {
    const saved = await patch(app, "review", {
      platform: "feishu",
      webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef01-2345-6789-abcd-ef0123456789",
      secret: "signing-secret",
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const read = (await app.inject({ method: "GET", url: "/api/settings/notifications" })).json();
    assert.equal(read.review.hasSecret, true);
    assert.equal(read.review.secret, "signing-secret");
  });
});

test("saving an unchanged webhook keeps the stored value", async () => {
  await withApp(async (app) => {
    await patch(app, "review", { platform: "wecom", webhook: WECOM });
    // The page re-submits the shown value when the user only changed the platform list.
    const again = await patch(app, "review", { platform: "wecom", webhook: WECOM });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().review.webhook, WECOM);
  });
});

test("an invalid webhook reports the actual reason", async () => {
  await withApp(async (app) => {
    const response = await patch(app, "review", {
      platform: "wecom",
      webhook: "https://example.com/not-wecom",
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /官方群机器人 Webhook/);
  });
});

test("a channel saved before sign-in stays visible and keepable", async () => {
  await withApp(async (app, db) => {
    // A workbench carried over from an earlier release keeps channels in the shared config.
    db.prepare(
      "INSERT INTO application_settings(key, value_json, updated_at) VALUES ('notifications', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
    ).run(
      JSON.stringify({ review: { platform: "wecom", webhookRef: WECOM, secretRef: "" } }),
      new Date().toISOString(),
    );
    const read = (await app.inject({ method: "GET", url: "/api/settings/notifications" })).json();
    assert.equal(read.review.configured, true);
    assert.equal(read.review.webhook, WECOM);
  });
});

test("clearing removes the stored webhook", async () => {
  await withApp(async (app) => {
    await patch(app, "review", { platform: "wecom", webhook: WECOM });
    const cleared = await patch(app, "review", { platform: "wecom", clear: true });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json().review.configured, false);
    assert.equal(cleared.json().review.webhook, "");
  });
});

test("a channel kept per account before the change is folded into the shared config", async () => {
  await withApp(async (app, db) => {
    // Older databases stored channels under each user; the second account saw nothing.
    db.prepare(
      "INSERT INTO users(id, username, password_hash, created_at) VALUES ('u1','first','x',?)",
    ).run(new Date().toISOString());
    db.prepare(
      "INSERT INTO user_settings(user_id, key, value_json, updated_at) VALUES ('u1','notifications',?,?)",
    ).run(
      JSON.stringify({ review: { platform: "wecom", webhookRef: WECOM, secretRef: "" } }),
      new Date().toISOString(),
    );
    // An existing shared record keeps start-up from consulting the developer's legacy file.
    db.prepare(
      "INSERT INTO application_settings(key, value_json, updated_at) VALUES ('notifications','{}',?) ON CONFLICT(key) DO UPDATE SET value_json='{}'",
    ).run(new Date().toISOString());

    await app.close();
    const reopened = await buildServer({
      parent: path.dirname(path.dirname(db.name)),
      projectRoot: process.cwd(),
      settingsFile: path.join(path.dirname(path.dirname(db.name)), "settings.json"),
      auth: false,
      watch: false,
    });
    try {
      const read = (
        await reopened.inject({ method: "GET", url: "/api/settings/notifications" })
      ).json();
      assert.equal(read.review.configured, true);
      assert.equal(read.review.webhook, WECOM);
      const left = reopened.workbench.contexts
        .current()
        .db.prepare("SELECT COUNT(*) AS n FROM user_settings WHERE key='notifications'")
        .get();
      assert.equal(left.n, 0, "the per-account copy is removed once folded");
    } finally {
      await reopened.close();
    }
  });
});
