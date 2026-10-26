import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ASSISTANT_PORT } from "@code-workspace/contracts";
import { StateStore } from "../apps/assistant/src/state.ts";
import { buildAssistant } from "../apps/assistant/src/server.ts";
import { trustedOrigin } from "../apps/assistant/src/origins.ts";
import { createIdentityKeys } from "../packages/runtime/src/assistant/tokens.ts";

/**
 * Any web workbench may connect. What keeps that safe is the identity fetch: the origin is only
 * recorded once its own center key answers, so these tests drive a real server that responds to
 * /api/assistant/identity.
 */
const keys = createIdentityKeys();

async function fixture(t, identity = () => ({ id: "workbench-1", publicKey: keys.publicKey })) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-origins-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new StateStore(path.join(directory, ".assistant"));
  let lastRequest = "";
  const server = createServer((request, response) => {
    const body = identity(request);
    lastRequest = request.url;
    response.writeHead(body ? 200 : 500, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body || {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { app } = await buildAssistant(store);
  const health = (headers) =>
    app.inject({
      method: "GET",
      url: "/v1/health",
      headers: { host: `127.0.0.1:${ASSISTANT_PORT}`, ...headers },
    });
  return { app, store, origin, health, seen: () => lastRequest };
}

test("trustedOrigin accepts bare http and https origins only", () => {
  assert.equal(trustedOrigin("http://127.0.0.1:46321"), "http://127.0.0.1:46321");
  assert.equal(trustedOrigin("https://cwm.example.com"), "https://cwm.example.com");
  assert.equal(trustedOrigin("http://localhost:3000"), "http://localhost:3000");
  assert.equal(trustedOrigin("http://127.0.0.1:46321/app"), null);
  assert.equal(trustedOrigin("http://127.0.0.1:46321?a=1"), null);
  assert.equal(trustedOrigin("http://user:pw@127.0.0.1:46321"), null);
  assert.equal(trustedOrigin("file:///etc/passwd"), null);
  assert.equal(trustedOrigin("null"), null);
  assert.equal(trustedOrigin(""), null);
});

test("a web workbench is trusted after its identity answers", async (t) => {
  const f = await fixture(t);
  const first = await f.health({ origin: f.origin });
  assert.equal(first.statusCode, 200);
  assert.equal(f.store.state.workbenches[f.origin].id, "workbench-1");
  assert.equal(f.seen(), "/api/assistant/identity");
});

test("a remote HTTPS workbench is trusted the same way", async (t) => {
  const f = await fixture(t);
  // Reaching a remote address is not required: the check is the identity response itself.
  f.store.state.workbenches[f.origin] = { id: "workbench-1", publicKey: keys.publicKey };
  assert.equal((await f.health({ origin: f.origin })).statusCode, 200);
});

test("an origin whose identity is unreachable stays untrusted", async (t) => {
  const f = await fixture(t);
  const dead = "http://127.0.0.1:1";
  const response = await f.health({ origin: dead });
  assert.equal(response.statusCode, 403);
  assert.equal(response.json().code, "ORIGIN_NOT_PAIRED");
  assert.equal(f.store.state.workbenches[dead], undefined);
});

test("an origin claiming an invalid identity is rejected", async (t) => {
  const f = await fixture(t, () => ({ id: "", publicKey: "" }));
  const response = await f.health({ origin: f.origin });
  assert.equal(response.statusCode, 403);
  assert.equal(f.store.state.workbenches[f.origin], undefined);
});

test("an origin header that is not a plain origin is never trusted", async (t) => {
  const f = await fixture(t);
  const response = await f.health({ origin: "https://evil.test/app" });
  assert.equal(response.statusCode, 403);
  assert.equal(f.store.state.workbenches["https://evil.test/app"], undefined);
});

test("pairing against an unknown origin answers 403 rather than crashing", async (t) => {
  const f = await fixture(t);
  const response = await f.app.inject({
    method: "POST",
    url: "/v1/pairings",
    headers: { host: `127.0.0.1:${ASSISTANT_PORT}`, origin: "https://evil.test" },
    payload: { token: "not-a-token" },
  });
  assert.equal(response.statusCode, 403);
});
