import { spawn } from "node:child_process";
import { gitExecution } from "../git/context.ts";
import { longPathArgs } from "../git/commands.ts";

type Git = (cwd: string, args: string[]) => Promise<string>;

/** 审查报告里展示的短提交号长度。 */
const SHORT_SHA = 7;
/** 与提交明细一样按批读取，避免一次 git 参数和输出过长。 */
const LOG_BATCH = 40;
/** 发给模型的提交标题上限，与提交明细的标题上限一致。 */
const MAX_SUBJECT = 200;

export const PATCH_MESSAGE_NOTE = "补丁相同、说明不同";

export type PatchIdentity = {
  sha: string;
  patchId: string;
  subject: string;
  body: string;
};
export type PatchPair = {
  kind: "same" | "message";
  branchSha: string;
  stagingSha: string;
};
export type EquivalentCommit = { sha: string; stagingSha: string };
export type RangeBranch = { name: string; commits: string[] | null };
export type StagingCompareBranch = {
  name: string;
  result: "已包含" | "已包含（提交号不同）" | "未包含";
  matched?: Array<{ branch: string; staging: string; subject: string }>;
  messageDiffers?: Array<{ branch: string; staging: string }>;
};
export type StagingCompare = {
  branches: StagingCompareBranch[];
  extras: Array<{ sha: string; subject: string; note?: string }>;
};

export function normalizeCommitText(value: string) {
  return value.replace(/\r\n/g, "\n").trim();
}

export function sameCommitMessage(
  left: { subject: string; body: string },
  right: { subject: string; body: string },
) {
  return (
    normalizeCommitText(left.subject) === normalizeCommitText(right.subject) &&
    normalizeCommitText(left.body) === normalizeCommitText(right.body)
  );
}

function uniqueIdentities(items: PatchIdentity[]) {
  const seen = new Set<string>();
  const unique: PatchIdentity[] = [];
  for (const item of items) {
    if (!item.patchId || seen.has(item.sha)) continue;
    seen.add(item.sha);
    unique.push(item);
  }
  return unique;
}

/** 只有两边都恰好一条提交共享该 patch-id 时才配对。多对一仍保持未包含和多出。 */
export function pairPatchIdentities(missing: PatchIdentity[], extras: PatchIdentity[]) {
  const groups = new Map<string, { missing: PatchIdentity[]; extras: PatchIdentity[] }>();
  const add = (side: "missing" | "extras", item: PatchIdentity) => {
    const group = groups.get(item.patchId) || { missing: [], extras: [] };
    group[side].push(item);
    groups.set(item.patchId, group);
  };
  for (const item of uniqueIdentities(missing)) add("missing", item);
  for (const item of uniqueIdentities(extras)) add("extras", item);
  const pairs: PatchPair[] = [];
  for (const group of groups.values()) {
    if (group.missing.length !== 1 || group.extras.length !== 1) continue;
    const branch = group.missing[0];
    const staging = group.extras[0];
    pairs.push({
      kind: sameCommitMessage(branch, staging) ? "same" : "message",
      branchSha: branch.sha,
      stagingSha: staging.sha,
    });
  }
  return pairs;
}

export function assignPatchPairs(
  branches: Array<{
    missingCommits?: string[];
    status?: string;
    equivalentCommits?: EquivalentCommit[];
  }>,
  extras: Map<string, { reason: string }>,
  pairs: PatchPair[],
) {
  const byBranch = new Map(pairs.map((pair) => [pair.branchSha, pair]));
  for (const branch of branches) {
    if (!branch.missingCommits) continue;
    const kept: string[] = [];
    const equivalent: EquivalentCommit[] = [];
    for (const sha of branch.missingCommits) {
      const pair = byBranch.get(sha);
      if (pair?.kind === "same") {
        equivalent.push({ sha, stagingSha: pair.stagingSha });
        extras.delete(pair.stagingSha);
        continue;
      }
      kept.push(sha);
      if (pair?.kind !== "message") continue;
      const extra = extras.get(pair.stagingSha);
      if (extra)
        extra.reason = PATCH_MESSAGE_NOTE + "（" + pair.branchSha.slice(0, SHORT_SHA) + "）";
    }
    branch.missingCommits = kept;
    if (equivalent.length) branch.equivalentCommits = equivalent;
    if (branch.status === "MISSING" && !kept.length) branch.status = "COVERED";
  }
}

function isContentCommit(counts: Map<string, number>, sha: string) {
  const parents = counts.get(sha);
  // 合并提交的 diff 不是一次拣选，不参与 patch-id 配对。
  return parents === 0 || parents === 1;
}

