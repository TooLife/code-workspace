import {
  loadCommitDetails,
  parseNameStatus,
  takeCommitDetails,
} from "../reviews/commit-details.ts";
import { compareStagingRepository } from "../reviews/patch-equivalence.ts";
import {
  MAX_SCRIPT_DIFF_CHARS,
  mergeScriptCandidates,
  safeRelativePath,
} from "../reviews/script-changes.ts";
import type { AgentTool } from "./loop.ts";

type Git = (cwd: string, args: string[]) => Promise<string>;

const SHA = /^[0-9a-f]{7,40}$/;
const OBJECT = {
  type: "object",
  additionalProperties: false,
} as const;

export function cleanReviewBranch(name: string) {
  return name
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
}

export function createReviewTools(options: {
  git: Git;
  cloneDir: (repositoryId: string) => string;
  branches: (repositoryId: string) => string[];
  /** alias → repositoryId。模型常把别名填进 repository。 */
  aliases?: Record<string, string>;
  /** 版本内个人分支，以及 production / staging 分支名。工具据此自行比对，不读预先结论。 */
  ranges?: (
    repositoryId: string,
  ) => { production: string; staging: string; branches: string[] } | undefined;
  noteSha?: (sha: string) => void;
}): AgentTool[] {
  const noteSha = options.noteSha || (() => {});
  const repositoryId = (repository: unknown) => {
    if (typeof repository !== "string" || !repository) throw new Error("repository 不在本次审查中");
    return options.aliases?.[repository] || repository;
  };
  const dir = (repository: unknown) => options.cloneDir(repositoryId(repository));
  const branchRef = (repository: string, branch: unknown) => {
    const id = repositoryId(repository);
    const names = options.branches(id);
    const cleaned = typeof branch === "string" ? cleanReviewBranch(branch) : "";
    if (!cleaned || !names.includes(cleaned))
      throw new Error(
        "branch 不在本次审查的远端引用中。可用：" + (names.slice(0, 15).join("、") || "（无）"),
      );
    return "refs/remotes/origin/" + cleaned;
  };
  const sha = async (repository: string, value: unknown) => {
    if (typeof value !== "string" || !SHA.test(value)) throw new Error("sha 无效");
    const cwd = dir(repository);
    const full = await options
      .git(cwd, ["rev-parse", "--verify", value + "^{commit}"])
      .catch(() => "");
    if (!SHA.test(full.trim())) throw new Error("sha 不在本次审查的仓库中");
    noteSha(full.trim());
    noteSha(value);
    return { cwd, sha: full.trim() };
  };
  const endpoint = async (repository: string, value: unknown) => {
    const cleaned = typeof value === "string" ? cleanReviewBranch(value) : "";
    if (cleaned && options.branches(repositoryId(repository)).includes(cleaned))
      return branchRef(repository, cleaned);
    if (typeof value === "string" && SHA.test(value)) {
      const resolved = await sha(repository, value);
      return resolved.sha;
    }
    return branchRef(repository, value);
  };

  return [
    {
      name: "compare_staging",
      description:
        "比较该仓库版本内分支是否进入 staging。提交号相同为已包含。提交号不同时，仅 patch-id 唯一且标题与正文都相同才返回「已包含（提交号不同）」，并从 extras 去掉对应提交。补丁相同但说明不同仍为未包含，extras 保留并带 note。合并提交不参与配对，也不列入 extras。",
      parameters: {
        ...OBJECT,
        properties: { repository: { type: "string" } },
        required: ["repository"],
      },
      execute: async (args) => {
        const repository = String(args.repository || "");
        const scope = options.ranges?.(repositoryId(repository));
        if (!scope) throw new Error("repository 不在本次审查中");
        const cwd = dir(repository);
        const revList = async (base: string, head: string) => {
          try {
            const from = await endpoint(repository, base);
            const to = await endpoint(repository, head);
            const listed = await options.git(cwd, ["rev-list", from + ".." + to]);
            const shas = listed.split("\n").filter(Boolean);
            shas.forEach(noteSha);
            return shas;
          } catch (error) {
            const message = error instanceof Error ? error.message : "";
            // 远端引用里没有这条分支时，该分支记为未包含，不让整个仓库的比对失败。
            if (
              message.includes("branch 不在") ||
              message.includes("unknown revision") ||
              message.includes("未知的修订")
            )
              return null;
            throw error;
          }
        };
        return compareStagingRepository(
          options.git,
          cwd,
          scope.production,
          scope.staging,
          scope.branches,
          revList,
        );
      },
    },
    {
      name: "list_range_commits",
      description:
        "列出 base..head 之间的提交（标题、作者、改动文件），不含 diff 正文。用于 production..个人分支、production..staging。repository 填 id 或 alias。",
      parameters: {
        ...OBJECT,
        properties: {
          repository: { type: "string" },
          base: { type: "string" },
          head: { type: "string" },
          limit: { type: "integer" },
        },
        required: ["repository", "base", "head"],
      },
      execute: async (args) => {
        const repository = String(args.repository || "");
        const cwd = dir(repository);
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 50));
        const base = await endpoint(repository, args.base);
        const head = await endpoint(repository, args.head);
        const listed = await options.git(cwd, [
          "rev-list",
          "--max-count=" + limit,
          base + ".." + head,
        ]);
        const shas = listed.split("\n").filter(Boolean);
        shas.forEach(noteSha);
        const details = await loadCommitDetails(options.git, cwd, shas);
        return takeCommitDetails(details, shas).commitDetails;
      },
    },
    {
      name: "diff_file_list",
      description: "列出两个提交或远端分支之间的改动文件清单，不含 diff 正文。",
      parameters: {
        ...OBJECT,
        properties: {
          repository: { type: "string" },
          base: { type: "string" },
          head: { type: "string" },
        },
        required: ["repository", "base", "head"],
      },
      execute: async (args) => {
        const repository = String(args.repository || "");
        const cwd = dir(repository);
        const base = await endpoint(repository, args.base);
        const head = await endpoint(repository, args.head);
        const diff = await options.git(cwd, [
          "diff",
          "--name-status",
          "--no-ext-diff",
          "--no-textconv",
          base,
          head,
        ]);
        return parseNameStatus(diff).slice(0, 50);
      },
    },
    {
      name: "show_commit_meta",
      description: "读取一个提交的标题、作者名和改动文件清单，不含邮箱和 diff 正文。",
      parameters: {
        ...OBJECT,
        properties: { repository: { type: "string" }, sha: { type: "string" } },
        required: ["repository", "sha"],
      },
      execute: async (args) => {
        const repository = String(args.repository || "");
        const resolved = await sha(repository, args.sha);
        const details = await loadCommitDetails(options.git, resolved.cwd, [resolved.sha]);
        const detail = details.get(resolved.sha);
        if (!detail) throw new Error("sha 不在本次审查的仓库中");
        return detail;
      },
    },
    {
      name: "list_script_candidates",
      description:
        "列出该仓库可能涉及数据库脚本的改动路径（SQL、Mapper、实体/领域模型 Java），合并 production..staging 与各版本内分支相对 production 的改动。只回路径与状态，不含 diff。",
      parameters: {
        ...OBJECT,
        properties: { repository: { type: "string" } },
        required: ["repository"],
      },
      execute: async (args) => {
        const repository = String(args.repository || "");
        const scope = options.ranges?.(repositoryId(repository));
        if (!scope) throw new Error("repository 不在本次审查中");
        const cwd = dir(repository);
        const collected: Array<{ path: string; status: string; range: string }> = [];
        const collect = async (baseName: string, headName: string) => {
          try {
            const base = await endpoint(repository, baseName);
            const head = await endpoint(repository, headName);
            const diff = await options.git(cwd, [
              "diff",
              "--name-status",
              "--no-ext-diff",
              "--no-textconv",
              base,
              head,
            ]);
            const range = baseName + ".." + headName;
            for (const file of parseNameStatus(diff))
              collected.push({ path: file.path, status: file.status, range });
          } catch (error) {
            const message = error instanceof Error ? error.message : "";
            if (
              message.includes("branch 不在") ||
              message.includes("unknown revision") ||
              message.includes("未知的修订")
            )
              return;
            throw error;
          }
        };
        await collect(scope.production, scope.staging);
        for (const branch of scope.branches) await collect(scope.production, branch);
        return mergeScriptCandidates(collected);
      },
    },
    {
      name: "show_file_diff",
      description:
        "读取单个相对路径在 base..head 的 unified diff，默认 production..staging。结果约 4KB 截断。只用于核对脚本候选，禁止绝对路径。",
      parameters: {
        ...OBJECT,
        properties: {
          repository: { type: "string" },
          path: { type: "string" },
          base: { type: "string" },
          head: { type: "string" },
        },
        required: ["repository", "path"],
      },
      execute: async (args) => {
        const repository = String(args.repository || "");
        const scope = options.ranges?.(repositoryId(repository));
        if (!scope) throw new Error("repository 不在本次审查中");
        const filePath = safeRelativePath(args.path);
        if (!filePath) throw new Error("path 无效");
        const cwd = dir(repository);
        const baseName =
          typeof args.base === "string" && args.base.trim() ? args.base : scope.production;
        const headName =
          typeof args.head === "string" && args.head.trim() ? args.head : scope.staging;
        const base = await endpoint(repository, baseName);
        const head = await endpoint(repository, headName);
        const diff = await options.git(cwd, [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--unified=3",
          base,
          head,
          "--",
          filePath,
        ]);
        const truncated = diff.length > MAX_SCRIPT_DIFF_CHARS;
        return {
          path: filePath,
          range: baseName + ".." + headName,
          truncated,
          diff: truncated ? diff.slice(0, MAX_SCRIPT_DIFF_CHARS) : diff,
        };
      },
    },
  ];
}
