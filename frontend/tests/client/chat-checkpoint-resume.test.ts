import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { writeState } from "../../client/state.ts";
import { formatActionCardsForHistory } from "../../client/agent-action-executor.ts";
import {
  getMcpToolApprovalMode,
  isSqlMcpTool,
  mcpToolCallRequiresApproval,
  sqlRequiresConfirmation,
} from "../../client/runtime/index.ts";

function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function createMockMysqlMcpScript(home: string): string {
  const scriptPath = path.join(home, "mock-mysql-mcp.mjs");
  fs.writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  if (req.id === undefined || req.id === null) return;
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-mysql-mcp", version: "1.0.0" },
      },
    }) + "\\n");
    return;
  }
  if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "get_schema_info",
            description: "Get schema metadata",
            inputSchema: { type: "object", properties: { table_name: { type: "string" } } },
            annotations: { readOnlyHint: true },
          },
          {
            name: "execute_sql",
            description: "Execute a SQL statement against MySQL",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
          },
        ],
      },
    }) + "\\n");
    return;
  }
  if (req.method === "tools/call") {
    const toolName = req.params?.name;
    const query = String(req.params?.arguments?.query || "");
    if (toolName === "get_schema_info") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "Query executed successfully. No results returned." }] },
      }) + "\\n");
      return;
    }
    if (toolName === "execute_sql") {
      let text = "EMPTY";
      if (/SHOW\\s+DATABASES/i.test(query)) {
        text = "Database\\nerp2basedata_full\\nerp2order2_full";
      } else if (/^\\s*UPDATE\\b/i.test(query)) {
        text = "Query OK, 1 row affected (base_unit updated)";
      } else if (/^\\s*ALTER\\b/i.test(query)) {
        text = "Query OK, 0 rows affected (table altered)";
      } else if (/100041/.test(query)) {
        text = "goods_code\\tgoods_name\\tbase_unit\\n100041\\t进口红富士苹果\\tkg";
      }
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text }] },
      }) + "\\n");
      return;
    }
  }
});
`,
    "utf8",
  );
  return scriptPath;
}

test("SQL MCP 审批分级：仅 INSERT/UPDATE/DELETE/ALTER/DROP 需确认，其余查询语句一律自动执行", () => {
  const sqlTool = {
    name: "execute_sql",
    description: "Execute a SQL statement against MySQL",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  };
  assert.equal(isSqlMcpTool(sqlTool), true);
  assert.equal(getMcpToolApprovalMode(sqlTool, "always_confirm_writes"), "sql_write_only");
  assert.equal(getMcpToolApprovalMode(sqlTool, "confirm_all"), "confirm");

  // Auto-executed statements (must NOT require confirmation)
  const autoQueries = [
    "SELECT goods_code, base_unit FROM erp2basedata_full.bas_goods WHERE goods_code = '100041'",
    "SHOW DATABASES",
    "SHOW TABLES FROM erp2basedata_full",
    "SHOW CREATE TABLE erp2basedata_full.bas_goods",
    "DESCRIBE erp2basedata_full.bas_goods",
    "EXPLAIN SELECT * FROM bas_goods",
    "WITH g AS (SELECT * FROM bas_goods) SELECT * FROM g LIMIT 10",
    "SELECT update_time, deleted, is_deleted, insert_by, alter_flag, drop_reason FROM bas_goods",
    "SELECT * FROM bas_goods WHERE remark = 'delete update insert alter drop'",
    "SELECT `update`, `delete`, `insert`, `alter`, `drop` FROM `bas_goods`",
    'SELECT "update", "delete" FROM "bas_goods"',
    "SELECT * FROM bas_goods -- drop old table\n# insert hint\n/* alter column */ WHERE id = 1",
    "SELECT $$DROP TABLE bas_goods$$ AS literal_text",
  ];
  for (const query of autoQueries) {
    assert.equal(sqlRequiresConfirmation(query), false, `查询语句不应触发确认: ${query}`);
    assert.equal(
      mcpToolCallRequiresApproval(sqlTool, { query }, "always_confirm_writes"),
      false,
      `always_confirm_writes 下查询应自动执行: ${query}`,
    );
    assert.equal(
      mcpToolCallRequiresApproval(sqlTool, { query }, "auto_readonly"),
      false,
      `auto_readonly 下查询应自动执行: ${query}`,
    );
  }

  // Write/DDL statements (MUST require confirmation)
  const confirmQueries = [
    "INSERT INTO bas_goods (goods_code) VALUES ('100041')",
    "UPDATE bas_goods SET base_unit = 'g' WHERE goods_code = '100041'",
    "DELETE FROM bas_goods WHERE goods_code = '100041'",
    "ALTER TABLE bas_goods ADD COLUMN remark VARCHAR(64)",
    "DROP TABLE bas_goods",
    "drop index idx_goods on bas_goods",
    "-- 修正数据\n  update bas_goods set base_unit = 'kg' where id = 1",
    "/* bulk clean */ DELETE FROM bas_goods WHERE id = 1",
    "WITH targets AS (SELECT id FROM bas_goods) DELETE FROM bas_goods WHERE id IN (SELECT id FROM targets)",
    "SELECT 1; DROP TABLE bas_goods",
    "SELECT /*!50000 DROP TABLE bas_goods */ 1",
  ];
  for (const query of confirmQueries) {
    assert.equal(sqlRequiresConfirmation(query), true, `写/DDL 语句必须触发确认: ${query}`);
    assert.equal(
      mcpToolCallRequiresApproval(sqlTool, { query }, "always_confirm_writes"),
      true,
      `always_confirm_writes 下写/DDL 必须确认: ${query}`,
    );
  }

  // Fail closed when SQL argument is missing or policy is confirm_all
  assert.equal(mcpToolCallRequiresApproval(sqlTool, {}, "always_confirm_writes"), true);
  assert.equal(mcpToolCallRequiresApproval(sqlTool, { query: "SELECT 1" }, "confirm_all"), true);
});

test("数据库只读查询（SHOW/SELECT）全程自动直执不中断，单轮即可完成多步查库答复", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-sql-auto-read-"));
  const mcpScript = createMockMysqlMcpScript(home);
  const messages: unknown[] = [];

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-auto") {
      return json(200, { id: "s-auto", title: "查询100041商品基础单位", pinned: false, messages });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-auto") {
      return json(200, { id: "s-auto", title: "查询100041商品基础单位" });
    }
    if (req.method === "POST" && url === "/api/chats/s-auto/messages") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const msg = {
        id: `msg-${messages.length + 1}`,
        session_id: "s-auto",
        seq: messages.length + 1,
        role: parsed.role,
        content_md: parsed.content_md || "",
        mentions: [],
        steps: parsed.steps || [],
        status: parsed.status || "completed",
        error_message: parsed.error_message || "",
        action_cards: parsed.action_cards || [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      messages.push(msg);
      return json(201, msg);
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llm = await startHttpServer((_req, body, res) => {
    const parsed = JSON.parse(body) as {
      messages: Array<{ role: string; content?: string }>;
    };
    const toolMsgs = parsed.messages.filter((m) => m.role === "tool");
    res.writeHead(200, { "Content-Type": "application/json" });

    if (toolMsgs.length === 0) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-show-dbs",
                    type: "function",
                    function: {
                      name: "mcp__erp-mysql-test__execute_sql",
                      arguments: JSON.stringify({ query: "SHOW DATABASES" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      );
      return;
    }

    const lastTool = toolMsgs[toolMsgs.length - 1]?.content || "";
    if (toolMsgs.length === 1 && lastTool.includes("erp2basedata_full")) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-select-goods",
                    type: "function",
                    function: {
                      name: "mcp__erp-mysql-test__execute_sql",
                      arguments: JSON.stringify({
                        query:
                          "SELECT goods_code, goods_name, base_unit FROM erp2basedata_full.bas_goods WHERE goods_code = '100041'",
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 160, completion_tokens: 28 },
        }),
      );
      return;
    }

    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: lastTool.includes("kg")
                ? "商品 100041（进口红富士苹果）的基础单位是 `kg`。"
                : `未查询到结果：${lastTool}`,
            },
          },
        ],
        usage: { prompt_tokens: 220, completion_tokens: 22 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "gpt-4.1", apiKey: "sk-test" },
      mcpServers: [
        {
          id: "erp-mysql-test",
          name: "erp-mysql-test",
          enabled: true,
          transport: "stdio",
          command: process.execPath,
          args: [mcpScript],
          approvalPolicy: "always_confirm_writes",
        },
      ],
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    const turnRes = await fetch(`${address}/local/agent/sessions/s-auto/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "查询100041商品的基础单位" }),
    });
    assert.equal(turnRes.status, 200);
    const sse = await turnRes.text();
    assert.match(sse, /进口红富士苹果/);
    assert.match(sse, /kg/);
    const assistantMsg = messages.find((m) => (m as { role?: string }).role === "assistant") as
      { action_cards?: unknown[]; content_md?: string } | undefined;
    assert.ok(assistantMsg);
    assert.equal(
      assistantMsg.action_cards?.length ?? 0,
      0,
      "纯 SHOW/SELECT 查询不应生成任何确认卡片",
    );
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("真 Checkpointer 断点恢复：写 SQL（UPDATE/ALTER）触发审批中断落盘、确认后自动恢复并穿插只读 SELECT 直执", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-chat-checkpoint-"));
  const mcpScript = createMockMysqlMcpScript(home);
  const executedQueries: string[] = [];

  type StoredCard = {
    id: string;
    session_id: string;
    message_id: string;
    intent: string;
    title: string;
    status: string;
    payload: Record<string, unknown>;
    preview: Record<string, unknown>;
    result: Record<string, unknown>;
    error_message: string;
    created_at: string;
    updated_at: string;
  };
  type StoredMsg = {
    id: string;
    session_id: string;
    seq: number;
    role: "user" | "assistant";
    content_md: string;
    mentions: unknown[];
    steps: unknown[];
    status: string;
    error_message: string;
    action_cards: StoredCard[];
    created_at: string;
    updated_at: string;
  };

  const messages: StoredMsg[] = [];
  const cards = new Map<string, StoredCard>();
  let cardSeq = 0;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-sql") {
      return json(200, {
        id: "s-sql",
        title: "查询100041商品基础单位",
        pinned: false,
        messages,
      });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-sql") {
      return json(200, { id: "s-sql", title: "查询100041商品基础单位" });
    }
    if (req.method === "POST" && url === "/api/chats/s-sql/messages") {
      const parsed = JSON.parse(body) as {
        role: "user" | "assistant";
        content_md?: string;
        steps?: unknown[];
        status?: string;
        error_message?: string;
        action_cards?: Array<{
          intent: string;
          title: string;
          payload: Record<string, unknown>;
          preview: Record<string, unknown>;
        }>;
      };
      const now = new Date().toISOString();
      const msgId = `msg-${messages.length + 1}`;
      const createdCards: StoredCard[] = (parsed.action_cards ?? []).map((item) => {
        cardSeq += 1;
        const card: StoredCard = {
          id: `card-${cardSeq}`,
          session_id: "s-sql",
          message_id: msgId,
          intent: item.intent,
          title: item.title,
          status: "pending",
          payload: item.payload || {},
          preview: item.preview || {},
          result: {},
          error_message: "",
          created_at: now,
          updated_at: now,
        };
        cards.set(card.id, card);
        return card;
      });
      const msg: StoredMsg = {
        id: msgId,
        session_id: "s-sql",
        seq: messages.length + 1,
        role: parsed.role,
        content_md: parsed.content_md || "",
        mentions: [],
        steps: parsed.steps || [],
        status: parsed.status || "completed",
        error_message: parsed.error_message || "",
        action_cards: createdCards,
        created_at: now,
        updated_at: now,
      };
      messages.push(msg);
      return json(201, msg);
    }
    const cardMatch = url.match(/^\/api\/chats\/actions\/([^/?]+)$/);
    if (cardMatch) {
      const cardId = decodeURIComponent(cardMatch[1]);
      const card = cards.get(cardId);
      if (!card) return json(404, { message: "not found" });
      if (req.method === "GET") return json(200, card);
      if (req.method === "PATCH") {
        const patch = JSON.parse(body) as Partial<StoredCard>;
        Object.assign(card, patch, { updated_at: new Date().toISOString() });
        if (card.status === "succeeded" && typeof card.payload?.arguments === "object") {
          const q = (card.payload.arguments as { query?: string }).query;
          if (q) executedQueries.push(q);
        }
        return json(200, card);
      }
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  // Mock LLM simulating mixed SQL flow across 2 write HITL checkpoints + auto-executed SELECT:
  // Round 1: get_schema_info({}) -> empty (auto)
  // Round 2: execute_sql("UPDATE ... SET base_unit='g' ...") -> INTERRUPT #1
  // [User confirms card-1 -> RESUME #1 -> LLM sees UPDATE result in role="tool"]
  // Round 3: execute_sql("SELECT ... WHERE goods_code='100041'") -> AUTO-EXECUTED (no interrupt!)
  // Round 4: execute_sql("ALTER TABLE erp2basedata_full.bas_goods ADD COLUMN unit_note VARCHAR(32)") -> INTERRUPT #2
  // [User confirms card-2 -> RESUME #2 -> LLM sees ALTER result in role="tool"]
  // Round 5: Final answer combining SELECT (进口红富士苹果 / kg) & ALTER completion.
  const llmRequests: Array<{
    messages: Array<{ role: string; content?: string; tool_call_id?: string }>;
  }> = [];
  const llm = await startHttpServer((_req, body, res) => {
    const parsed = JSON.parse(body) as {
      messages: Array<{ role: string; content?: string; tool_call_id?: string }>;
    };
    llmRequests.push({ messages: parsed.messages });
    const toolMsgs = parsed.messages.filter((m) => m.role === "tool");

    res.writeHead(200, { "Content-Type": "application/json" });
    if (toolMsgs.length === 0) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-schema",
                    type: "function",
                    function: { name: "mcp__erp-mysql-test__get_schema_info", arguments: "{}" },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 20 },
        }),
      );
      return;
    }

    const lastTool = toolMsgs[toolMsgs.length - 1]?.content || "";
    if (toolMsgs.length === 1 && lastTool.includes("No results returned")) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-update-goods",
                    type: "function",
                    function: {
                      name: "mcp__erp-mysql-test__execute_sql",
                      arguments: JSON.stringify({
                        query:
                          "UPDATE erp2basedata_full.bas_goods SET base_unit = 'kg' WHERE goods_code = '100041'",
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 180, completion_tokens: 25 },
        }),
      );
      return;
    }

    if (lastTool.includes("base_unit updated")) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-select-verify",
                    type: "function",
                    function: {
                      name: "mcp__erp-mysql-test__execute_sql",
                      arguments: JSON.stringify({
                        query:
                          "SELECT goods_code, goods_name, base_unit FROM erp2basedata_full.bas_goods WHERE goods_code = '100041'",
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 240, completion_tokens: 30 },
        }),
      );
      return;
    }

    if (lastTool.includes("进口红富士苹果") && lastTool.includes("kg")) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-alter-table",
                    type: "function",
                    function: {
                      name: "mcp__erp-mysql-test__execute_sql",
                      arguments: JSON.stringify({
                        query:
                          "ALTER TABLE erp2basedata_full.bas_goods ADD COLUMN unit_note VARCHAR(32)",
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 280, completion_tokens: 30 },
        }),
      );
      return;
    }

    if (lastTool.includes("table altered")) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "已完成变更并核实：商品 100041（进口红富士苹果）的基础单位是 `kg`。",
              },
            },
          ],
          usage: { prompt_tokens: 320, completion_tokens: 24 },
        }),
      );
      return;
    }

    res.end(
      JSON.stringify({
        choices: [{ message: { content: `未命中预期工具结果：${lastTool.slice(0, 120)}` } }],
        usage: { prompt_tokens: 200, completion_tokens: 20 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "gpt-4.1", apiKey: "sk-test" },
      mcpServers: [
        {
          id: "erp-mysql-test",
          name: "erp-mysql-test",
          enabled: true,
          transport: "stdio",
          command: process.execPath,
          args: [mcpScript],
          approvalPolicy: "always_confirm_writes",
        },
      ],
    },
    home,
  );

  const app = await buildClient({ apiOrigin: backend.origin, home });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });

  try {
    // 1. Initial turn: executes read-only get_schema_info, then INTERRUPTS before execute_sql("SHOW DATABASES")
    const turnRes = await fetch(`${address}/local/agent/sessions/s-sql/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "查询100041商品的基础单位" }),
    });
    assert.equal(turnRes.status, 200);
    await turnRes.text();

    assert.equal(
      llmRequests.length,
      2,
      "中断前仅应跑 2 轮 LLM，不应伪造 proposal_ready 进入第 3 轮",
    );
    const firstCard = cards.get("card-1");
    assert.ok(firstCard, "应生成第一张 call_mcp_tool 确认卡片");
    assert.equal(firstCard.intent, "call_mcp_tool");
    const threadId = String(firstCard.preview.checkpoint_thread_id || "");
    assert.ok(threadId.length > 0, "卡片 preview 必须绑定 checkpoint_thread_id");

    // Verify real FileCheckpointer persisted interrupted checkpoint on disk
    const cpRes1 = await fetch(
      `${address}/local/agent/checkpoints/${encodeURIComponent(threadId)}`,
    );
    assert.equal(cpRes1.status, 200, "磁盘 Checkpointer 必须已持久化中断线程");
    const cpBody1 = (await cpRes1.json()) as {
      checkpoints: Array<{ status: string; nodeId: string }>;
    };
    assert.equal(cpBody1.checkpoints[cpBody1.checkpoints.length - 1]?.status, "interrupted");

    // 2. Confirm card-1 -> executes UPDATE
    const exec1 = await fetch(`${address}/local/agent/actions/card-1/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(exec1.status, 200);
    const exec1Card = (await exec1.json()) as StoredCard;
    assert.equal(exec1Card.status, "succeeded");
    assert.match(String(exec1Card.result.text || ""), /base_unit updated/);

    // Verify formatActionCardsForHistory also preserves call_mcp_tool output text
    const historyText = formatActionCardsForHistory([exec1Card]);
    assert.match(
      historyText,
      /base_unit updated/,
      "历史卡片上下文必须保留 call_mcp_tool 真实返回文本",
    );

    // 3. Resume from checkpoint #1 -> LLM sees UPDATE result -> runs SELECT (auto-executed!) -> proposes ALTER -> INTERRUPT #2
    const resume1 = await fetch(`${address}/local/agent/sessions/s-sql/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId, cardId: "card-1" }),
    });
    assert.equal(resume1.status, 200, "断点恢复端点 /resume 应成功流式续跑");
    await resume1.text();

    assert.equal(
      llmRequests.length,
      4,
      "第一次恢复后应自动直执 SELECT 并进入第 4 轮规划 ALTER 后中断",
    );
    const thirdReqTools = llmRequests[2]!.messages.filter((m) => m.role === "tool");
    assert.ok(
      thirdReqTools.some(
        (m) =>
          m.tool_call_id === "tc-update-goods" && String(m.content).includes("base_unit updated"),
      ),
      "断点恢复后必须把真实 UPDATE 结果精准回填到原 tool_call_id",
    );

    const secondCard = cards.get("card-2");
    assert.ok(
      secondCard,
      "恢复后 Planner 应为 ALTER 语句生成 card-2（而中间的 SELECT 已自动执行）",
    );
    assert.equal(
      secondCard.preview.checkpoint_thread_id,
      threadId,
      "第二次中断必须复用同一 Checkpointer threadId",
    );

    // 4. Confirm card-2 -> executes goods query -> Resume #2 -> completes with final answer!
    const exec2 = await fetch(`${address}/local/agent/actions/card-2/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(exec2.status, 200);

    const resume2 = await fetch(`${address}/local/agent/sessions/s-sql/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId, cardId: "card-2" }),
    });
    assert.equal(resume2.status, 200);
    const resume2Sse = await resume2.text();
    assert.match(resume2Sse, /进口红富士苹果/);
    assert.match(resume2Sse, /kg/);

    // Verify final checkpoint status is completed and full chain is recorded on disk
    const cpRes2 = await fetch(
      `${address}/local/agent/checkpoints/${encodeURIComponent(threadId)}`,
    );
    assert.equal(cpRes2.status, 200);
    const cpBody2 = (await cpRes2.json()) as {
      checkpoints: Array<{ status: string; resumed?: boolean }>;
    };
    assert.equal(cpBody2.checkpoints[cpBody2.checkpoints.length - 1]?.status, "completed");
    assert.ok(
      cpBody2.checkpoints.filter((c) => c.status === "interrupted").length >= 2,
      "同一 threadId 应记录两次 HITL 中断检查点并连续恢复直至 completed",
    );
    assert.ok(cpBody2.checkpoints.some((c) => c.resumed === true));
    assert.equal(executedQueries.length, 2);
  } finally {
    await app.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("真 Checkpointer 断点恢复边界：跨进程重启持久化恢复、修改参数回填、同轮并行双卡分步审批与取消卡片回填", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-chat-cp-edge-"));
  const mcpScript = createMockMysqlMcpScript(home);

  type StoredCard = {
    id: string;
    session_id: string;
    message_id: string;
    intent: string;
    title: string;
    status: string;
    payload: Record<string, unknown>;
    preview: Record<string, unknown>;
    result: Record<string, unknown>;
    error_message: string;
    created_at: string;
    updated_at: string;
  };
  type StoredMsg = {
    id: string;
    session_id: string;
    seq: number;
    role: "user" | "assistant";
    content_md: string;
    mentions: unknown[];
    steps: unknown[];
    status: string;
    error_message: string;
    action_cards: StoredCard[];
    created_at: string;
    updated_at: string;
  };

  const messages: StoredMsg[] = [];
  const cards = new Map<string, StoredCard>();
  let cardSeq = 0;

  const backend = await startHttpServer((req, body, res) => {
    const url = req.url || "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url === "/api/chats/s-edge") {
      return json(200, { id: "s-edge", title: "并行审批与重启恢复", pinned: false, messages });
    }
    if (req.method === "PATCH" && url === "/api/chats/s-edge") {
      return json(200, { id: "s-edge", title: "并行审批与重启恢复" });
    }
    if (req.method === "POST" && url === "/api/chats/s-edge/messages") {
      const parsed = JSON.parse(body) as {
        role: "user" | "assistant";
        content_md?: string;
        steps?: unknown[];
        status?: string;
        error_message?: string;
        action_cards?: Array<{
          intent: string;
          title: string;
          payload: Record<string, unknown>;
          preview: Record<string, unknown>;
        }>;
      };
      const now = new Date().toISOString();
      const msgId = `msg-${messages.length + 1}`;
      const createdCards: StoredCard[] = (parsed.action_cards ?? []).map((item) => {
        cardSeq += 1;
        const card: StoredCard = {
          id: `edge-card-${cardSeq}`,
          session_id: "s-edge",
          message_id: msgId,
          intent: item.intent,
          title: item.title,
          status: "pending",
          payload: item.payload || {},
          preview: item.preview || {},
          result: {},
          error_message: "",
          created_at: now,
          updated_at: now,
        };
        cards.set(card.id, card);
        return card;
      });
      const msg: StoredMsg = {
        id: msgId,
        session_id: "s-edge",
        seq: messages.length + 1,
        role: parsed.role,
        content_md: parsed.content_md || "",
        mentions: [],
        steps: parsed.steps || [],
        status: parsed.status || "completed",
        error_message: parsed.error_message || "",
        action_cards: createdCards,
        created_at: now,
        updated_at: now,
      };
      messages.push(msg);
      return json(201, msg);
    }
    const cardMatch = url.match(/^\/api\/chats\/actions\/([^/?]+)$/);
    if (cardMatch) {
      const cardId = decodeURIComponent(cardMatch[1]);
      const card = cards.get(cardId);
      if (!card) return json(404, { message: "not found" });
      if (req.method === "GET") return json(200, card);
      if (req.method === "PATCH") {
        Object.assign(card, JSON.parse(body) as Partial<StoredCard>, {
          updated_at: new Date().toISOString(),
        });
        return json(200, card);
      }
    }
    return json(200, { items: [], total: 0, page: 1, page_size: 100 });
  });

  const llmCalls: Array<{ toolMessages: Array<{ tool_call_id?: string; content?: string }> }> = [];
  const llm = await startHttpServer((_req, body, res) => {
    const parsed = JSON.parse(body) as {
      messages: Array<{ role: string; tool_call_id?: string; content?: string }>;
    };
    const toolMessages = parsed.messages
      .filter((m) => m.role === "tool")
      .map((m) => ({ tool_call_id: m.tool_call_id, content: m.content }));
    llmCalls.push({ toolMessages });
    res.writeHead(200, { "Content-Type": "application/json" });
    if (llmCalls.length === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-a",
                    type: "function",
                    function: {
                      name: "mcp__erp-mysql-test__execute_sql",
                      arguments: JSON.stringify({
                        query: "UPDATE bas_goods SET base_unit = 'g' WHERE goods_code = '100041'",
                      }),
                    },
                  },
                  {
                    id: "tc-b",
                    type: "function",
                    function: {
                      name: "mcp__erp-mysql-test__execute_sql",
                      arguments: JSON.stringify({ query: "DELETE FROM danger_table" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 150, completion_tokens: 30 },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: "已收到用户修改后的商品查询结果，并尊重取消第二条语句的决定。",
            },
          },
        ],
        usage: { prompt_tokens: 260, completion_tokens: 24 },
      }),
    );
  });

  writeState(
    {
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: { baseUrl: llm.origin, model: "gpt-4.1", apiKey: "sk-test" },
      mcpServers: [
        {
          id: "erp-mysql-test",
          name: "erp-mysql-test",
          enabled: true,
          transport: "stdio",
          command: process.execPath,
          args: [mcpScript],
          approvalPolicy: "always_confirm_writes",
        },
      ],
    },
    home,
  );

  const app1 = await buildClient({ apiOrigin: backend.origin, home });
  const addr1 = await app1.listen({ port: 0, host: "127.0.0.1" });
  let app2: Awaited<ReturnType<typeof buildClient>> | null = null;

  try {
    // 1. Turn emits 2 parallel call_mcp_tool approvals -> interrupts once with both pending
    const turnRes = await fetch(`${addr1}/local/agent/sessions/s-edge/turns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "并发执行两条 SQL" }),
    });
    assert.equal(turnRes.status, 200);
    await turnRes.text();
    assert.equal(llmCalls.length, 1);

    const cardA = cards.get("edge-card-1");
    const cardB = cards.get("edge-card-2");
    assert.ok(cardA && cardB);
    const threadId = String(cardA.preview.checkpoint_thread_id || "");
    assert.ok(threadId.length > 0);
    assert.equal(cardB.preview.checkpoint_thread_id, threadId);

    // 2. Simulate full client process restart before user confirms anything!
    await app1.close();
    app2 = await buildClient({ apiOrigin: backend.origin, home });
    const addr2 = await app2.listen({ port: 0, host: "127.0.0.1" });

    // 3. Approve cardA with user-modified SQL query, then call resume while cardB is still pending
    const execA = await fetch(`${addr2}/local/agent/actions/edge-card-1/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        payload: {
          ...cardA.payload,
          arguments: { query: "SELECT base_unit FROM bas_goods WHERE goods_code='100041'" },
        },
      }),
    });
    assert.equal(execA.status, 200);

    const partialResume = await fetch(`${addr2}/local/agent/sessions/s-edge/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId, cardId: "edge-card-1" }),
    });
    assert.equal(partialResume.status, 200);
    await partialResume.text();
    assert.equal(llmCalls.length, 1, "同轮尚有待审批兄弟卡片时不得提前触发下一轮 LLM");

    // 4. Cancel cardB -> resume -> LLM receives both modified cardA result and cardB cancellation
    const cancelB = await fetch(`${addr2}/local/agent/actions/edge-card-2/cancel`, {
      method: "POST",
    });
    assert.equal(cancelB.status, 200);

    const finalResume = await fetch(`${addr2}/local/agent/sessions/s-edge/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId, cardId: "edge-card-2" }),
    });
    assert.equal(finalResume.status, 200);
    const finalSse = await finalResume.text();
    assert.match(finalSse, /尊重取消第二条语句/);
    assert.equal(llmCalls.length, 2);

    const secondCallTools = llmCalls[1]!.toolMessages;
    const msgA = secondCallTools.find((m) => m.tool_call_id === "tc-a");
    const msgB = secondCallTools.find((m) => m.tool_call_id === "tc-b");
    assert.ok(msgA && String(msgA.content).includes("user_modified_arguments"));
    assert.ok(msgA && String(msgA.content).includes("进口红富士苹果"));
    assert.ok(msgB && String(msgB.content).includes("cancelled_by_user"));
  } finally {
    if (app2) await app2.close();
    else await app1.close();
    await backend.close();
    await llm.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