function parsePatchIds(text: string) {
  const ids = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [patchId, sha] = line.trim().split(/\s+/);
    if (patchId && sha) ids.set(sha, patchId);
  }
  return ids;
}

export function loadPatchIds(cwd: string, shas: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(shas.filter(Boolean))];
  if (!unique.length) return Promise.resolve(new Map());
  const executable = gitExecution.getStore()?.executable || "git";
  const signal = gitExecution.getStore()?.signal;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const diff = spawn(
      executable,
      [...longPathArgs(), "-C", cwd, "diff-tree", "--stdin", "-p", "--root"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, signal },
    );
    const patch = spawn(executable, ["patch-id", "--stable"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      signal,
    });
    diff.stdout.pipe(patch.stdin);
    let out = "";
    let err = "";
    patch.stdout.setEncoding("utf8");
    diff.stderr.setEncoding("utf8");
    patch.stderr.setEncoding("utf8");
    patch.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    diff.stderr.on("data", (chunk: string) => {
      err += chunk;
    });
    patch.stderr.on("data", (chunk: string) => {
      err += chunk;
    });
    diff.on("error", fail);
    patch.on("error", fail);
    let diffCode: number | null = null;
    let patchCode: number | null = null;
    const finish = () => {
      if (settled || diffCode === null || patchCode === null) return;
      if (diffCode !== 0 || patchCode !== 0) {
        fail(new Error((err || "patch-id 失败").trim().slice(0, 500)));
        return;
      }
      settled = true;
      resolve(parsePatchIds(out));
    };
    diff.on("close", (code) => {
      diffCode = code ?? 1;
      finish();
    });
    patch.on("close", (code) => {
      patchCode = code ?? 1;
      finish();
    });
    diff.stdin.on("error", fail);
    diff.stdin.write(unique.join("\n") + "\n");
    diff.stdin.end();
  });
}

function parseMessages(raw: string) {
  const messages = new Map<string, { subject: string; body: string }>();
  for (const record of raw.split("\x1e")) {
    if (!record.trim()) continue;
    const [sha, subject, ...body] = record.split("\x1f");
    const id = sha?.trim();
    if (!id) continue;
    messages.set(id, { subject: subject || "", body: body.join("\x1f") });
  }
  return messages;
}

async function parentCounts(git: Git, cwd: string, shas: string[]) {
  const counts = new Map<string, number>();
  const unique = [...new Set(shas.filter(Boolean))];
  for (let index = 0; index < unique.length; index += LOG_BATCH) {
    const batch = unique.slice(index, index + LOG_BATCH);
    const raw = await git(cwd, ["rev-list", "--no-walk", "--parents", ...batch]);
    for (const line of raw.split("\n")) {
      const parts = line.trim().split(" ").filter(Boolean);
      if (parts.length) counts.set(parts[0], parts.length - 1);
    }
  }
  return counts;
}

async function loadMessages(git: Git, cwd: string, shas: string[]) {
  const messages = new Map<string, { subject: string; body: string }>();
  for (let index = 0; index < shas.length; index += LOG_BATCH) {
    const batch = shas.slice(index, index + LOG_BATCH);
    const raw = await git(cwd, ["log", "--no-walk", "--format=%x1e%H%x1f%s%x1f%b", ...batch]);
    for (const [sha, message] of parseMessages(raw)) messages.set(sha, message);
  }
  return messages;
}

async function loadIdentities(git: Git, cwd: string, shas: string[]) {
  const unique = [...new Set(shas.filter(Boolean))];
  const [ids, messages] = await Promise.all([
    loadPatchIds(cwd, unique),
    loadMessages(git, cwd, unique),
  ]);
  const identities = new Map<string, PatchIdentity>();
  for (const sha of unique) {
    const message = messages.get(sha) || { subject: "", body: "" };
    identities.set(sha, { sha, patchId: ids.get(sha) || "", ...message });
  }
  return identities;
}

function identitiesFor(shas: string[], identities: Map<string, PatchIdentity>) {
  return shas.flatMap((sha) => {
    const identity = identities.get(sha);
    return identity ? [identity] : [];
  });
}

