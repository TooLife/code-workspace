import { searchCodeAcrossRepos } from "./grep.ts";
import type {
  CodeMatch,
  ContractDirection,
  ContractEntry,
  ContractKind,
  ContractSearchOptions,
  ContractSearchResult,
  SearchableRepo,
} from "./types.ts";

const DEFAULT_MAX_CONTRACTS = 40;
const HARD_MAX_CONTRACTS = 80;

type ClassifiedContract = {
  kind: ContractKind;
  direction: ContractDirection;
  target: string;
  detail: string;
};

function firstQuoted(text: string): string {
  const match = text.match(/["'`]([^"'`\r\n]{1,140})["'`]/);
  return match?.[1]?.trim() || "";
}

function classifyHttp(block: string, lineText: string): ClassifiedContract | null {
  const springMapping = block.match(/@(Request|Get|Post|Put|Delete|Patch)Mapping\s*\(([^)]*)\)/i);
  if (springMapping) {
    const target = firstQuoted(springMapping[2] || "") || lineText.trim().slice(0, 100);
    return {
      kind: "http",
      direction: "provider",
      target,
      detail: `@${springMapping[1]}Mapping(${target})`,
    };
  }

  const pythonRoute = block.match(
    /@(?:router|app|bp)\.(get|post|put|delete|patch|api_route|route)\s*\(([^)]*)\)/i,
  );
  if (pythonRoute) {
    const target = firstQuoted(pythonRoute[2] || "") || lineText.trim().slice(0, 100);
    return {
      kind: "http",
      direction: "provider",
      target,
      detail: `${pythonRoute[1].toUpperCase()} ${target}`,
    };
  }

  const nodeRoute = block.match(
    /\b(?:app|router|fastify)\.(get|post|put|delete|patch)\s*\(\s*["'`]([^"'`]+)["'`]/i,
  );
  if (nodeRoute) {
    return {
      kind: "http",
      direction: "provider",
      target: nodeRoute[2]!,
      detail: `${nodeRoute[1]!.toUpperCase()} ${nodeRoute[2]}`,
    };
  }

  const feign = block.match(/@FeignClient\s*\(([^)]*)\)/i);
  if (feign) {
    const target = firstQuoted(feign[1] || "") || lineText.trim().slice(0, 100);
    return {
      kind: "http",
      direction: "consumer",
      target,
      detail: `@FeignClient(${feign[1]!.trim().slice(0, 100)})`,
    };
  }

  const clientCall = block.match(
    /\b(?:axios|request|http|client|api|fetch)\b[\s\S]{0,80}?["'`](\/[A-Za-z0-9_./:${}-]{2,120})["'`]/i,
  );
  if (clientCall) {
    return {
      kind: "http",
      direction: "consumer",
      target: clientCall[1]!,
      detail: lineText.trim().slice(0, 140),
    };
  }

  return null;
}

function classifyRpc(block: string, lineText: string, filePath: string): ClassifiedContract | null {
  const dubboService = block.match(/@(?:DubboService|Service)\b[^\n]*/);
  if (dubboService && /dubbo|rpc|facade|provider/i.test(block + " " + filePath)) {
    const iface =
      block.match(/\bclass\s+([A-Za-z0-9_]+)/)?.[1] ||
      block.match(/interfaceClass\s*=\s*([A-Za-z0-9_.]+)/)?.[1] ||
      lineText.trim().slice(0, 100);
    return {
      kind: "rpc",
      direction: "provider",
      target: iface,
      detail: lineText.trim().slice(0, 140),
    };
  }

  const dubboRef = block.match(/@(?:DubboReference|Reference)\b[^\n]*/);
  if (dubboRef) {
    const field =
      block.match(/\b([A-Z][A-Za-z0-9_]*(?:Service|Facade|Rpc|Client|Api))\b/)?.[1] ||
      lineText.trim().slice(0, 100);
    return {
      kind: "rpc",
      direction: "consumer",
      target: field,
      detail: lineText.trim().slice(0, 140),
    };
  }

  const feign = block.match(/@FeignClient\s*\(([^)]*)\)/i);
  if (feign) {
    const target =
      feign[1]!.match(/(?:name|value)\s*=\s*["']([^"']+)["']/)?.[1] ||
      firstQuoted(feign[1]!) ||
      lineText.trim().slice(0, 100);
    return {
      kind: "rpc",
      direction: "consumer",
      target,
      detail: `@FeignClient(${feign[1]!.trim().slice(0, 100)})`,
    };
  }

  if (filePath.endsWith(".proto")) {
    const rpc = block.match(/\b(?:service|rpc)\s+([A-Za-z0-9_]+)/);
    if (rpc) {
      return {
        kind: "rpc",
        direction: "reference",
        target: rpc[1]!,
        detail: lineText.trim().slice(0, 140),
      };
    }
  }

  return null;
}

function classifyMq(block: string, lineText: string): ClassifiedContract | null {
  const consumer = block.match(
    /@(RocketMQMessageListener|KafkaListener|RabbitListener|JmsListener|EventListener)\s*\(([^)]*)\)/i,
  );
  if (consumer) {
    const attrs = consumer[2] || "";
    const target =
      attrs.match(/(?:topic|topics|queues|value)\s*=\s*([^,)]+)/i)?.[1]?.trim() ||
      firstQuoted(attrs) ||
      lineText.trim().slice(0, 100);
    return {
      kind: "mq",
      direction: "consumer",
      target: target.replace(/^["'`]|["'`]$/g, ""),
      detail: `@${consumer[1]}(${attrs.trim().slice(0, 100)})`,
    };
  }

  const producer = block.match(
    /\b(?:convertAndSend|syncSend|asyncSend|sendOneWay|sendMessage|publishEvent|sendOrderly|produce|emit)\s*\(([^)]*)\)/i,
  );
  if (producer) {
    const firstArg = producer[1]!.split(",")[0]?.trim() || "";
    const target = firstQuoted(firstArg) || firstArg.slice(0, 100) || lineText.trim().slice(0, 100);
    return {
      kind: "mq",
      direction: "provider",
      target,
      detail: lineText.trim().slice(0, 140),
    };
  }

  const topicConst = lineText.match(
    /\b([A-Z0-9_]*(?:TOPIC|QUEUE|TAG|EVENT|CHANNEL)[A-Z0-9_]*)\b\s*[:=]\s*["'`]([^"'`]+)["'`]/i,
  );
  if (topicConst) {
    return {
      kind: "mq",
      direction: "reference",
      target: topicConst[2] || topicConst[1]!,
      detail: lineText.trim().slice(0, 140),
    };
  }

  return null;
}

function classifyDb(block: string, lineText: string, filePath: string): ClassifiedContract | null {
  const tableAnno = block.match(
    /(?:@TableName|@Table)\s*\(([^)]*)\)|__tablename__\s*=\s*["'`]([^"'`]+)["'`]/,
  );
  if (tableAnno) {
    const target = tableAnno[2] || firstQuoted(tableAnno[1] || "") || lineText.trim().slice(0, 100);
    return {
      kind: "db",
      direction: "provider",
      target,
      detail: lineText.trim().slice(0, 140),
    };
  }

  const lowerPath = filePath.toLowerCase();
  const isSqlLike =
    lowerPath.endsWith(".xml") ||
    lowerPath.endsWith(".sql") ||
    lowerPath.includes("mapper") ||
    /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i.test(lineText);
  if (isSqlLike) {
    const writeMatch = lineText.match(
      /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"]?([A-Za-z0-9_.]+)[`"]?/i,
    );
    if (writeMatch) {
      return {
        kind: "db",
        direction: "provider",
        target: writeMatch[1]!,
        detail: lineText.trim().slice(0, 140),
      };
    }
    const readMatch = lineText.match(/\b(?:FROM|JOIN)\s+[`"]?([A-Za-z0-9_.]+)[`"]?/i);
    if (readMatch) {
      return {
        kind: "db",
        direction: "consumer",
        target: readMatch[1]!,
        detail: lineText.trim().slice(0, 140),
      };
    }
  }

  return null;
}

function classifySymbol(lineText: string): ClassifiedContract | null {
  const decl = lineText.match(
    /\b(?:export\s+)?(?:default\s+)?(?:public\s+|private\s+|protected\s+)?(?:abstract\s+|final\s+|sealed\s+|data\s+|async\s+)?(class|interface|enum|record|type|struct|def|function)\s+([A-Za-z_][A-Za-z0-9_]*)/,
  );
  if (!decl) return null;
  return {
    kind: "symbol",
    direction: "provider",
    target: decl[2]!,
    detail: lineText.trim().slice(0, 140),
  };
}

function classifyMatch(
  match: CodeMatch,
  requestedKind: ContractKind | "all",
): ClassifiedContract[] {
  const block = [...(match.contextBefore || []), match.text, ...(match.contextAfter || [])].join(
    "\n",
  );
  const found: ClassifiedContract[] = [];
  const consider = (kind: ContractKind, candidate: ClassifiedContract | null) => {
    if (!candidate) return;
    if (requestedKind !== "all" && requestedKind !== kind) return;
    found.push(candidate);
  };

  consider("http", classifyHttp(block, match.text));
  consider("rpc", classifyRpc(block, match.text, match.path));
  consider("mq", classifyMq(block, match.text));
  consider("db", classifyDb(block, match.text, match.path));
  consider("symbol", classifySymbol(match.text));

  return found;
}

/**
 * Extracts cross-module contracts (HTTP routes/clients, RPC interfaces, MQ topics, DB tables,
 * and symbol definitions) across local repositories using cross-platform `git grep` recall +
 * deterministic JS regex classification.
 */
export async function findContractsAcrossRepos(
  repos: SearchableRepo[],
  options: ContractSearchOptions,
): Promise<ContractSearchResult> {
  const query = String(options.query || "").trim();
  if (!query) throw new Error("请提供契约检索词（如接口路径、Topic、表名或核心符号）");
  const kind: ContractKind | "all" = options.kind || "all";
  const maxItems = Math.min(
    HARD_MAX_CONTRACTS,
    Math.max(1, Math.floor(Number(options.maxItems) || DEFAULT_MAX_CONTRACTS)),
  );

  const searchRes = await searchCodeAcrossRepos(repos, {
    query,
    repos: options.repos,
    pathPrefix: options.pathPrefix,
    ref: options.ref,
    contextLines: 2,
    maxMatches: Math.min(80, maxItems * 2),
    maxPerFile: 6,
  });

  const items: ContractEntry[] = [];
  const seen = new Set<string>();
  let truncated = searchRes.truncated;

  for (const match of searchRes.matches) {
    const classified = classifyMatch(match, kind);
    for (const entry of classified) {
      const dedupeKey = `${match.repo}:${match.path}:${match.line}:${entry.kind}:${entry.target}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (items.length >= maxItems) {
        truncated = true;
        break;
      }
      items.push({
        repo: match.repo,
        path: match.path,
        line: match.line,
        kind: entry.kind,
        direction: entry.direction,
        target: entry.target,
        detail: entry.detail,
      });
    }
    if (items.length >= maxItems) break;
  }

  return {
    items,
    truncated,
    searchedRepos: searchRes.searchedRepos,
    timedOutRepos: searchRes.timedOutRepos,
    ...(searchRes.hint ? { hint: searchRes.hint } : {}),
  };
}
