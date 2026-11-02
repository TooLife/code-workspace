import assert from "node:assert/strict";
import test from "node:test";
import { assistantFixture } from "./helpers/full-assistant.mjs";

test("assistant AI settings stay on this machine and never return the key", async (t) => {
  const f = await assistantFixture(t);
  await f.pair();
  const empty = await f.local("GET", "/ai/settings");
  assert.equal(empty.response.statusCode, 200, JSON.stringify(empty.body));
  assert.equal(empty.body.configured, false);

  const saved = await f.local("PATCH", "/ai/settings", {
    baseUrl: "https://gateway.example.com/v1",
    model: "demo-model",
    apiKey: "sk-test",
  });
  assert.equal(saved.response.statusCode, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.configured, true);
  assert.equal(saved.body.model, "demo-model");
  assert.equal(saved.body.apiKey, undefined, "the key is never echoed back");
  assert.equal(saved.body.hasApiKey, true);
  assert.equal(f.store.state.ai.apiKey, "sk-test");

  // Pointing the saved key at a different host has to be an explicit choice.
  const moved = await f.local("PATCH", "/ai/settings", { baseUrl: "https://other.example.com/v1" });
  assert.equal(moved.response.statusCode, 400, JSON.stringify(moved.body));
  const rekeyed = await f.local("PATCH", "/ai/settings", {
    baseUrl: "https://other.example.com/v1",
    apiKey: "sk-other",
  });
  assert.equal(rekeyed.response.statusCode, 200, JSON.stringify(rekeyed.body));
  assert.equal(f.store.state.ai.apiKey, "sk-other");
});

test("a plain-HTTP gateway address is rejected", async (t) => {
  const f = await assistantFixture(t);
  await f.pair();
  const rejected = await f.local("PATCH", "/ai/settings", {
    baseUrl: "http://gateway.example.com",
    model: "demo",
    apiKey: "sk",
  });
  assert.equal(rejected.response.statusCode, 400, JSON.stringify(rejected.body));
  assert.equal(f.store.state.ai, undefined);
});

test("generating a plan without a configured model fails loudly", async (t) => {
  const f = await assistantFixture(t);
  await f.pair();
  const result = await f.local("POST", "/ai/push-plan", {
    projectName: "中台",
    versionName: "V1.9.18",
    versionType: "小版本",
    releaseDate: null,
    requirements: [],
    repositories: [],
  });
  assert.equal(result.response.statusCode, 400, JSON.stringify(result.body));
  assert.match(result.body.error, /AI 模型/);
});
