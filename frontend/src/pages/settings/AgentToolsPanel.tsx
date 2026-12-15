import { RotateCcw, Search as SearchIcon, Wrench } from "lucide-react";
import { useMemo, useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import {
  useAgentToolsCatalog,
  useResetAgentTools,
  useToggleAgentTool,
  type AgentToolCatalogItem,
} from "../../api/local.ts";
import { ToastMessage } from "../../components/Ui.tsx";

type ToolFilter = "all" | "read" | "write_confirm" | "meta" | "skill" | "disabled";

function accessLabel(item: AgentToolCatalogItem): string {
  if (item.scope === "skill") return "隔离只读";
  if (item.access === "write_confirm") return "确认卡片";
  if (item.access === "meta") return "技能调度";
  return "只读直执";
}

function matchesFilter(item: AgentToolCatalogItem, filter: ToolFilter): boolean {
  if (filter === "all") return true;
  if (filter === "disabled") return !item.enabled;
  if (filter === "skill") return item.scope === "skill";
  if (filter === "read") return item.scope === "chat" && item.access === "read";
  return item.scope === "chat" && item.access === filter;
}

export function AgentToolsPanel() {
  const catalogQuery = useAgentToolsCatalog();
  const toggleTool = useToggleAgentTool();
  const resetTools = useResetAgentTools();

  const [filter, setFilter] = useState<ToolFilter>("all");
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("");

  const items = catalogQuery.data?.items ?? [];
  const summary = catalogQuery.data?.summary;

  const counts = useMemo(
    () => ({
      all: items.length,
      read: items.filter((i) => i.scope === "chat" && i.access === "read").length,
      write_confirm: items.filter((i) => i.scope === "chat" && i.access === "write_confirm").length,
      meta: items.filter((i) => i.scope === "chat" && i.access === "meta").length,
      skill: items.filter((i) => i.scope === "skill").length,
      disabled: items.filter((i) => !i.enabled).length,
    }),
    [items],
  );

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (!matchesFilter(item, filter)) return false;
      if (!q) return true;
      return `${item.name} ${item.label} ${item.category} ${item.description}`
        .toLowerCase()
        .includes(q);
    });
  }, [items, filter, search]);

  return (
    <div className="settings-fields">
      <div className="settings-inline-toolbar">
        <span className="settings-inline-meta">
          主对话工具 {summary?.chatTools ?? 0} 个（约 {summary?.totalTokens ?? 0} tokens）·
          隔离代码工具 {summary?.skillTools ?? 0} 个
        </span>
        {counts.disabled > 0 ? (
          <button
            type="button"
            disabled={resetTools.isPending}
            onClick={() =>
              resetTools.mutate(undefined, {
                onSuccess: () => setNotice("已恢复全部内置 Agent Tools 为启用状态"),
              })
            }
          >
            <RotateCcw size={12} />
            <span>全部启用</span>
          </button>
        ) : null}
      </div>

      <div className="agent-tools-toolbar">
        <div className="agent-tools-search">
          <SearchIcon size={13} className="agent-tools-search-icon" />
          <input
            aria-label="搜索系统 Tools"
            placeholder="按工具名、中文名称或说明筛选…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div className="settings-filter-tabs" role="tablist" aria-label="按工具类型筛选">
          {(
            [
              ["all", `全部 (${counts.all})`],
              ["read", `只读查询 (${counts.read})`],
              ["write_confirm", `写操作卡片 (${counts.write_confirm})`],
              ["meta", `技能调度 (${counts.meta})`],
              ["skill", `隔离代码工具 (${counts.skill})`],
              ...(counts.disabled > 0
                ? ([["disabled", `已停用 (${counts.disabled})`]] as Array<[ToolFilter, string]>)
                : []),
            ] as Array<[ToolFilter, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={"settings-filter-tab" + (filter === key ? " is-active" : "")}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {catalogQuery.isLoading ? (
        <p className="muted">正在加载系统内置工具目录…</p>
      ) : visible.length === 0 ? (
        <p className="muted">没有匹配的系统内置工具。</p>
      ) : (
        <div className="agent-tools-list" aria-label="系统内置工具列表">
          {visible.map((tool) => (
            <div
              className={"agent-tool-row" + (!tool.enabled ? " is-disabled" : "")}
              key={tool.name}
            >
              <div className="agent-tool-row-top">
                <div className="agent-tool-identity">
                  <Wrench size={13} className="agent-tool-icon" />
                  <code className="agent-tool-name">{tool.name}</code>
                  <strong className="agent-tool-label">{tool.label}</strong>
                  <span className="settings-chip">{tool.category}</span>
                  <span
                    className={
                      "settings-chip " +
                      (tool.access === "write_confirm"
                        ? "is-confirm"
                        : tool.scope === "skill"
                          ? "is-skill"
                          : "")
                    }
                  >
                    {accessLabel(tool)}
                  </span>
                  {tool.scope === "chat" && tool.tokens > 0 ? (
                    <span className="agent-tool-tokens">~{tool.tokens} tok</span>
                  ) : null}
                </div>
                {tool.canDisable ? (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={tool.enabled}
                    aria-label={`${tool.enabled ? "停用" : "启用"}工具 ${tool.name}`}
                    className={"vn-switch agent-tool-switch" + (tool.enabled ? " is-on" : "")}
                    disabled={toggleTool.isPending}
                    onClick={() => {
                      setNotice("");
                      toggleTool.mutate(
                        { name: tool.name, enabled: !tool.enabled },
                        {
                          onSuccess: (res) =>
                            setNotice(
                              `工具「${res.name}」已${res.enabled ? "启用" : "停用"}，下一轮对话立即生效`,
                            ),
                        },
                      );
                    }}
                  >
                    <span className="vn-switch-thumb" />
                  </button>
                ) : (
                  <span className="settings-chip">Skill 内置</span>
                )}
              </div>
              <p className="agent-tool-desc">{tool.description}</p>
              <details className="agent-tool-schema">
                <summary>查看参数 Schema</summary>
                <pre>{JSON.stringify(tool.parameters, null, 2)}</pre>
              </details>
            </div>
          ))}
        </div>
      )}

      {notice ? <ToastMessage>{notice}</ToastMessage> : null}
      {toggleTool.error instanceof ApiClientError ? (
        <p role="alert">{toggleTool.error.message}</p>
      ) : null}
      {resetTools.error instanceof ApiClientError ? (
        <p role="alert">{resetTools.error.message}</p>
      ) : null}
    </div>
  );
}
