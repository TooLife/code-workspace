import { Plus, RotateCcw, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import {
  useDeleteCustomSkill,
  useSaveCustomSkill,
  useSkillCatalog,
  useToggleSkillEnabled,
  type AiModelRole,
  type SkillCatalogItem,
} from "../../api/local.ts";
import { ToastMessage } from "../../components/Ui.tsx";

type SkillDraft = {
  id: string;
  name: string;
  description: string;
  mode: "isolated" | "inline";
  modelRole: AiModelRole | "";
  longRunning: boolean;
  targetEntity: "release" | "repository" | "workspace" | "requirement" | "none";
  tools: string[];
  maxRounds: string;
  maxTokens: string;
  prompt: string;
  isBuiltin: boolean;
};

function newSkillDraft(): SkillDraft {
  return {
    id: "",
    name: "",
    description: "",
    mode: "isolated",
    modelRole: "coordinator",
    longRunning: true,
    targetEntity: "none",
    tools: ["search_code", "read_code_slice", "list_repos"],
    maxRounds: "20",
    maxTokens: "120000",
    prompt: "请基于提供的工具结果，用简体中文输出结构化核查结论，严禁编造未经实读的文件路径。",
    isBuiltin: false,
  };
}

function fromCatalogItem(item: SkillCatalogItem): SkillDraft {
  return {
    id: item.id,
    name: item.name,
    description: item.description,
    mode: item.mode,
    modelRole: item.modelRole || "",
    longRunning: item.longRunning,
    targetEntity: item.targetEntity,
    tools: [...item.tools],
    maxRounds: item.budget.maxRounds ? String(item.budget.maxRounds) : "",
    maxTokens: item.budget.maxTokens ? String(item.budget.maxTokens) : "",
    prompt: item.prompt,
    isBuiltin: item.isBuiltin,
  };
}

export function CustomSkillsPanel() {
  const catalogQuery = useSkillCatalog();
  const saveSkill = useSaveCustomSkill();
  const deleteSkill = useDeleteCustomSkill();
  const toggleSkill = useToggleSkillEnabled();

  const [draft, setDraft] = useState<SkillDraft | null>(null);
  const [scopeFilter, setScopeFilter] = useState<"all" | "builtin" | "custom">("all");
  const [notice, setNotice] = useState("");

  const items = catalogQuery.data?.items ?? [];
  const toolOptions = catalogQuery.data?.declarativeTools ?? [];
  const builtinCount = items.filter((item) => item.isBuiltin).length;
  const customCount = items.length - builtinCount;
  const visibleItems = items.filter((item) => {
    if (scopeFilter === "builtin") return item.isBuiltin;
    if (scopeFilter === "custom") return !item.isBuiltin;
    return true;
  });

  function toggleTool(toolId: string) {
    if (!draft) return;
    const exists = draft.tools.includes(toolId);
    setDraft({
      ...draft,
      tools: exists ? draft.tools.filter((t) => t !== toolId) : [...draft.tools, toolId],
    });
  }

  function handleSave() {
    if (!draft) return;
    setNotice("");
    const maxRounds = Number(draft.maxRounds.trim());
    const maxTokens = Number(draft.maxTokens.trim());
    saveSkill.mutate(
      {
        id: draft.id.trim(),
        name: draft.name.trim(),
        description: draft.description.trim(),
        mode: draft.mode,
        ...(draft.modelRole ? { modelRole: draft.modelRole } : {}),
        longRunning: draft.longRunning,
        targetEntity: draft.targetEntity,
        tools: draft.mode === "isolated" ? draft.tools : [],
        budget: {
          ...(Number.isFinite(maxRounds) && maxRounds > 0 ? { maxRounds } : {}),
          ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
        },
        prompt: draft.prompt.trim(),
      },
      {
        onSuccess: (saved) => {
          setDraft(null);
          setNotice(`Skill「/${saved.id}」已保存到本机，可在对话页直接使用`);
        },
      },
    );
  }

  return (
    <div className="settings-fields">
      <div className="settings-inline-toolbar">
        <div className="settings-filter-tabs" role="tablist" aria-label="按 Skill 来源筛选">
          {(
            [
              ["all", `全部 (${items.length})`],
              ["builtin", `系统内置 (${builtinCount})`],
              ["custom", `本机自定义 (${customCount})`],
            ] as Array<["all" | "builtin" | "custom", string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={scopeFilter === key}
              className={"settings-filter-tab" + (scopeFilter === key ? " is-active" : "")}
              onClick={() => setScopeFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="workspace-actions">
          <span className="settings-inline-meta">
            目录 <code>{catalogQuery.data?.userSkillsDir || "~/.cwm-client/skills"}</code>
          </span>
          <button
            type="button"
            onClick={() => {
              setDraft(newSkillDraft());
              setNotice("");
            }}
          >
            <Plus size={13} />
            <span>新建自定义 Skill</span>
          </button>
        </div>
      </div>

      <div className="settings-card-stack">
        {visibleItems.map((item) => {
          const isEnabled = item.enabled !== false;
          return (
            <div className={"settings-subcard" + (!isEnabled ? " is-disabled" : "")} key={item.id}>
              <div className="settings-subcard-head">
                <div className="settings-skill-title-group">
                  <strong>
                    <Sparkles size={13} /> /{item.id}
                  </strong>
                  <span>{item.name}</span>
                  <span className="settings-chip">{item.isBuiltin ? "系统内置" : "自定义"}</span>
                  <span className="settings-chip">
                    {item.mode === "isolated"
                      ? item.runnerKind === "declarative"
                        ? "声明式隔离"
                        : "内置隔离"
                      : "内联指导"}
                  </span>
                  {item.hasUserOverride ? <span className="settings-chip">本机覆写</span> : null}
                  {item.explicitOnly ? <span className="settings-chip">仅显式触发</span> : null}
                  {item.targetEntity !== "none" ? (
                    <span className="settings-chip">@{item.targetEntity}</span>
                  ) : null}
                </div>
                <div className="workspace-actions">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isEnabled}
                    aria-label={`${isEnabled ? "停用" : "启用"} Skill /${item.id}`}
                    className={"vn-switch agent-tool-switch" + (isEnabled ? " is-on" : "")}
                    disabled={toggleSkill.isPending}
                    onClick={() => {
                      setNotice("");
                      toggleSkill.mutate(
                        { id: item.id, enabled: !isEnabled },
                        {
                          onSuccess: (res) =>
                            setNotice(
                              `Skill「/${res.id}」已${res.enabled ? "启用" : "停用"}，对话页 / 菜单同步生效`,
                            ),
                        },
                      );
                    }}
                  >
                    <span className="vn-switch-thumb" />
                  </button>
                  <button type="button" onClick={() => setDraft(fromCatalogItem(item))}>
                    {item.isBuiltin ? "编辑覆写" : "编辑"}
                  </button>
                  {item.source === "user" ? (
                    <button
                      type="button"
                      disabled={deleteSkill.isPending}
                      onClick={() =>
                        deleteSkill.mutate(item.id, {
                          onSuccess: (res) =>
                            setNotice(
                              res.revertedToBuiltin
                                ? `已恢复内置 Skill /${item.id}`
                                : `已删除自定义 Skill /${item.id}`,
                            ),
                        })
                      }
                    >
                      {item.hasUserOverride ? <RotateCcw size={12} /> : <Trash2 size={12} />}
                      <span>{item.hasUserOverride ? "恢复默认" : "删除"}</span>
                    </button>
                  ) : null}
                </div>
              </div>
              <small>{item.description}</small>
              {item.tools.length > 0 ? (
                <div className="settings-tool-chips">
                  {item.tools.map((t) => (
                    <span className="settings-chip" key={t}>
                      <code>{t}</code>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
        {visibleItems.length === 0 ? (
          <p className="muted">
            {scopeFilter === "custom"
              ? "尚未创建本机自定义 Skill，点击右上角「新建自定义 Skill」即可零代码配置。"
              : "暂无可展示的 Skill。"}
          </p>
        ) : null}
      </div>

      {draft ? (
        <div className="settings-subcard">
          <h4>
            {draft.isBuiltin ? `本机覆写内置 Skill：/${draft.id}` : "创建 / 编辑自定义 Skill"}
          </h4>
          <div className="settings-subcard-row">
            <label>
              Skill ID（/命令名）
              <input
                aria-label="Skill ID"
                value={draft.id}
                disabled={draft.isBuiltin}
                spellCheck={false}
                placeholder="ddl-audit"
                onChange={(event) => setDraft({ ...draft, id: event.target.value })}
              />
            </label>
            <label>
              显示名称
              <input
                aria-label="Skill 名称"
                value={draft.name}
                placeholder="DDL 规范审计"
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </label>
            <label>
              执行模式
              <select
                aria-label="Skill 执行模式"
                value={draft.mode}
                disabled={draft.isBuiltin}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    mode: event.target.value === "inline" ? "inline" : "isolated",
                  })
                }
              >
                <option value="isolated">隔离上下文执行（Declarative Isolated）</option>
                <option value="inline">内联主对话指导（Inline）</option>
              </select>
            </label>
          </div>

          <label>
            简介（用于意图路由与 `/` 菜单展示）
            <input
              aria-label="Skill 简介"
              value={draft.description}
              placeholder="扫描仓库内 SQL/Entity 变更并按表规范输出核查报告"
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            />
          </label>

          <div className="settings-subcard-row">
            <label>
              关联目标实体
              <select
                aria-label="Skill 目标实体"
                value={draft.targetEntity}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    targetEntity: event.target.value as SkillDraft["targetEntity"],
                  })
                }
              >
                <option value="none">不限定（none）</option>
                <option value="requirement">需求（requirement）</option>
                <option value="workspace">工作台（workspace）</option>
                <option value="release">发布版本（release）</option>
                <option value="repository">仓库（repository）</option>
              </select>
            </label>
            <label>
              模型角色路由
              <select
                aria-label="Skill 模型角色"
                value={draft.modelRole}
                onChange={(event) =>
                  setDraft({ ...draft, modelRole: event.target.value as SkillDraft["modelRole"] })
                }
              >
                <option value="">默认（coordinator）</option>
                <option value="coordinator">深度分析与审查（coordinator）</option>
                <option value="worker">并发子代理（worker）</option>
                <option value="chat">主对话（chat）</option>
                <option value="compact">压缩与摘要（compact）</option>
              </select>
            </label>
            <label>
              最大轮次
              <input
                aria-label="Skill 最大轮次"
                value={draft.maxRounds}
                placeholder="20"
                onChange={(event) => setDraft({ ...draft, maxRounds: event.target.value })}
              />
            </label>
          </div>

          {draft.mode === "isolated" && !draft.isBuiltin ? (
            <div>
              <small>选择该隔离 Skill 允许调用的只读工具白名单：</small>
              <div className="settings-tool-chips">
                {toolOptions.map((tool) => {
                  const selected = draft.tools.includes(tool.id);
                  return (
                    <button
                      type="button"
                      key={tool.id}
                      className={"settings-tool-toggle" + (selected ? " is-selected" : "")}
                      title={tool.description}
                      onClick={() => toggleTool(tool.id)}
                    >
                      <code>{tool.id}</code> · {tool.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <label>
            SKILL.md 提示词正文
            <textarea
              aria-label="Skill 提示词正文"
              rows={6}
              value={draft.prompt}
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
            />
          </label>

          <label className="credential-clear">
            <input
              type="checkbox"
              checked={draft.longRunning}
              onChange={(event) => setDraft({ ...draft, longRunning: event.target.checked })}
            />
            <span>声明为长耗时后台任务（切页或断开 SSE 不断流）</span>
          </label>

          <div className="workspace-actions settings-card-actions">
            <button
              type="button"
              className="primary"
              disabled={saveSkill.isPending}
              onClick={handleSave}
            >
              {saveSkill.isPending ? "保存中…" : "保存 Skill"}
            </button>
            <button type="button" onClick={() => setDraft(null)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {notice ? <ToastMessage>{notice}</ToastMessage> : null}
      {saveSkill.error instanceof ApiClientError ? (
        <p role="alert">{saveSkill.error.message}</p>
      ) : null}
      {deleteSkill.error instanceof ApiClientError ? (
        <p role="alert">{deleteSkill.error.message}</p>
      ) : null}
      {toggleSkill.error instanceof ApiClientError ? (
        <p role="alert">{toggleSkill.error.message}</p>
      ) : null}
    </div>
  );
}
