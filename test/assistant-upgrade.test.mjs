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

test("npm is located without depending on the launching PATH", async () => {
  const { resolveNpm, npmCandidates } = await import("../apps/assistant/scripts/upgrade.mjs");
  // A login item runs with a bare PATH, so the npm beside the running node must win.
  const candidates = npmCandidates(process.platform, process.execPath);
  assert.ok(candidates[0].startsWith(path.dirname(process.execPath)));
  // Whatever it resolves to must be an existing file, or the bare name as a last resort.
  const resolved = resolveNpm(process.platform, process.execPath);
  assert.ok(resolved === "npm" || resolved === "npm.cmd" || fs.existsSync(resolved));
});

test("Windows resolves npm-cli.js instead of a .cmd shim", async () => {
  const { npmCandidates } = await import("../apps/assistant/scripts/upgrade.mjs");
  // Node refuses to spawn .cmd files without a shell, so the JS entry point has to come first.
  const execPath = path.join("/node", "node.exe");
  const candidates = npmCandidates("win32", execPath);
  assert.equal(candidates[0], path.join("/node", "node_modules", "npm", "bin", "npm-cli.js"));
  // The bare shim name stays as the last-resort fallback, never the first choice.
  assert.equal(candidates.at(-1), "npm.cmd");
});

test("every detached child runs outside the package directory", async () => {
  const sources = [
    "apps/assistant/src/cli.ts",
    "apps/assistant/src/upgrade.ts",
    "apps/assistant/scripts/postinstall.mjs",
    "apps/assistant/scripts/upgrade.mjs",
  ];
  for (const file of sources) {
    // Comments mention spawn() in prose; only real calls matter here.
    const text = fs
      .readFileSync(path.join(import.meta.dirname, "..", file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    let index = text.indexOf("spawn(");
    assert.notEqual(index, -1, file + " has no spawn call to check");
    while (index !== -1) {
      // The options object always comes last, so a fixed window past the call is enough to see it.
      const call = text.slice(index, index + 700);
      // Windows refuses to rename a directory that is a live process's cwd (npm reports EBUSY),
      // so no spawn may inherit or point at the package directory.
      assert.match(call, /cwd:/, file + " spawns a child without an explicit cwd");
      assert.doesNotMatch(call, /cwd:\s*root\b/, file + " spawns a child inside the package");
      index = text.indexOf("spawn(", index + 1);
    }
  }
});
