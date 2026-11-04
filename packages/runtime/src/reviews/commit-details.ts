type Git = (cwd: string, args: string[]) => Promise<string>;

export type CommitFileStatus = "A" | "M" | "D" | "R";
export type CommitFile = { path: string; status: CommitFileStatus };
export type CommitDetail = {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  authoredAt: string;
  files: CommitFile[];
  filesTruncated?: boolean;
};

/** 提交标题发给模型前的字数上限，避免超长 subject 占满字符预算。 */
const MAX_SUBJECT = 200;
/** 单次提交附带的改动文件上限；超出只标记截断，不把整棵树发给模型。 */
const MAX_FILES = 50;
/** 一条分支或清单外记录附带的提交条数上限。 */
const MAX_COMMITS = 100;
/** 单条提交明细的 JSON 字符上限，与推送计划单条需求正文上限一致。 */
const MAX_ENTRY_CHARS = 6000;
/** 一组提交明细的 JSON 字符总上限，与推送计划来源总量上限一致。 */
const MAX_TOTAL_CHARS = 60000;
/** 单次 git log 的提交个数。runGit 拒绝超过 1MB 的输出，按批取而不是按 sha 起进程。 */
const LOG_BATCH = 40;

const STATUS: Record<string, CommitFileStatus> = { A: "A", M: "M", D: "D", R: "R" };

export function parseNameStatus(text: string): CommitFile[] {
  const files: CommitFile[] = [];
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("\x1e")) continue;
    const parts = line.split("\t");
    const mark = STATUS[parts[0]?.[0] || ""];
    const filePath = parts[parts.length - 1]?.trim();
    if (!mark || !filePath || filePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filePath))
      continue;
    if (filePath.split("/").includes("..")) continue;
    files.push({ path: filePath, status: mark });
  }
  return files;
}

function fit(detail: CommitDetail): CommitDetail {
  const next: CommitDetail = {
    ...detail,
    subject: detail.subject.slice(0, MAX_SUBJECT),
    author: detail.author.slice(0, MAX_SUBJECT),
    files: detail.files.slice(0, MAX_FILES),
    ...(detail.files.length > MAX_FILES ? { filesTruncated: true } : {}),
  };
  while (JSON.stringify(next).length > MAX_ENTRY_CHARS && next.files.length) {
    next.files = next.files.slice(0, -1);
    next.filesTruncated = true;
  }
  return next;
}

function parseLog(raw: string): CommitDetail[] {
  const details: CommitDetail[] = [];
  for (const record of raw.split("\x1e")) {
    if (!record.trim()) continue;
    const [header, ...body] = record.split("\n");
    const [sha, shortSha, author, authoredAt, ...subject] = header.split("\x1f");
    if (!sha || !shortSha) continue;
    const files = parseNameStatus(body.join("\n"));
    details.push({
      sha,
      shortSha,
      subject: subject.join("\x1f"),
      author: author || "",
      authoredAt: authoredAt || "",
      files,
      ...(files.length > MAX_FILES ? { filesTruncated: true } : {}),
    });
  }
  return details;
}

export async function loadCommitDetails(
  git: Git,
  cwd: string,
  shas: string[],
): Promise<Map<string, CommitDetail>> {
  const unique = [...new Set(shas.filter(Boolean))];
  const bySha = new Map<string, CommitDetail>();
  for (let index = 0; index < unique.length; index += LOG_BATCH) {
    const batch = unique.slice(index, index + LOG_BATCH);
    const raw = await git(cwd, [
      "-c",
      "core.quotepath=false",
      "log",
      "--no-walk",
      "--name-status",
      "--pretty=format:%x1e%H%x1f%h%x1f%an%x1f%aI%x1f%s",
      ...batch,
    ]);
    for (const detail of parseLog(raw)) bySha.set(detail.sha, fit(detail));
  }
  return bySha;
}

export function takeCommitDetails(bySha: Map<string, CommitDetail>, shas: string[]) {
  const commitDetails: CommitDetail[] = [];
  let total = 0;
  let detailsTruncated = shas.length > MAX_COMMITS;
  for (const sha of shas) {
    if (commitDetails.length >= MAX_COMMITS) break;
    const detail = bySha.get(sha);
    if (!detail) continue;
    const size = JSON.stringify(detail).length;
    if (commitDetails.length && total + size > MAX_TOTAL_CHARS) {
      detailsTruncated = true;
      break;
    }
    commitDetails.push(detail);
    total += size;
  }
  return { commitDetails, ...(detailsTruncated ? { detailsTruncated } : {}) };
}
