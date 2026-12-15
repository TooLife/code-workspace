export type McpTransport = "stdio" | "http";

export type McpApprovalPolicy = "auto_readonly" | "always_confirm_writes" | "confirm_all";

export type McpServerConfig = {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  approvalPolicy?: McpApprovalPolicy;
  timeoutMs?: number;
};

export type PublicMcpServerConfig = Omit<McpServerConfig, "env" | "headers"> & {
  env?: Record<string, string>;
  headers?: Record<string, string>;
  secretEnvKeys?: string[];
  secretHeaderKeys?: string[];
};

export type McpToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpToolDefinition = {
  serverId: string;
  serverName: string;
  name: string;
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
};

export type McpServerDiscoveryResult = {
  serverId: string;
  serverName: string;
  ok: boolean;
  serverInfo?: { name?: string; version?: string };
  tools: McpToolDefinition[];
  latencyMs: number;
  checkedAt: string;
  error?: string;
};

export type McpCallToolResult = {
  isError: boolean;
  text: string;
  content: unknown[];
  structuredContent?: unknown;
};

const SECRET_KEY_PATTERN = /(?:token|key|secret|auth|password|passwd|cookie|credential)/i;

export function isSensitiveConfigKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

export function sanitizeMcpServerForPublic(config: McpServerConfig): PublicMcpServerConfig {
  const secretEnvKeys: string[] = [];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(config.env ?? {})) {
    if (isSensitiveConfigKey(k) && v) {
      secretEnvKeys.push(k);
      env[k] = "";
    } else {
      env[k] = v;
    }
  }
  const secretHeaderKeys: string[] = [];
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(config.headers ?? {})) {
    if (isSensitiveConfigKey(k) && v) {
      secretHeaderKeys.push(k);
      headers[k] = "";
    } else {
      headers[k] = v;
    }
  }
  return {
    id: config.id,
    name: config.name,
    enabled: config.enabled,
    transport: config.transport,
    ...(config.command !== undefined ? { command: config.command } : {}),
    ...(config.args !== undefined ? { args: [...config.args] } : {}),
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    ...(config.url !== undefined ? { url: config.url } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(secretEnvKeys.length ? { secretEnvKeys } : {}),
    ...(secretHeaderKeys.length ? { secretHeaderKeys } : {}),
    approvalPolicy: config.approvalPolicy || "always_confirm_writes",
    ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
  };
}

const READONLY_NAME_PATTERN =
  /^(?:get|list|search|query|find|read|fetch|describe|show|inspect|select|count|check|lookup|view|preview|explain|status|health)(?:[A-Z_-]|$)/i;
const WRITE_NAME_PATTERN =
  /(?:create|insert|update|upsert|patch|put|delete|remove|drop|truncate|alter|write|edit|save|send|post|publish|merge|push|commit|execute|run_mutation|apply|approve|close|archive|cancel|trigger|deploy)/i;
const SQL_TOOL_NAME_PATTERN =
  /(?:^|[_-])sql(?:$|[_-])|(?:^|[_-])(?:mysql|postgres|postgresql|pg|sqlite|clickhouse|tidb|oracle|mssql|db)[_-]?(?:query|exec|execute|run|statement)$/i;
const GENERIC_QUERY_TOOL_NAME_PATTERN = /^(?:execute_query|run_query|exec_query|query)$/i;
const SQL_DESCRIPTION_HINT_PATTERN =
  /\b(?:sql|mysql|postgres|postgresql|sqlite|select|dml|database)\b/i;
const SQL_ARG_KEY_SET = new Set(["query", "sql", "statement", "sql_query", "sql_statement"]);
const SQL_CONFIRM_KEYWORD_PATTERN = /\b(?:insert|update|delete|alter|drop)\b/i;

export type McpToolApprovalMode = "auto" | "sql_write_only" | "confirm";

function hasSqlArgSchema(inputSchema?: Record<string, unknown>): boolean {
  if (!inputSchema || typeof inputSchema !== "object") return true;
  const props = inputSchema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return true;
  const keys = Object.keys(props);
  if (keys.length === 0) return true;
  return keys.some((key) => SQL_ARG_KEY_SET.has(key.toLowerCase()));
}

/**
 * Identifies database SQL execution MCP tools (e.g. `execute_sql`, `run_sql`, `pg_query`)
 * whose confirmation requirement should be evaluated against the SQL statement itself.
 */
export function isSqlMcpTool(
  tool: Pick<McpToolDefinition, "name"> & {
    description?: string;
    inputSchema?: Record<string, unknown>;
  },
): boolean {
  if (!hasSqlArgSchema(tool.inputSchema)) return false;
  if (SQL_TOOL_NAME_PATTERN.test(tool.name)) return true;
  if (
    GENERIC_QUERY_TOOL_NAME_PATTERN.test(tool.name) &&
    SQL_DESCRIPTION_HINT_PATTERN.test(tool.description || "")
  ) {
    return true;
  }
  return false;
}

