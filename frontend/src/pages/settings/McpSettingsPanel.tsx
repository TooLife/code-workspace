import { Plug, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import {
  useDeleteMcpServer,
  useMcpServers,
  useSaveMcpServer,
  useTestMcpServer,
  type PublicMcpServerConfig,
} from "../../api/local.ts";
import { ToastMessage } from "../../components/Ui.tsx";

type DraftServer = {
  id: string;
  name: string;
  enabled: boolean;
  transport: "stdio" | "http";
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  headersText: string;
  envText: string;
  approvalPolicy: "auto_readonly" | "always_confirm_writes" | "confirm_all";
};

function emptyDraft(): DraftServer {
  return {
    id: "",
    name: "",
    enabled: true,
    transport: "stdio",
    command: "",
    argsText: "",
    cwd: "",
    url: "",
    headersText: "",
    envText: "",
    approvalPolicy: "always_confirm_writes",
  };
}

function recordToLines(record?: Record<string, string>): string {
  if (!record) return "";
  return Object.entries(record)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function linesToRecord(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function serverToDraft(server: PublicMcpServerConfig): DraftServer {
  return {
    id: server.id,
    name: server.name,
    enabled: server.enabled,
    transport: server.transport,
    command: server.command || "",
    argsText: (server.args ?? []).join("\n"),
    cwd: server.cwd || "",
    url: server.url || "",
    headersText: recordToLines(server.headers),
    envText: recordToLines(server.env),
    approvalPolicy: server.approvalPolicy || "always_confirm_writes",
  };
}

export function McpSettingsPanel() {
  const serversQuery = useMcpServers();
  const saveServer = useSaveMcpServer();
  const deleteServer = useDeleteMcpServer();
  const testServer = useTestMcpServer();

  const [editing, setEditing] = useState<DraftServer | null>(null);
  const [testingId, setTestingId] = useState("");
  const [notice, setNotice] = useState("");

  const servers = serversQuery.data?.items ?? [];

  function handleSave() {
    if (!editing) return;
    setNotice("");
    const args = editing.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    saveServer.mutate(
      {
        id: editing.id.trim(),
        name: editing.name.trim(),
        enabled: editing.enabled,
        transport: editing.transport,
        approvalPolicy: editing.approvalPolicy,
        ...(editing.transport === "stdio"
          ? {
              command: editing.command.trim(),
              args,
              ...(editing.cwd.trim() ? { cwd: editing.cwd.trim() } : {}),
              env: linesToRecord(editing.envText),
            }
          : {
              url: editing.url.trim(),
              headers: linesToRecord(editing.headersText),
            }),
      },
      {
        onSuccess: (res) => {
          setEditing(null);
          setNotice(`MCP 服务器「${res.server.name}」已保存到本机`);
        },
      },
    );
  }

  return (
    <div className="settings-fields">
      <div className="settings-inline-toolbar">
        <span className="settings-inline-meta">
          共 {servers.length} 个配置 · 敏感凭证仅保留在当前电脑，写操作经确认卡片执行
        </span>
        <button
          type="button"
          onClick={() => {
            setEditing(emptyDraft());
            setNotice("");
          }}
        >
          <Plus size={13} />
          <span>新增 MCP 服务器</span>
        </button>
      </div>

      {servers.length > 0 ? (
        <div className="settings-card-stack">
          {servers.map((server) => (
            <div className="settings-subcard" key={server.id}>
              <div className="settings-subcard-head">
                <div>
                  <strong>
                    <Plug size={13} /> {server.name}
                  </strong>{" "}
                  <code>{server.id}</code>{" "}
                  <span className="settings-chip">
                    {server.transport === "stdio" ? "stdio" : "HTTP"}
                  </span>{" "}
                  <span className="settings-chip">{server.enabled ? "已启用" : "已停用"}</span>
                </div>
                <div className="workspace-actions">
                  <button
                    type="button"
                    disabled={testServer.isPending}
                    onClick={() => {
                      setTestingId(server.id);
                      setNotice("");
                      testServer.mutate(server.id);
                    }}
                  >
                    <RefreshCw size={12} />
                    <span>
                      {testServer.isPending && testingId === server.id ? "探测中…" : "测试连接"}
                    </span>
                  </button>
                  <button type="button" onClick={() => setEditing(serverToDraft(server))}>
                    编辑
                  </button>
                  <button
                    type="button"
                    disabled={deleteServer.isPending}
                    onClick={() => deleteServer.mutate(server.id)}
                  >
                    <Trash2 size={12} />
                    <span>删除</span>
                  </button>
                </div>
              </div>
              <small>
                {server.transport === "stdio"
                  ? `命令：${server.command || ""} ${(server.args ?? []).join(" ")}`.trim()
                  : `端点：${server.url || ""}`}
              </small>
              {server.status ? (
                <div className="settings-mcp-status">
                  {server.status.ok ? (
                    <>
                      <small>
                        连接正常（{server.status.latencyMs}ms）· 发现{" "}
                        <strong>{server.status.toolCount}</strong> 个工具
                      </small>
                      {server.status.tools.length > 0 ? (
                        <div className="settings-tool-chips">
                          {server.status.tools.slice(0, 12).map((tool) => (
                            <span
                              className="settings-chip"
                              key={tool.qualifiedName}
                              title={tool.description}
                            >
                              <code>{tool.name}</code> ·{" "}
                              {tool.approvalMode === "sql_write_only"
                                ? "写 SQL 需确认"
                                : tool.readOnly
                                  ? "只读"
                                  : "需确认"}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <p role="alert">连接失败：{server.status.error || "未知错误"}</p>
                  )}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <p className="muted">
          尚未配置本机 MCP 服务器。添加后对话页与 Context Usage 将自动加载其工具。
        </p>
      )}

      {editing ? (
        <div className="settings-subcard">
          <h4>
            {servers.some((s) => s.id === editing.id)
              ? `编辑 MCP：${editing.id}`
              : "新增 MCP 服务器"}
          </h4>
          <div className="settings-subcard-row">
            <label>
              Server ID
              <input
                aria-label="MCP Server ID"
                value={editing.id}
                spellCheck={false}
                placeholder="jira-local"
                onChange={(event) => setEditing({ ...editing, id: event.target.value })}
              />
            </label>
            <label>
              显示名称
              <input
                aria-label="MCP 显示名称"
                value={editing.name}
                placeholder="Jira 需求库"
                onChange={(event) => setEditing({ ...editing, name: event.target.value })}
              />
            </label>
            <label>
              传输协议
              <select
                aria-label="MCP 传输协议"
                value={editing.transport}
                onChange={(event) =>
                  setEditing({
                    ...editing,
                    transport: event.target.value === "http" ? "http" : "stdio",
                  })
                }
              >
                <option value="stdio">本机进程（stdio）</option>
                <option value="http">Streamable HTTP（http/https）</option>
              </select>
            </label>
          </div>

          {editing.transport === "stdio" ? (
            <>
              <div className="settings-subcard-row">
                <label>
                  启动命令
                  <input
                    aria-label="MCP 启动命令"
                    value={editing.command}
                    spellCheck={false}
                    placeholder="npx 或 node"
                    onChange={(event) => setEditing({ ...editing, command: event.target.value })}
                  />
                </label>
                <label>
                  工作目录（选填）
                  <input
                    aria-label="MCP 工作目录"
                    value={editing.cwd}
                    spellCheck={false}
                    placeholder="本机绝对路径"
                    onChange={(event) => setEditing({ ...editing, cwd: event.target.value })}
                  />
                </label>
              </div>
              <label>
                启动参数（每行一个）
                <textarea
                  aria-label="MCP 启动参数"
                  rows={3}
                  value={editing.argsText}
                  spellCheck={false}
                  placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/path/to/dir"}
                  onChange={(event) => setEditing({ ...editing, argsText: event.target.value })}
                />
              </label>
              <label>
                环境变量（每行 KEY=VALUE，含 Token/Key/Secret 字样自动脱敏保存）
                <textarea
                  aria-label="MCP 环境变量"
                  rows={2}
                  value={editing.envText}
                  spellCheck={false}
                  placeholder="API_TOKEN=..."
                  onChange={(event) => setEditing({ ...editing, envText: event.target.value })}
                />
              </label>
            </>
          ) : (
            <>
              <label>
                端点 URL
                <input
                  aria-label="MCP 端点 URL"
                  value={editing.url}
                  spellCheck={false}
                  placeholder="https://mcp.example.com/mcp"
                  onChange={(event) => setEditing({ ...editing, url: event.target.value })}
                />
              </label>
              <label>
                请求头（每行 KEY=VALUE，Authorization 等敏感头仅留本机）
                <textarea
                  aria-label="MCP 请求头"
                  rows={2}
                  value={editing.headersText}
                  spellCheck={false}
                  placeholder="Authorization=Bearer xxx"
                  onChange={(event) => setEditing({ ...editing, headersText: event.target.value })}
                />
              </label>
            </>
          )}

          <div className="settings-subcard-row">
            <label>
              安全审批策略
              <select
                aria-label="MCP 安全审批策略"
                value={editing.approvalPolicy}
                onChange={(event) =>
                  setEditing({
                    ...editing,
                    approvalPolicy: event.target.value as DraftServer["approvalPolicy"],
                  })
                }
              >
                <option value="always_confirm_writes">
                  只读自动执行，写操作走确认卡片（推荐）
                </option>
                <option value="confirm_all">全部工具均需确认卡片</option>
                <option value="auto_readonly">放宽只读识别，破坏性工具仍需确认</option>
              </select>
            </label>
            <label className="credential-clear">
              <input
                type="checkbox"
                checked={editing.enabled}
                onChange={(event) => setEditing({ ...editing, enabled: event.target.checked })}
              />
              <span>启用该 MCP 服务器</span>
            </label>
          </div>

          <div className="workspace-actions settings-card-actions">
            <button
              type="button"
              className="primary"
              disabled={saveServer.isPending}
              onClick={handleSave}
            >
              {saveServer.isPending ? "保存中…" : "保存 MCP 服务器"}
            </button>
            <button type="button" onClick={() => setEditing(null)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {notice ? <ToastMessage>{notice}</ToastMessage> : null}
      {saveServer.error instanceof ApiClientError ? (
        <p role="alert">{saveServer.error.message}</p>
      ) : null}
      {deleteServer.error instanceof ApiClientError ? (
        <p role="alert">{deleteServer.error.message}</p>
      ) : null}
      {testServer.error instanceof ApiClientError ? (
        <p role="alert">{testServer.error.message}</p>
      ) : null}
    </div>
  );
}
