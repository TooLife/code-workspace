import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isGlobalInstall,
  isNewer,
  looksGlobal,
  packageRoot,
} from "../apps/assistant/src/upgrade.ts";

test("version comparison ranks by segment and treats a release as newer than its prerelease", () => {
  assert.equal(isNewer("0.3.0", "0.2.9"), true);
  assert.equal(isNewer("0.10.0", "0.9.9"), true);
  assert.equal(isNewer("0.2.10", "0.2.9"), true);
  assert.equal(isNewer("0.2.1", "0.2.1"), false);
  assert.equal(isNewer("0.2.0", "0.2.1"), false);
  assert.equal(isNewer("1.0.0", "0.99.99"), true);
  assert.equal(isNewer("1.0.0", "1.0.0-stage"), true);
  assert.equal(isNewer("1.0.0-stage", "1.0.0"), false);
});

test("packageRoot walks up from dist/main.js to the package directory", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-root-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, "dist"));
  fs.writeFileSync(path.join(directory, "package.json"), "{}");
  fs.writeFileSync(path.join(directory, "dist", "main.js"), "");
  assert.equal(packageRoot(path.join(directory, "dist", "main.js")), path.resolve(directory));
});

test("a package directly under a prefix node_modules counts as global", (t) => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-prefix-"));
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }));
  const globalRoot = path.join(prefix, "lib", "node_modules", "cwm-assistant");
  fs.mkdirSync(globalRoot, { recursive: true });
  assert.equal(isGlobalInstall(globalRoot, prefix), true);
  assert.equal(looksGlobal(globalRoot), true);
  // A project checkout is not: its node_modules sits next to the project's own package.json.
  const project = path.join(prefix, "code");
  const projectRoot = path.join(project, "node_modules", "cwm-assistant");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  assert.equal(looksGlobal(projectRoot), false);
  assert.equal(isGlobalInstall(projectRoot, prefix), true);
  assert.equal(isGlobalInstall(globalRoot, undefined), false);
});
