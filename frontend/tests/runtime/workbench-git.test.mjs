import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { longPathArgs, runGit, tryGit } from "../../client/runtime/git/commands.ts";

function processFixture(t, behavior) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = (signal) => {
    child.signal = signal;
    queueMicrotask(() => child.emit("close", null));
    return true;
  };
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    queueMicrotask(() => behavior?.(child, command, args, options));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return child;
}

test("Git arguments bypass the shell, progress lines survive stream chunk boundaries", async (t) => {
  const args = ["status", "--", "文件 @%= with spaces"];
  const logs = [];
  processFixture(t, (child, command, actualArgs, options) => {
    assert.equal(command, "git");
    assert.deepEqual(actualArgs, [...longPathArgs(), "-C", "/project", ...args]);
    assert.equal(options.shell, false);
    assert.equal(options.env.GIT_TERMINAL_PROMPT, "0");
    child.stderr.write("pro");
    child.stderr.write("gress\rnext");
    child.stderr.end();
    child.stdout.end("result\n");
    child.emit("close", 0);
  });
  assert.equal(await runGit("/project", args, { onLog: (line) => logs.push(line) }), "result");
  assert.deepEqual(logs, ["progress", "next"]);
});

test("Windows gets core.longpaths so deep clone paths fit under MAX_PATH", () => {
  assert.deepEqual(longPathArgs("win32"), ["-c", "core.longpaths=true"]);
  assert.deepEqual(longPathArgs("darwin"), []);
  assert.deepEqual(longPathArgs("linux"), []);
});

test("Git timeout terminates the child and rejects instead of retrying", async (t) => {
  const child = processFixture(t);
  await assert.rejects(runGit("/project", ["fetch"], { timeoutMs: 5 }), /超时/);
  assert.equal(child.signal, "SIGKILL");
});

test("Git timeout names the subcommand when config flags precede it", async (t) => {
  processFixture(t);
  await assert.rejects(
    runGit("/project", ["-c", "core.hooksPath=/dev/null", "clone", "--no-checkout"], {
      timeoutMs: 5,
    }),
    /Git 操作超时：clone/,
  );
});

test("Git output is bounded", async (t) => {
  const child = processFixture(t, (child) => child.stdout.write("x".repeat(1024 * 1024 + 1)));
  await assert.rejects(runGit("/project", ["log"]), /输出超过限制/);
  assert.equal(child.signal, "SIGKILL");
});

test("optional ref checks distinguish a missing ref from a missing executable", async (t) => {
  processFixture(t, (child) => {
    child.stderr.write("missing ref");
    child.emit("close", 1);
  });
  assert.equal(await tryGit("/project", ["show-ref"]), undefined);
});

test("missing Git executable errors are surfaced", async (t) => {
  processFixture(t, (child) =>
    child.emit("error", Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" })),
  );
  await assert.rejects(tryGit("/project", ["show-ref"]), { code: "ENOENT" });
});
