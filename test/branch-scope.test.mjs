import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { branchScope, scopeStatus } from "../apps/app-server/src/modules/reviews/branch-scope.ts";
import {
  inclusionLabel,
  readableReport,
} from "../apps/app-server/src/modules/reviews/report-format.ts";
import { createReviewTools } from "../packages/runtime/src/ai/review-tools.ts";
import {
  pairPatchIdentities,
  PATCH_MESSAGE_NOTE,
} from "../packages/runtime/src/reviews/patch-equivalence.ts";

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
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Review",
          GIT_AUTHOR_EMAIL: "review@localhost",
          GIT_COMMITTER_NAME: "Review",
          GIT_COMMITTER_EMAIL: "review@localhost",
          GIT_MERGE_AUTOEDIT: "no",
        },
      },
      (error, stdout, stderr) => {
        if (error)
          reject(Object.assign(error, { output: String(stdout || "") + String(stderr || "") }));
        else resolve(String(stdout).trim());
      },
    ),
  );
}

async function commitFile(cwd, file, content, message) {
  fs.writeFileSync(path.join(cwd, file), content);
  await git(cwd, ["add", "--", file]);
  await git(cwd, ["commit", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

async function diagramRepo(t, options = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "branch-scope-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await git(cwd, ["init", "-b", "production"]);
  await commitFile(cwd, "README", "base\n", "base");
  await git(cwd, ["checkout", "-b", "personal_1"]);
  const p1 = [
    await commitFile(cwd, "p1-a", "a\n", "personal_1 commit_1"),
    await commitFile(cwd, "p1-b", "b\n", "personal_1 commit_2"),
  ];
  await git(cwd, ["checkout", "production"]);
  await git(cwd, ["checkout", "-b", "personal_2"]);
  const p2 = [
    await commitFile(cwd, "p2-a", "a\n", "personal_2 commit_1"),
    await commitFile(cwd, "p2-b", "b\n", "personal_2 commit_2"),
    await commitFile(cwd, "p2-c", "c\n", "personal_2 commit_3"),
  ];
  await git(cwd, ["checkout", "production"]);
  await git(cwd, ["checkout", "-b", "personal_3"]);
  await commitFile(cwd, "p3", "n\n", "personal_3 commit_1");
  await git(cwd, ["checkout", "-b", "staging", "production"]);
  await git(cwd, ["merge", "--no-ff", "-m", "merge personal_1", "personal_1"]);
  await git(cwd, [
    "merge",
    "--no-ff",
    "-m",
    "merge personal_2",
    options.omitLastPersonal2 ? p2[1] : "personal_2",
  ]);
  if (options.mergePersonal3)
    await git(cwd, ["merge", "--no-ff", "-m", "merge personal_3", "personal_3"]);
  if (options.conflict) {
    await git(cwd, ["checkout", "production"]);
    await commitFile(cwd, "README", "production\n", "prod edit");
    await git(cwd, ["checkout", "staging"]);
    await commitFile(cwd, "README", "staging\n", "stage edit");
  }
  const refs = [];
  for (const name of ["production", "staging", "personal_1", "personal_2", "personal_3"]) {
    const sha = await git(cwd, ["rev-parse", name]);
    await git(cwd, ["update-ref", "refs/remotes/origin/" + name, sha]);
    refs.push({ name, sha });
  }
  return { cwd, refs, p1, p2, shas: Object.fromEntries(refs.map((ref) => [ref.name, ref.sha])) };
}

function versionBranches(refs) {
  return ["personal_1", "personal_2"].map((name) => ({
    name,
    sha: refs.find((ref) => ref.name === name).sha,
    requirementIds: [name],
  }));
}

test("staging contains current-version personal branches and not next-version personal_3", async (t) => {
  const { cwd, refs, shas } = await diagramRepo(t);
  const branches = versionBranches(refs);
  const result = await branchScope(
    git,
    cwd,
    shas.production,
    shas.staging,
    refs,
    branches,
    "production",
    "staging",
  );
  assert.equal(branches.find((branch) => branch.name === "personal_1").status, "COVERED");
  assert.equal(branches.find((branch) => branch.name === "personal_2").status, "COVERED");
  assert.equal(result.nonVersionEntries.length, 0);
  assert.equal(result.mergedStagingCommitId, shas.staging);
  assert.equal(scopeStatus(false, branches, result.nonVersionEntries), "PASS");
});

test("personal_3 merged into staging is reported as extra", async (t) => {
  const { cwd, refs, shas } = await diagramRepo(t, { mergePersonal3: true });
  const branches = versionBranches(refs);
  const result = await branchScope(
    git,
    cwd,
    shas.production,
    shas.staging,
    refs,
    branches,
    "production",
    "staging",
  );
  assert.equal(branches.find((branch) => branch.name === "personal_1").status, "COVERED");
  assert.equal(branches.find((branch) => branch.name === "personal_2").status, "COVERED");
  assert.equal(result.nonVersionEntries.length, 1);
  assert.equal(result.nonVersionEntries[0].name, "personal_3");
  assert.equal(result.nonVersionEntries[0].reason, "本次引入，未在版本清单");
  assert.equal(scopeStatus(false, branches, result.nonVersionEntries), "WARN");
});

test("unmerged personal_2 commit is missing while personal_1 stays covered", async (t) => {
  const { cwd, refs, shas, p2 } = await diagramRepo(t, { omitLastPersonal2: true });
  const branches = versionBranches(refs);
  const result = await branchScope(
    git,
    cwd,
    shas.production,
    shas.staging,
    refs,
    branches,
    "production",
    "staging",
  );
  assert.equal(branches.find((branch) => branch.name === "personal_1").status, "COVERED");
  const personal2 = branches.find((branch) => branch.name === "personal_2");
  assert.equal(personal2.status, "MISSING");
  assert.deepEqual(personal2.missingCommits, [p2[2]]);
  assert.equal(result.nonVersionEntries.length, 0);
  assert.equal(scopeStatus(false, branches, result.nonVersionEntries), "WARN");
  assert.match(inclusionLabel(personal2, false), /未包含（/);
});

test("production staging conflict still answers coverage and marks CONFLICT", async (t) => {
  const { cwd, refs, shas } = await diagramRepo(t, { conflict: true });
  await assert.rejects(
    git(cwd, ["merge-tree", "--write-tree", shas.production, shas.staging]),
    (error) => error.code === 1,
  );
  const branches = versionBranches(refs);
  const result = await branchScope(
    git,
    cwd,
    shas.production,
    shas.staging,
    refs,
    branches,
    "production",
    "staging",
  );
  assert.equal(branches.find((branch) => branch.name === "personal_1").status, "COVERED");
  assert.equal(branches.find((branch) => branch.name === "personal_2").status, "COVERED");
  assert.equal(scopeStatus(true, branches, result.nonVersionEntries), "CONFLICT");
});

test("report labels keep staging coverage when merge conflicts", () => {
  assert.equal(inclusionLabel({ expectedCommits: ["abc"], missingCommits: [] }, false), "已包含");
  assert.equal(
    inclusionLabel({ expectedCommits: ["abc"], missingCommits: ["abcdef0123"] }, false),
    "未包含（abcdef0）",
  );
  assert.equal(inclusionLabel({ expectedCommits: ["abc"] }, true), "未完成检查");
  assert.equal(
    inclusionLabel({ unresolved: "core：远端分支不存在：gone_branch" }, true),
    "分支异常：core：远端分支不存在：gone_branch",
  );
  const report = readableReport(
    {
      version: { name: "v1" },
      uncoveredRequirements: [{ key: "#33456", title: "新增 三方提货-国企优品-销" }],
      results: [
        {
          alias: "core",
          status: "CONFLICT",
          branches: [{ name: "personal_1", expectedCommits: ["a"], missingCommits: [] }],
          nonVersionEntries: [],
        },
      ],
    },
    "WARN",
    "2026-09-17",
    "run",
  );
  assert.match(report, /staging 合入 production 存在冲突/);
  assert.match(report, /staging 是否包含/);
  assert.match(report, /需求未配置仓库：/);
  assert.match(report, /#33456 新增 三方提货-国企优品-销/);
  assert.doesNotMatch(report, /检查未完成/);
});

test("a missing branch is its own anomaly and leaves the others reviewed", async (t) => {
  const { cwd, refs, shas } = await diagramRepo(t);
  const branches = versionBranches(refs);
  // One recorded name never reached the remote; the rest of the repository still resolves.
  branches.push({
    name: "never_pushed",
    sha: "",
    requirementIds: [],
    unresolved: "core：远端分支不存在：never_pushed",
  });
  const result = await branchScope(
    git,
    cwd,
    shas.production,
    shas.staging,
    refs,
    branches,
    "production",
    "staging",
  );
  const missing = branches.find((branch) => branch.name === "never_pushed");
  assert.equal(missing.status, "UNRESOLVED");
  assert.equal(missing.expectedCommits, undefined);
  assert.equal(branches.find((branch) => branch.name === "personal_1").status, "COVERED");
  assert.equal(branches.find((branch) => branch.name === "personal_2").status, "COVERED");
  assert.equal(result.nonVersionEntries.length, 0);
  // The anomaly still blocks a clean pass, so it cannot be mistaken for a reviewed branch.
  assert.equal(scopeStatus(false, branches, result.nonVersionEntries), "WARN");
  assert.match(inclusionLabel(missing, false), /^分支异常：/);
});

test("a unique patch with the same message counts as included under a different sha", () => {
  const same = { patchId: "patch", subject: "feat: same", body: "body line" };
  const paired = pairPatchIdentities(
    [{ ...same, sha: "branchsha" }],
    [{ ...same, sha: "stagings" }],
  );
  assert.equal(paired.length, 1);
  assert.equal(paired[0].kind, "same");
  const ambiguous = pairPatchIdentities(
    [
      { ...same, sha: "one" },
      { ...same, sha: "two" },
    ],
    [{ ...same, sha: "staging" }],
  );
  assert.equal(ambiguous.length, 0);
  const differed = pairPatchIdentities(
    [{ ...same, sha: "branchsha", body: "one" }],
    [{ ...same, sha: "stagings", body: "two" }],
  );
  assert.equal(differed[0].kind, "message");
});

async function cherryPickedRepo(t, rewriteMessage) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "branch-scope-pick-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await git(cwd, ["init", "-b", "production"]);
  await commitFile(cwd, "README", "base\n", "base");
  await git(cwd, ["checkout", "-b", "personal"]);
  fs.writeFileSync(path.join(cwd, "feature"), "feature\n");
  await git(cwd, ["add", "--", "feature"]);
  await git(cwd, ["commit", "-m", "feat: same", "-m", "body line"]);
  const personal = await git(cwd, ["rev-parse", "HEAD"]);
  await git(cwd, ["checkout", "production"]);
  await commitFile(cwd, "extra", "prod\n", "prod move");
  await git(cwd, ["checkout", "-b", "staging"]);
  await git(cwd, ["cherry-pick", personal]);
  if (rewriteMessage)
    await git(cwd, ["commit", "--amend", "-m", "feat: other", "-m", "other body"]);
  const picked = await git(cwd, ["rev-parse", "HEAD"]);
  const refs = [];
  for (const name of ["production", "staging", "personal"]) {
    const sha = await git(cwd, ["rev-parse", name]);
    await git(cwd, ["update-ref", "refs/remotes/origin/" + name, sha]);
    refs.push({ name, sha });
  }
  return {
    cwd,
    refs,
    personal,
    picked,
    shas: Object.fromEntries(refs.map((ref) => [ref.name, ref.sha])),
  };
}

test("cherry-pick with the same message is included and dropped from extras", async (t) => {
  const { cwd, refs, shas, personal, picked } = await cherryPickedRepo(t, false);
  const branches = [{ name: "personal", sha: shas.personal, requirementIds: ["personal"] }];
  const result = await branchScope(
    git,
    cwd,
    shas.production,
    shas.staging,
    refs,
    branches,
    "production",
    "staging",
  );
  assert.equal(branches[0].status, "COVERED");
  assert.deepEqual(branches[0].missingCommits, []);
  assert.deepEqual(branches[0].equivalentCommits, [{ sha: personal, stagingSha: picked }]);
  assert.equal(result.nonVersionEntries.length, 0);
  assert.equal(inclusionLabel(branches[0], false), "已包含（提交号不同）");
  assert.equal(scopeStatus(false, branches, result.nonVersionEntries), "PASS");
});

test("cherry-pick with a different message stays missing and notes the extra", async (t) => {
  const { cwd, refs, shas, personal } = await cherryPickedRepo(t, true);
  const branches = [{ name: "personal", sha: shas.personal, requirementIds: ["personal"] }];
  const result = await branchScope(
    git,
    cwd,
    shas.production,
    shas.staging,
    refs,
    branches,
    "production",
    "staging",
  );
  assert.equal(branches[0].status, "MISSING");
  assert.deepEqual(branches[0].missingCommits, [personal]);
  assert.equal(result.nonVersionEntries.length, 1);
  assert.match(result.nonVersionEntries[0].reason, new RegExp(PATCH_MESSAGE_NOTE));
  assert.match(inclusionLabel(branches[0], false), /未包含（/);
  assert.equal(scopeStatus(false, branches, result.nonVersionEntries), "WARN");
});

test("compare_staging reports a same-message cherry-pick as included", async (t) => {
  const { cwd } = await cherryPickedRepo(t, false);
  const tools = createReviewTools({
    git,
    cloneDir: () => cwd,
    branches: () => ["production", "staging", "personal"],
    ranges: () => ({ production: "production", staging: "staging", branches: ["personal"] }),
  });
  const compared = await tools
    .find((tool) => tool.name === "compare_staging")
    .execute({ repository: "repo" });
  assert.equal(compared.branches[0].result, "已包含（提交号不同）");
  assert.equal(compared.branches[0].matched[0].subject, "feat: same");
  assert.equal(compared.extras.length, 0);
});

test("compare_staging treats a missing remote branch as not included", async () => {
  const tools = createReviewTools({
    git: async () => {
      throw new Error("fatal: unknown revision");
    },
    cloneDir: () => "/tmp/review",
    branches: () => ["production", "staging", "gone"],
    ranges: () => ({ production: "production", staging: "staging", branches: ["gone"] }),
  });
  const compared = await tools
    .find((tool) => tool.name === "compare_staging")
    .execute({ repository: "repo" });
  assert.equal(compared.branches[0].result, "未包含");
  assert.equal(compared.extras.length, 0);
});
