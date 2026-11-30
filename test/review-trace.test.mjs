import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { assistantFixture } from "./helpers/full-assistant.mjs";

test("ai trace is empty until the review writes a file", async (t) => {
  const f = await assistantFixture(t);
  await f.pair();
  const missing = await f.local("GET", "/reviews/run-trace-1/ai-trace");
  assert.equal(missing.response.statusCode, 200, JSON.stringify(missing.body));
  assert.deepEqual(missing.body.steps, []);
  const file = path.join(f.store.directory, "reviews", "run-trace-1", "ai-trace.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ seq: 1, type: "thinking", content: "看差异" }) + "\n");
  const found = await f.local("GET", "/reviews/run-trace-1/ai-trace");
  assert.equal(found.response.statusCode, 200);
  assert.equal(found.body.steps[0].content, "看差异");
});
