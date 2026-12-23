import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import {
  useSaveLocalSettings,
  useTestAiModel,
  type AiModelRole,
  type AvailableAiModel,
  type PublicAiModelProfile,
} from "../../api/local.ts";
import { ToastMessage } from "../../components/Ui.tsx";

const PRIMARY_ROUTE_PREFIX = "primary:";

type EditableProfile = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  apiKeySet: boolean;
  contextLimit: string;
};

const ROLE_DESCRIPTIONS: Array<{ role: AiModelRole; label: string; hint: string }> = [
  { role: "chat", label: "主对话 Agent", hint: "日常自然语言问答、查询与动作卡片编排" },
  {
    role: "coordinator",
    label: "深度分析与审查",
    hint: "/code-search、/staging-review、/repo-summary 及 /impact-analysis、/requirement-draft、/think 主协调器",
  },
  {
    role: "worker",
    label: "并发仓级 Sub-Agent",
    hint: "多仓波次并发分析子代理（可选高性价比快速模型降本提速）",
  },
  {
    role: "compact",
    label: "会话压缩与摘要",
    hint: "会话自动 Compaction、/compact 历史记忆压缩",
  },
  {
    role: "vision",
    label: "图片理解与视觉解析",
    hint: "含图对话与带图 Skill 的前置视觉解析（主模型为纯文本推理模型时可单独指定多模态模型，解析结果持久化复用）",
  },
];