export function extractSqlFromMcpArgs(args: Record<string, unknown>): string | null {
  for (const [key, value] of Object.entries(args)) {
    if (SQL_ARG_KEY_SET.has(key.toLowerCase()) && typeof value === "string") {
      return value;
    }
  }
  return null;
}

/**
 * Strips SQL comments (preserving the inner body of MySQL conditional executable comments),
 * quoted string literals, and quoted identifiers so keyword matching avoids false positives.
 */
export function stripSqlCommentsAndLiterals(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-line comments: -- ... or # ...
    if ((ch === "-" && next === "-") || ch === "#") {
      i += ch === "-" ? 2 : 1;
      while (i < n && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }

    // Block comments: /* ... */ (keep inner body of MySQL executable comments /*!50000 ... */)
    if (ch === "/" && next === "*") {
      if (sql[i + 2] === "!") {
        i += 3;
        const verMatch = sql.slice(i, i + 6).match(/^\d{5}/);
        if (verMatch) i += verMatch[0].length;
        out += " ";
        continue;
      }
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      out += " ";
      continue;
    }

    // Closing delimiter of an unwrapped MySQL executable comment
    if (ch === "*" && next === "/") {
      i += 2;
      out += " ";
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (sql[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }

    // Double-quoted identifier / string
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (sql[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }

    // Backtick-quoted identifier (MySQL)
    if (ch === "`") {
      i += 1;
      while (i < n) {
        if (sql[i] === "`") {
          if (sql[i + 1] === "`") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }

    // PostgreSQL dollar-quoted string ($tag$...$tag$)
    if (ch === "$") {
      const dollarTag = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (dollarTag) {
        const tag = dollarTag[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        out += " ";
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Only INSERT, UPDATE, DELETE, ALTER, and DROP statements require user confirmation;
 * all other SQL statements (SELECT, SHOW, DESCRIBE, EXPLAIN, etc.) execute automatically.
 */
export function sqlRequiresConfirmation(sql: string): boolean {
  const stripped = stripSqlCommentsAndLiterals(sql);
  return SQL_CONFIRM_KEYWORD_PATTERN.test(stripped);
}

/**
 * Determines whether an MCP tool is statically read-only based on ToolAnnotations and name.
 */
export function isMcpToolReadOnly(
  tool: Pick<McpToolDefinition, "name" | "annotations">,
  policy: McpApprovalPolicy = "always_confirm_writes",
): boolean {
  if (policy === "confirm_all") return false;
  if (tool.annotations?.destructiveHint === true) return false;
  if (tool.annotations?.readOnlyHint === true) return true;
  if (tool.annotations?.readOnlyHint === false) return false;
  if (WRITE_NAME_PATTERN.test(tool.name)) return false;
  if (READONLY_NAME_PATTERN.test(tool.name)) return true;
  return false;
}

export function getMcpToolApprovalMode(
  tool: Pick<McpToolDefinition, "name" | "annotations"> & {
    description?: string;
    inputSchema?: Record<string, unknown>;
  },
  policy: McpApprovalPolicy = "always_confirm_writes",
): McpToolApprovalMode {
  if (policy === "confirm_all") return "confirm";
  if (isSqlMcpTool(tool)) return "sql_write_only";
  return isMcpToolReadOnly(tool, policy) ? "auto" : "confirm";
}

/**
 * Evaluates whether a specific MCP tool invocation requires explicit HITL confirmation.
 * For SQL tools, only INSERT / UPDATE / DELETE / ALTER / DROP require confirmation.
 */
export function mcpToolCallRequiresApproval(
  tool: Pick<McpToolDefinition, "name" | "annotations"> & {
    description?: string;
    inputSchema?: Record<string, unknown>;
  },
  args: Record<string, unknown>,
  policy: McpApprovalPolicy = "always_confirm_writes",
): boolean {
  if (policy === "confirm_all") return true;
  if (isSqlMcpTool(tool)) {
    const sql = extractSqlFromMcpArgs(args);
    if (sql === null) return true;
    return sqlRequiresConfirmation(sql);
  }
  return !isMcpToolReadOnly(tool, policy);
}

export function qualifyMcpToolName(serverId: string, toolName: string): string {
  const safeServer = serverId.replace(/[^A-Za-z0-9_-]/g, "_");
  const safeTool = toolName.replace(/[^A-Za-z0-9_.:-]/g, "_");
  return `mcp__${safeServer}__${safeTool}`;
}
