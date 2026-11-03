import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildServer } from "./helpers/server.mjs";
import { createVersion } from "./helpers/releases.mjs";

const WECOM =
  "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=628024a9-7af4-4c66-b75e-1d89bdd4ee6a";

async function withApp(run) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-push-notify-"));
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    await run(app);
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

async function seed(app) {
  const requirement = (
    await app.inject({
      method: "POST",
      url: "/api/requirements",
      payload: { key: "#33019", title: "交易平台-新产品准入" },
    })
  ).json();
  return createVersion(app, { releaseDate: "2026-11-26", requirementIds: [requirement.id] });
}

async function configureChannel(app) {
  await app.inject({
    method: "PATCH",
    url: "/api/settings/notifications/plan",
    payload: { platform: "wecom", webhook: WECOM },
  });
}

test("sending a push plan needs a configured channel and a matching preview", async () => {
  await withApp(async (app) => {
    const version = await seed(app);
    const withoutChannel = await app.inject({
      method: "GET",
      url: `/api/versions/${version.id}/push-plan/notification-preview`,
    });
    assert.equal(withoutChannel.statusCode, 409, withoutChannel.body);
    assert.match(withoutChannel.json().error, /版本计划 Webhook/);

    await configureChannel(app);
    const preview = await app.inject({
      method: "GET",
      url: `/api/versions/${version.id}/push-plan/notification-preview`,
    });
    assert.equal(preview.statusCode, 200, preview.body);
    const draft = preview.json();
    assert.match(draft.content, /## 仓库/);
    assert.match(draft.content, /【#33019】交易平台-新产品准入/);
    assert.equal(draft.platform, "wecom");

    // Neither a stale token nor a different body may slip through unannounced.
    const mismatched = await app.inject({
      method: "POST",
      url: `/api/versions/${version.id}/push-plan/notify`,
      payload: { token: "wrong", content: "another text" },
    });
    assert.equal(mismatched.statusCode, 409, mismatched.body);
    assert.match(mismatched.json().error, /重新预览/);
  });
});

test("an edited push plan is sent as edited and recorded", async (t) => {
  // The platform is never contacted: the test asserts on what would be posted, and a real
  // webhook would put a message in the group.
  const posted = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
  });
  await withApp(async (app) => {
    const version = await seed(app);
    await configureChannel(app);
    const draft = (
      await app.inject({
        method: "GET",
        url: `/api/versions/${version.id}/push-plan/notification-preview`,
      })
    ).json();
    // The dialog edits before sending, so the token no longer matches the body; that is allowed
    // because the caller passes the exact text it wants sent.
    const edited = draft.content + "\n补充：上线前回归下单链路。\n";
    const sent = await app.inject({
      method: "POST",
      url: `/api/versions/${version.id}/push-plan/notify`,
      payload: { token: draft.token, content: edited },
    });
    assert.equal(sent.statusCode, 200, sent.body);
    assert.equal(sent.json().state, "sent");
    assert.equal(posted.length, 1);
    assert.equal(posted[0].text.content, edited);

    const history = (
      await app.inject({ method: "GET", url: `/api/versions/${version.id}/push-plan/deliveries` })
    ).json();
    assert.equal(history.length, 1);
    assert.equal(history[0].content, edited);

    // The same text twice is a repeat send, which needs an explicit confirmation.
    const again = await app.inject({
      method: "POST",
      url: `/api/versions/${version.id}/push-plan/notify`,
      payload: { token: draft.token, content: edited },
    });
    assert.equal(again.statusCode, 409, again.body);
    assert.match(again.json().error, /确认重复发送/);
  });
});