export function AiRoutingPanel({
  profiles,
  routing,
  primaryModel,
  aiConfigured = false,
  gatewayModels = [],
  modelsLoading = false,
  modelsError = "",
  onRefreshModels,
}: {
  profiles: PublicAiModelProfile[];
  routing: Partial<Record<AiModelRole, string>>;
  primaryModel: string;
  aiConfigured?: boolean;
  gatewayModels?: AvailableAiModel[];
  modelsLoading?: boolean;
  modelsError?: string;
  onRefreshModels?: () => void;
}) {
  const save = useSaveLocalSettings();
  const testProfile = useTestAiModel();
  const [items, setItems] = useState<EditableProfile[]>([]);
  const [roleMap, setRoleMap] = useState<Partial<Record<AiModelRole, string>>>({});
  const [testingId, setTestingId] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setItems(
      profiles.map((p) => ({
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        model: p.model,
        apiKey: "",
        apiKeySet: p.apiKeySet,
        contextLimit: p.contextLimit ? String(p.contextLimit) : "",
      })),
    );
    setRoleMap(routing ?? {});
  }, [profiles, routing]);

  const gatewayModelIds = new Set(gatewayModels.map((m) => m.id));
  const validProfiles = items.filter((p) => p.id.trim());

  function addProfile() {
    const idx = items.length + 1;
    const nextId = `profile-${idx}`;
    setItems((prev) => [
      ...prev,
      {
        id: nextId,
        name: `扩展模型 ${idx}`,
        baseUrl: "",
        model: "",
        apiKey: "",
        apiKeySet: false,
        contextLimit: "",
      },
    ]);
    setSavedNotice(false);
  }

  function removeProfile(id: string) {
    setItems((prev) => prev.filter((item) => item.id !== id));
    setRoleMap((prev) => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(next)) {
        if (v === id) delete next[k as AiModelRole];
      }
      return next;
    });
    setSavedNotice(false);
  }

  function handleSaveRouting() {
    setSavedNotice(false);
    const cleanedProfiles = items.map((item) => {
      const limitNum = Number(item.contextLimit.trim());
      return {
        id: item.id.trim(),
        name: item.name.trim() || item.id.trim(),
        baseUrl: item.baseUrl.trim(),
        model: item.model.trim(),
        ...(item.apiKey.trim() ? { apiKey: item.apiKey.trim() } : {}),
        ...(Number.isFinite(limitNum) && limitNum >= 4096
          ? { contextLimit: Math.round(limitNum) }
          : {}),
      };
    });
    save.mutate(
      {
        aiProfiles: cleanedProfiles,
        aiRouting: roleMap,
      },
      {
        onSuccess: () => setSavedNotice(true),
      },
    );
  }

  return (
    <div className="settings-subpanel">
      <div className="settings-subpanel-head">
        <div>
          <h3>多模型分级路由</h3>
          <small>可直接选择当前 AI 网关的全部模型，或新增独立网关配置按角色分派。</small>
        </div>
        <div className="workspace-actions">
          {aiConfigured && onRefreshModels ? (
            <button type="button" disabled={modelsLoading} onClick={onRefreshModels}>
              <RefreshCw size={13} />
              <span>{modelsLoading ? "拉取中…" : "刷新模型列表"}</span>
            </button>
          ) : null}
          <button type="button" onClick={addProfile}>
            <Plus size={13} />
            <span>新增模型配置</span>
          </button>
        </div>
      </div>

      {modelsError ? (
        <p role="alert">拉取当前 AI 网关模型列表失败：{modelsError}（仍可手动新增扩展模型配置）</p>
      ) : null}

      {items.length > 0 ? (
        <div className="settings-card-stack">
          {items.map((item, idx) => (
            <div className="settings-subcard" key={item.id + "-" + idx}>
              <div className="settings-subcard-row">
                <label>
                  配置 ID
                  <input
                    aria-label={`模型配置 ID ${idx + 1}`}
                    value={item.id}
                    spellCheck={false}
                    placeholder="fast-worker"
                    onChange={(event) => {
                      const val = event.target.value;
                      setItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, id: val } : row)),
                      );
                      setSavedNotice(false);
                    }}
                  />
                </label>
                <label>
                  显示名称
                  <input
                    aria-label={`模型显示名称 ${idx + 1}`}
                    value={item.name}
                    placeholder="高速子代理模型"
                    onChange={(event) => {
                      const val = event.target.value;
                      setItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, name: val } : row)),
                      );
                      setSavedNotice(false);
                    }}
                  />
                </label>
                <label>
                  模型名称
                  <input
                    aria-label={`扩展模型名称 ${idx + 1}`}
                    value={item.model}
                    list={gatewayModels.length > 0 ? "primary-ai-models" : undefined}
                    spellCheck={false}
                    placeholder="gpt-4.1-mini"
                    onChange={(event) => {
                      const val = event.target.value;
                      setItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, model: val } : row)),
                      );
                      setSavedNotice(false);
                    }}
                  />
                </label>
              </div>
              <div className="settings-subcard-row">
                <label>
                  网关地址
                  <input
                    aria-label={`扩展模型地址 ${idx + 1}`}
                    value={item.baseUrl}
                    spellCheck={false}
                    placeholder="https://api.example.com/v1"
                    onChange={(event) => {
                      const val = event.target.value;
                      setItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, baseUrl: val } : row)),
                      );
                      setSavedNotice(false);
                    }}
                  />
                </label>
                <label>
                  密钥
                  <input
                    aria-label={`扩展模型密钥 ${idx + 1}`}
                    type="password"
                    value={item.apiKey}
                    spellCheck={false}
                    placeholder={item.apiKeySet ? "已保存，留空则不修改" : "填写密钥"}
                    onChange={(event) => {
                      const val = event.target.value;
                      setItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, apiKey: val } : row)),
                      );
                      setSavedNotice(false);
                    }}
                  />
                </label>
                <label>
                  上下文上限（可选）
                  <input
                    aria-label={`上下文上限 ${idx + 1}`}
                    value={item.contextLimit}
                    spellCheck={false}
                    placeholder="如 128000"
                    onChange={(event) => {
                      const val = event.target.value;
                      setItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, contextLimit: val } : row)),
                      );
                      setSavedNotice(false);
                    }}
                  />
                </label>
              </div>
              <div className="workspace-actions settings-card-actions">
                <button
                  type="button"
                  disabled={
                    testProfile.isPending || !profiles.some((p) => p.id === item.id && p.apiKeySet)
                  }
                  onClick={() => {
                    setTestingId(item.id);
                    testProfile.mutate(item.id);
                  }}
                >
                  {testProfile.isPending && testingId === item.id ? "测试中…" : "测试该配置"}
                </button>
                <button type="button" onClick={() => removeProfile(item.id)}>
                  <Trash2 size={13} />
                  <span>移除</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : gatewayModels.length > 0 ? (
        <small className="settings-routing-note">
          已从当前 AI 网关发现 <strong>{gatewayModels.length}</strong>{" "}
          个可用模型，可直接按角色选择；如需接入其他网关或独立密钥，可点右上角「新增模型配置」。
        </small>
      ) : modelsLoading ? (
        <small className="settings-routing-note">正在从当前 AI 网关拉取可用模型列表…</small>
      ) : (
        <small className="settings-routing-note">
          当前尚未添加扩展模型配置，全部角色默认复用主模型。
        </small>
      )}

      <div className="settings-routing-grid">
        {ROLE_DESCRIPTIONS.map((entry) => {
          const currentVal = roleMap[entry.role] || "";
          const missingPrimaryModel =
            currentVal.startsWith(PRIMARY_ROUTE_PREFIX) &&
            !gatewayModelIds.has(currentVal.slice(PRIMARY_ROUTE_PREFIX.length))
              ? currentVal.slice(PRIMARY_ROUTE_PREFIX.length)
              : "";
          return (
            <label key={entry.role} className="settings-role-card">
              <span className="settings-role-card-head">
                <strong>{entry.label}</strong>
                <code>{entry.role}</code>
              </span>
              <select
                aria-label={`角色路由 ${entry.role}`}
                value={currentVal}
                onChange={(event) => {
                  const nextVal = event.target.value;
                  setRoleMap((prev) => ({ ...prev, [entry.role]: nextVal }));
                  setSavedNotice(false);
                }}
              >
                <option value="">跟随默认主模型{primaryModel ? `（${primaryModel}）` : ""}</option>
                {missingPrimaryModel ? (
                  <option value={currentVal}>当前已选：{missingPrimaryModel}</option>
                ) : null}
                {gatewayModels.length > 0 ? (
                  <optgroup label={`当前 AI 网关模型（${gatewayModels.length}）`}>
                    {gatewayModels.map((m) => (
                      <option
                        key={`${PRIMARY_ROUTE_PREFIX}${m.id}`}
                        value={`${PRIMARY_ROUTE_PREFIX}${m.id}`}
                      >
                        {m.id}
                        {m.id === primaryModel
                          ? "（默认主模型）"
                          : m.ownedBy
                            ? ` · ${m.ownedBy}`
                            : ""}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {validProfiles.length > 0 ? (
                  <optgroup label={`扩展模型配置（${validProfiles.length}）`}>
                    {validProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name || p.id}（{p.model || "未填模型"}）
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
              <small>{entry.hint}</small>
            </label>
          );
        })}
      </div>

      <div className="workspace-actions settings-card-actions">
        <button
          type="button"
          className="primary"
          disabled={save.isPending}
          onClick={handleSaveRouting}
        >
          {save.isPending ? "保存中…" : "保存多模型路由"}
        </button>
      </div>
      {savedNotice ? <ToastMessage>多模型分级路由已保存到本机</ToastMessage> : null}
      {testProfile.data?.success && testingId ? (
        <ToastMessage>模型配置 {testingId} 连接正常</ToastMessage>
      ) : null}
      {save.error instanceof ApiClientError ? <p role="alert">{save.error.message}</p> : null}
      {testProfile.error instanceof ApiClientError ? (
        <p role="alert">{testProfile.error.message}</p>
      ) : null}
    </div>
  );
}
