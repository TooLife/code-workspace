import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildServer } from "./server.mjs";
import { ASSISTANT_PORT } from "@code-workspace/contracts";
import { StateStore, scopeKey } from "../../apps/assistant/src/state.ts";
import { buildAssistant } from "../../apps/assistant/src/server.ts";
import { signMessage, verifyMessage } from "../../packages/runtime/src/assistant/tokens.ts";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
export async function assistantFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-assistant-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const centerRoot = path.join(directory, "center");
  fs.mkdirSync(centerRoot);
  const center = await buildServer({
    parent: centerRoot,
    projectRoot: process.cwd(),
    watch: false,
  });
  const origin = await center.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => center.close());
  let cookie;
  const central = async (method, url, payload, extra = {}) => {
    const response = await fetch(origin + "/api" + url, {
      method,
      headers: {
        ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        Origin: origin,
        ...(cookie ? { Cookie: cookie } : {}),
        ...extra,
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    return { response, body: await response.json() };
  };
  const account = await central("POST", "/auth/setup", {
    username: "tester",
    password: "test-password-123",
  });
  assert.equal(account.response.status, 200);
  cookie = account.response.headers.get("set-cookie").split(";")[0];
  const keys = (await central("GET", "/assistant/identity")).body;
  const store = new StateStore(path.join(directory, "assistant"));
  store.state.root = path.join(directory, "local");
  fs.mkdirSync(store.state.root);
  store.state.workbenches[origin] = keys;
  store.save();
  const { app, jobs } = await buildAssistant(store);
  t.after(() => app.close());
  const host = `127.0.0.1:${ASSISTANT_PORT}`;
  const browserId = "browser-test";
  let binding;
  const local = async (method, url, payload, overrides = {}) => {
    const { body } = await central("POST", "/assistant/grants", {
      browserId,
      deviceId: store.state.identity.id,
      ...(binding ? { bindingId: binding.bindingId } : {}),
    });
    const response = await app.inject({
      method,
      url: "/v1" + url,
      payload,
      headers: {
        host,
        origin,
        authorization: "Bearer " + body.token,
        ...(binding ? { "x-cwm-binding": binding.secret } : {}),
        ...overrides,
      },
    });
    return { response, body: response.json() };
  };
  async function pair() {
    const code = store.pairingCode();
    const { body } = await central("POST", "/assistant/grants", {
      browserId,
      deviceId: store.state.identity.id,
    });
    const paired = await app.inject({
      method: "POST",
      url: "/v1/pairings",
      headers: { host, origin },
      payload: { token: body.token, code },
    });
    assert.equal(paired.statusCode, 200, paired.body);
    binding = paired.json();
    const registered = await central("POST", "/devices", binding);
    assert.equal(registered.response.status, 200, JSON.stringify(registered.body));
    return binding;
  }
  return {
    directory,
    centerRoot,
    center,
    central,
    store,
    app,
    jobs,
    origin,
    host,
    browserId,
    local,
    pair,
    keys,
    account: account.body,
  };
}
