import assert from "node:assert/strict";
import test from "node:test";
import { shouldAutoStart } from "../apps/assistant/scripts/postinstall.mjs";

/**
 * The install hook spawns a daemon. These guard the cases where that would be a surprise:
 * a repository install, a workspace install, and a platform it cannot serve.
 */
const prefix = "/usr/local";
const root = "/usr/local/lib/node_modules/cwm-assistant";
const global = { npm_config_global: "true", npm_config_prefix: prefix };

test("starts only for a global install on macOS and Windows", () => {
  assert.equal(shouldAutoStart(global, "darwin", root), true);
  assert.equal(shouldAutoStart(global, "win32", root), true);
});

test("does nothing for a local, workspace or pack install", () => {
  assert.equal(shouldAutoStart({ npm_config_prefix: prefix }, "darwin", root), false);
  assert.equal(shouldAutoStart({ npm_config_global: "true" }, "darwin", root), false);
});

test("does nothing when the package is not under the global prefix", () => {
  const local = "/Users/someone/code/code-workspace-manager/apps/assistant";
  assert.equal(shouldAutoStart(global, "darwin", local), false);
  // A sibling path that merely shares a prefix must not pass either.
  assert.equal(shouldAutoStart(global, "darwin", prefix + "-other/cwm-assistant"), false);
});

test("does nothing on a platform without a login item", () => {
  assert.equal(shouldAutoStart(global, "linux", root), false);
  assert.equal(shouldAutoStart(global, "freebsd", root), false);
});
