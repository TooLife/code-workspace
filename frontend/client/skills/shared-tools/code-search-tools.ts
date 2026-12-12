import {
  findContractsAcrossRepos,
  findFilesAcrossRepos,
  readCodeSlice,
  searchCodeAcrossRepos,
  type AgentTool,
  type ContractKind,
  type EvidenceLedger,
  type MissingRepo,
  type SearchableRepo,
} from "../../runtime/index.ts";

const OBJECT = {
  type: "object",
  additionalProperties: false,
} as const;

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map((item) => String(item || "").trim()).filter(Boolean);
  return items.length ? items : undefined;
}

function resolveSingleRepo(repos: SearchableRepo[], name: unknown): SearchableRepo {
  const needle = String(name || "")
    .trim()
    .toLowerCase();
  if (!needle) throw new Error("请指定仓库别名 repo");
  const match = repos.find(
    (item) => item.alias.toLowerCase() === needle || item.id.toLowerCase() === needle,
  );
  if (!match) {
    throw new Error(
      `仓库「${String(name || "")}」不在本次本机可检索列表中，可用仓库：${repos.map((r) => r.alias).join("、") || "无"}`,
    );
  }
  return match;
}

function summarizeRepoForList(repo: SearchableRepo) {
  return {
    alias: repo.alias,
    source: repo.source,
    branch: repo.branch || "",
    head_sha: repo.headSha || "",
    compare_branch: repo.compareBranch,
    ...(repo.subpath ? { subpath: repo.subpath } : {}),
    has_profile: Boolean(repo.profile),
    ...(repo.profile
      ? {
          domain: repo.profile.domain,
          role: repo.profile.role,
          summary: repo.profile.summary.slice(0, 260),
          tech_stack: repo.profile.techStack,
          strong_hints: repo.profile.matchHints.strong,
          weak_hints: repo.profile.matchHints.weak,
          match_terms: repo.profile.matchTerms.slice(0, 20),
          entities: repo.profile.entities.slice(0, 15),
        }
      : {}),
  };
}

/**
 * Builds cross-repository read-only tools for the `/code-search` coordinator loop.
 * Every hit and file read is deterministically recorded in `ledger`.
 */
