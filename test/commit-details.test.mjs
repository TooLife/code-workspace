import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadCommitDetails,
  takeCommitDetails,
} from "../packages/runtime/src/reviews/commit-details.ts";

function git(cwd, args) {
  return new Promise((resolve, reject) =>
    execFile(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Review",
        "-c",
        "user.email=review@localhost",
        "-C",
        cwd,
        ...args,
      ],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Review",
          GIT_AUTHOR_EMAIL: "review@localhost",
          GIT_COMMITTER_NAME: "Review",
          GIT_COMMITTER_EMAIL: "review@localhost",
        },
      },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { output: String(stderr || "") }));
        else resolve(String(stdout).trimEnd());
      },
    ),
  );
}

async function repo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "commit-details-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await git(cwd, ["init", "-b", "main"]);
  const shas = [];
  for (const name of ["a.txt", "b.txt", "c.txt"]) {
    fs.writeFileSync(path.join(cwd, name), name + "\n");
    await git(cwd, ["add", "--", name]);
    await git(cwd, ["commit", "-m", "add " + name]);
    shas.push(await git(cwd, ["rev-parse", "HEAD"]));
  }
  return { cwd, shas };
}

test("commit details match git show --name-status and omit the email", async (t) => {
  const { cwd, shas } = await repo(t);
  const details = takeCommitDetails(await loadCommitDetails(git, cwd, shas), shas).commitDetails;
  assert.equal(details.length, 3);
  assert.deepEqual(
    details.map((item) => item.sha),
    shas,
  );
  for (const detail of details) {
    assert.equal(detail.author, "Review");
    assert.equal(JSON.stringify(detail).includes("review@localhost"), false);
    const shown = await git(cwd, ["show", "--name-status", "--format=", detail.sha]);
    const files = shown
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [status, file] = line.split("\t");
        return { path: file, status: status[0] };
      });
    assert.deepEqual(detail.files, files);
  }
});

test("a commit with more than 50 files sets filesTruncated", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "commit-details-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await git(cwd, ["init", "-b", "main"]);
  for (let index = 0; index < 51; index += 1) {
    const name = "f" + String(index).padStart(2, "0") + ".txt";
    fs.writeFileSync(path.join(cwd, name), "x\n");
    await git(cwd, ["add", "--", name]);
  }
  await git(cwd, ["commit", "-m", "many files"]);
  const sha = await git(cwd, ["rev-parse", "HEAD"]);
  const [detail] = takeCommitDetails(await loadCommitDetails(git, cwd, [sha]), [sha]).commitDetails;
  assert.equal(detail.files.length, 50);
  assert.equal(detail.filesTruncated, true);
});