export async function applyPatchEquivalence(
  git: Git,
  cwd: string,
  branches: Array<{
    missingCommits?: string[];
    status?: string;
    equivalentCommits?: EquivalentCommit[];
  }>,
  extras: Map<string, { reason: string }>,
) {
  const missing = branches.flatMap((branch) => branch.missingCommits || []);
  const extraShas = [...extras.keys()];
  if (!missing.length || !extraShas.length) return;
  const counts = await parentCounts(git, cwd, [...missing, ...extraShas]);
  const missingSingle = missing.filter((sha) => isContentCommit(counts, sha));
  const extraSingle = extraShas.filter((sha) => isContentCommit(counts, sha));
  const identities = await loadIdentities(git, cwd, [...missingSingle, ...extraSingle]);
  assignPatchPairs(
    branches,
    extras,
    pairPatchIdentities(
      identitiesFor(missingSingle, identities),
      identitiesFor(extraSingle, identities),
    ),
  );
}

function shortSubject(identity: PatchIdentity | undefined) {
  return normalizeCommitText(identity?.subject || "").slice(0, MAX_SUBJECT);
}

function branchVerdict(
  branch: RangeBranch,
  stagingSet: Set<string>,
  same: Map<string, PatchPair>,
  differs: Map<string, PatchPair>,
  identities: Map<string, PatchIdentity>,
): StagingCompareBranch {
  if (!branch.commits) return { name: branch.name, result: "未包含" };
  const matched: NonNullable<StagingCompareBranch["matched"]> = [];
  const messageDiffers: NonNullable<StagingCompareBranch["messageDiffers"]> = [];
  let unresolved = 0;
  for (const sha of branch.commits.filter((item) => !stagingSet.has(item))) {
    const samePair = same.get(sha);
    if (samePair) {
      matched.push({
        branch: sha.slice(0, SHORT_SHA),
        staging: samePair.stagingSha.slice(0, SHORT_SHA),
        subject: shortSubject(identities.get(sha)),
      });
      continue;
    }
    const differPair = differs.get(sha);
    if (!differPair) {
      unresolved += 1;
      continue;
    }
    messageDiffers.push({
      branch: sha.slice(0, SHORT_SHA),
      staging: differPair.stagingSha.slice(0, SHORT_SHA),
    });
  }
  if (!unresolved && !messageDiffers.length)
    return matched.length
      ? { name: branch.name, result: "已包含（提交号不同）", matched }
      : { name: branch.name, result: "已包含" };
  return {
    name: branch.name,
    result: "未包含",
    ...(messageDiffers.length ? { messageDiffers } : {}),
  };
}

export async function classifyStagingRanges(
  git: Git,
  cwd: string,
  branches: RangeBranch[],
  stagingCommits: string[],
): Promise<StagingCompare> {
  const owned = new Set(branches.flatMap((branch) => branch.commits || []));
  const counts = await parentCounts(git, cwd, [...owned, ...stagingCommits]);
  const stagingSet = new Set(stagingCommits);
  const extraShas = stagingCommits.filter((sha) => isContentCommit(counts, sha) && !owned.has(sha));
  const missingShas = [...owned].filter(
    (sha) => isContentCommit(counts, sha) && !stagingSet.has(sha),
  );
  const identities = await loadIdentities(git, cwd, [...missingShas, ...extraShas]);
  const pairs = pairPatchIdentities(
    identitiesFor(missingShas, identities),
    identitiesFor(extraShas, identities),
  );
  const same = new Map(
    pairs.filter((pair) => pair.kind === "same").map((pair) => [pair.branchSha, pair]),
  );
  const differs = new Map(
    pairs.filter((pair) => pair.kind === "message").map((pair) => [pair.branchSha, pair]),
  );
  const dropped = new Set([...same.values()].map((pair) => pair.stagingSha));
  const noted = new Set([...differs.values()].map((pair) => pair.stagingSha));
  return {
    branches: branches.map((branch) =>
      branchVerdict(branch, stagingSet, same, differs, identities),
    ),
    extras: extraShas
      .filter((sha) => !dropped.has(sha))
      .map((sha) => ({
        sha: sha.slice(0, SHORT_SHA),
        subject: shortSubject(identities.get(sha)),
        ...(noted.has(sha) ? { note: PATCH_MESSAGE_NOTE } : {}),
      })),
  };
}

export async function compareStagingRepository(
  git: Git,
  cwd: string,
  production: string,
  staging: string,
  branchNames: string[],
  revList: (base: string, head: string) => Promise<string[] | null>,
) {
  const stagingCommits = (await revList(production, staging)) || [];
  const branches: RangeBranch[] = [];
  for (const name of branchNames) branches.push({ name, commits: await revList(production, name) });
  return classifyStagingRanges(git, cwd, branches, stagingCommits);
}