export function createCoordinatorSearchTools(options: {
  readyRepos: SearchableRepo[];
  missingRepos: MissingRepo[];
  ledger: EvidenceLedger;
  defaultRef?: string;
}): AgentTool[] {
  const { readyRepos, missingRepos, ledger, defaultRef } = options;
  return [
    {
      name: "list_repos",
      description:
        "列出本次可检索的本机仓库清单（含业务域、角色、画像摘要、匹配词、技术栈与分支）以及尚未克隆的仓库。",
      parameters: {
        ...OBJECT,
        properties: {
          keyword: { type: "string", description: "可选，按别名、业务域或摘要模糊过滤" },
        },
      },
      execute: async (args) => {
        const keyword = String(args.keyword || "")
          .trim()
          .toLowerCase();
        const filtered = readyRepos.filter((repo) => {
          if (!keyword) return true;
          const haystack = [
            repo.alias,
            repo.profile?.domain || "",
            repo.profile?.summary || "",
            ...(repo.profile?.matchTerms || []),
            ...(repo.profile?.matchHints.strong || []),
          ]
            .join(" ")
            .toLowerCase();
          return haystack.includes(keyword);
        });
        return {
          ready_count: filtered.length,
          total_ready: readyRepos.length,
          ready_repos: filtered.map(summarizeRepoForList),
          missing_repos: missingRepos.map((repo) => ({
            alias: repo.alias,
            reason: repo.reason,
            ...(repo.profile
              ? {
                  domain: repo.profile.domain,
                  strong_hints: repo.profile.matchHints.strong,
                }
              : {}),
          })),
        };
      },
    },
    {
      name: "search_code",
      description:
        "跨仓库或指定仓库检索代码内容（支持正则或字面量，底层走跨平台 git grep）。命中默认按文件折叠，超限时可缩小 repos/path_prefix/extensions。",
      parameters: {
        ...OBJECT,
        properties: {
          query: {
            type: "string",
            description: "检索词或 POSIX 扩展正则（例如 '预包装|prepack|pre_pack'）",
          },
          repos: {
            type: "array",
            items: { type: "string" },
            description: "可选，限定要检索的仓库别名数组；省略则搜索全部本机可检索仓库",
          },
          path_prefix: { type: "string", description: "可选，限定相对目录前缀" },
          extensions: {
            type: "array",
            items: { type: "string" },
            description: "可选，扩展名过滤，如 ['.java', '.xml', '.ts']",
          },
          case_sensitive: { type: "boolean", description: "是否区分大小写，默认 false" },
          fixed_string: { type: "boolean", description: "是否按字面量精确匹配，默认 false" },
          context_lines: { type: "integer", description: "可选，每条命中附带上下行数 0~2，默认 0" },
          ref: {
            type: "string",
            description: "可选，指定 Git 分支/引用（如 origin/production）直查而不切换工作区",
          },
          max_matches: { type: "integer", description: "最多返回条数 1~80，默认 40" },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const res = await searchCodeAcrossRepos(readyRepos, {
          query: String(args.query || ""),
          repos: stringArray(args.repos),
          pathPrefix: typeof args.path_prefix === "string" ? args.path_prefix : undefined,
          extensions: stringArray(args.extensions),
          caseSensitive: Boolean(args.case_sensitive),
          fixedString: Boolean(args.fixed_string),
          contextLines: typeof args.context_lines === "number" ? args.context_lines : 0,
          ref: typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : defaultRef,
          maxMatches: typeof args.max_matches === "number" ? args.max_matches : undefined,
        });
        for (const match of res.matches) {
          ledger.record({
            repo: match.repo,
            path: match.path,
            lineStart: match.line,
            lineEnd: match.line,
            source: "search",
          });
        }
        return res;
      },
    },
    {
      name: "find_contracts",
      description:
        "跨仓库检索跨模块静态契约（HTTP 路由与客户端、Feign/Dubbo/Proto RPC、RocketMQ/Kafka/RabbitMQ 生产消费、数据库表读写、核心类/枚举定义），用于多跳追踪上下游服务。",
      parameters: {
        ...OBJECT,
        properties: {
          query: {
            type: "string",
            description: "接口路径片段、Topic、表名、枚举/类名或关键词正则",
          },
          kind: {
            type: "string",
            enum: ["all", "http", "rpc", "mq", "db", "symbol"],
            description: "契约类型过滤，默认 all",
          },
          repos: {
            type: "array",
            items: { type: "string" },
            description: "可选，限定仓库别名数组",
          },
          path_prefix: { type: "string", description: "可选，限定目录前缀" },
          ref: { type: "string", description: "可选，指定 Git 分支/引用" },
          max_items: { type: "integer", description: "最多返回条数 1~80，默认 40" },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const res = await findContractsAcrossRepos(readyRepos, {
          query: String(args.query || ""),
          kind: (typeof args.kind === "string" ? args.kind : "all") as ContractKind | "all",
          repos: stringArray(args.repos),
          pathPrefix: typeof args.path_prefix === "string" ? args.path_prefix : undefined,
          ref: typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : defaultRef,
          maxItems: typeof args.max_items === "number" ? args.max_items : undefined,
        });
        for (const item of res.items) {
          ledger.record({
            repo: item.repo,
            path: item.path,
            lineStart: item.line,
            lineEnd: item.line,
            source: "contract",
          });
        }
        return res;
      },
    },
    {
      name: "read_code_slice",
      description:
        "按行范围读取指定仓库的源码片段（带 L 行号，单次最多 220 行 / 10KB），用于核实真实实现逻辑与跨模块调用细节。",
      parameters: {
        ...OBJECT,
        properties: {
          repo: { type: "string", description: "仓库别名" },
          path: { type: "string", description: "仓库内相对文件路径" },
          start_line: { type: "integer", description: "起始行号（从 1 开始），默认 1" },
          end_line: { type: "integer", description: "结束行号（默认 start_line + 119）" },
          ref: { type: "string", description: "可选，指定 Git 引用读取对应分支版本" },
        },
        required: ["repo", "path"],
      },
      execute: async (args) => {
        const repo = resolveSingleRepo(readyRepos, args.repo);
        const res = await readCodeSlice(repo, {
          path: String(args.path || ""),
          startLine: typeof args.start_line === "number" ? args.start_line : undefined,
          endLine: typeof args.end_line === "number" ? args.end_line : undefined,
          ref: typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : defaultRef,
        });
        ledger.record({
          repo: res.repo,
          path: res.path,
          lineStart: res.startLine,
          lineEnd: res.endLine,
          source: "slice",
        });
        return res;
      },
    },
    {
      name: "find_files",
      description: "按文件名关键词、扩展名或目录前缀检索仓库内的相对文件路径。",
      parameters: {
        ...OBJECT,
        properties: {
          query: { type: "string", description: "路径/文件名包含的关键字（不区分大小写）" },
          extensions: {
            type: "array",
            items: { type: "string" },
            description: "可选，扩展名过滤，例如 ['.java', '.tsx']",
          },
          path_prefix: { type: "string", description: "可选，起始相对目录" },
          repos: {
            type: "array",
            items: { type: "string" },
            description: "可选，限定仓库别名数组",
          },
          max_files: { type: "integer", description: "最多返回文件数 1~100，默认 60" },
        },
      },
      execute: async (args) => {
        const res = await findFilesAcrossRepos(readyRepos, {
          query: typeof args.query === "string" ? args.query : undefined,
          extensions: stringArray(args.extensions),
          pathPrefix: typeof args.path_prefix === "string" ? args.path_prefix : undefined,
          repos: stringArray(args.repos),
          maxFiles: typeof args.max_files === "number" ? args.max_files : undefined,
        });
        for (const item of res.files) {
          ledger.record({ repo: item.repo, path: item.path, source: "file" });
        }
        return res;
      },
    },
  ];
}

/**
 * Builds single-repository sandboxed tools exclusively for a repo-level Sub-Agent worker.
 * The worker cannot inspect files outside its assigned repository.
 */
export function createSingleRepoWorkerTools(options: {
  repo: SearchableRepo;
  ledger: EvidenceLedger;
  defaultRef?: string;
}): AgentTool[] {
  const { repo, ledger, defaultRef } = options;
  const scoped = [repo];
  return [
    {
      name: "search_code",
      description: `在仓库 ${repo.alias} 内按关键词或正则检索代码内容。`,
      parameters: {
        ...OBJECT,
        properties: {
          query: { type: "string", description: "检索词或 POSIX 扩展正则" },
          path_prefix: { type: "string", description: "可选，相对目录前缀" },
          extensions: {
            type: "array",
            items: { type: "string" },
            description: "可选，扩展名过滤",
          },
          case_sensitive: { type: "boolean" },
          fixed_string: { type: "boolean" },
          context_lines: { type: "integer", description: "每条命中附带上下行数 0~2，默认 0" },
          max_matches: { type: "integer", description: "最多返回条数 1~25，默认 20" },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const requestedMax =
          typeof args.max_matches === "number" ? Math.min(25, Math.max(1, args.max_matches)) : 20;
        const res = await searchCodeAcrossRepos(scoped, {
          query: String(args.query || ""),
          pathPrefix: typeof args.path_prefix === "string" ? args.path_prefix : undefined,
          extensions: stringArray(args.extensions),
          caseSensitive: Boolean(args.case_sensitive),
          fixedString: Boolean(args.fixed_string),
          contextLines: typeof args.context_lines === "number" ? args.context_lines : 0,
          ref: defaultRef,
          maxMatches: requestedMax,
        });
        for (const match of res.matches) {
          ledger.record({
            repo: match.repo,
            path: match.path,
            lineStart: match.line,
            lineEnd: match.line,
            source: "search",
          });
        }
        return res;
      },
    },
    {
      name: "find_contracts",
      description: `在仓库 ${repo.alias} 内检索 HTTP/RPC/MQ/DB 跨模块契约与核心符号定义。`,
      parameters: {
        ...OBJECT,
        properties: {
          query: { type: "string", description: "接口路径、Topic、表名或符号关键词" },
          kind: {
            type: "string",
            enum: ["all", "http", "rpc", "mq", "db", "symbol"],
          },
          path_prefix: { type: "string" },
          max_items: { type: "integer" },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const res = await findContractsAcrossRepos(scoped, {
          query: String(args.query || ""),
          kind: (typeof args.kind === "string" ? args.kind : "all") as ContractKind | "all",
          pathPrefix: typeof args.path_prefix === "string" ? args.path_prefix : undefined,
          ref: defaultRef,
          maxItems: typeof args.max_items === "number" ? args.max_items : 30,
        });
        for (const item of res.items) {
          ledger.record({
            repo: item.repo,
            path: item.path,
            lineStart: item.line,
            lineEnd: item.line,
            source: "contract",
          });
        }
        return res;
      },
    },
    {
      name: "read_code_slice",
      description: `按行范围读取仓库 ${repo.alias} 内的源码文件（带 L 行号）。`,
      parameters: {
        ...OBJECT,
        properties: {
          path: { type: "string", description: "仓库内相对文件路径" },
          start_line: { type: "integer" },
          end_line: { type: "integer" },
        },
        required: ["path"],
      },
      execute: async (args) => {
        const res = await readCodeSlice(repo, {
          path: String(args.path || ""),
          startLine: typeof args.start_line === "number" ? args.start_line : undefined,
          endLine: typeof args.end_line === "number" ? args.end_line : undefined,
          ref: defaultRef,
        });
        ledger.record({
          repo: res.repo,
          path: res.path,
          lineStart: res.startLine,
          lineEnd: res.endLine,
          source: "slice",
        });
        return res;
      },
    },
    {
      name: "find_files",
      description: `在仓库 ${repo.alias} 内按文件名或扩展名定位路径。`,
      parameters: {
        ...OBJECT,
        properties: {
          query: { type: "string" },
          extensions: { type: "array", items: { type: "string" } },
          path_prefix: { type: "string" },
          max_files: { type: "integer", description: "最多返回文件数 1~50，默认 30" },
        },
      },
      execute: async (args) => {
        const requestedMax =
          typeof args.max_files === "number" ? Math.min(50, Math.max(1, args.max_files)) : 30;
        const res = await findFilesAcrossRepos(scoped, {
          query: typeof args.query === "string" ? args.query : undefined,
          extensions: stringArray(args.extensions),
          pathPrefix: typeof args.path_prefix === "string" ? args.path_prefix : undefined,
          maxFiles: requestedMax,
        });
        for (const item of res.files) {
          ledger.record({ repo: item.repo, path: item.path, source: "file" });
        }
        return res;
      },
    },
  ];
}
