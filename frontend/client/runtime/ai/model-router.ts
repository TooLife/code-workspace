/**
 * @module runtime/ai/model-router
 * @description 本机客户端多角色分层模型路由器（Tiered LLM Dispatch）。
 *
 * 设计动机：
 * - 不同 Agent 环节对模型推理深度、上下文长度、吞吐速度与成本的诉求差异极大：
 *   例如主对话与复杂跨仓协调器需要强推理模型，而并发子仓 Worker 与历史压缩摘要则适合低延迟/高性价比模型；
 * - 本模块允许用户在本机 `state.json` 中为 4 类角色分别绑定模型，支持两种绑定模式：
 *   1. **同网关切模型**（`primary:<modelId>`）：复用主配置 `state.ai` 的 `baseUrl` 与 `apiKey`，仅覆盖 `model` 字段；
 *   2. **独立模型档案**（引用 `state.aiProfiles` 中的 `profile.id`）：支持不同供应商网关、独立 API Key 及自定义 `contextLimit`。
 *
 * 容错不变量：
 * - 当角色未配置路由、路由为 `"default"`、或引用的 `profile` 已被删除/字段不完整时，
 *   始终优雅降级回主配置 `state.ai` 并通过 `isFallback` 显式告知调用方与透视台，绝不因路由失效阻断对话。
 * - 所有密钥仅留在本机 `state.json` 读取，不进入服务端数据库（对应 `[P-12]`）。
 */
import type { AiSettings } from "./llm-client.ts";

/**
 * 本机客户端分层调度的 5 类 Agent 模型角色：
 * - `"chat"`：主交互式对话 Agent（`runChatAgentTurn`）
 * - `"coordinator"`：重型隔离 Skill 主协调器（如 `code-search`、`staging-review`、`repo-summary`、`impact-analysis`）
 * - `"worker"`：并发单仓 Sub-Agent、反思评审（Critic）及结构化信息抽取任务
 * - `"compact"`：长会话自动/手动历史摘要压缩（`compaction.ts`）与其他轻量辅助任务
 * - `"vision"`：图片理解与前置视觉解析（可选；未配置时跟随默认主模型，配置后可将纯文本主模型与多模态视觉模型解耦协作）
 */
export type AiModelRole = "chat" | "coordinator" | "worker" | "compact" | "vision";

/** 全部受支持的模型角色有序列表，用于设置页渲染、接口参数校验与遍历。 */
export const AI_MODEL_ROLES: AiModelRole[] = ["chat", "coordinator", "worker", "compact", "vision"];

/**
 * 「复用主网关配置、仅覆盖模型 ID」路由目标的字符串前缀约定。
 * 例如 `"primary:deepseek-chat"` 表示沿用 `state.ai.baseUrl` 与 `state.ai.apiKey`，但把请求模型切为 `deepseek-chat`。
 */
export const PRIMARY_MODEL_ROUTE_PREFIX = "primary:";

/**
 * 将裸模型 ID 编码为「复用主网关配置」的路由标识（`primary:<modelId>`）。
 *
 * @param modelId - 主网关下可用的模型 ID（如 `"gpt-4o-mini"`）。
 * @returns 带 `primary:` 前缀的路由字符串；若输入为空白则返回空串。
 */
export function formatPrimaryModelRoute(modelId: string): string {
  const trimmed = modelId.trim();
  return trimmed ? `${PRIMARY_MODEL_ROUTE_PREFIX}${trimmed}` : "";
}

/**
 * 解析 `primary:<modelId>` 格式的路由目标并提取内部模型 ID。
 *
 * @param target - 路由配置值（可能为 `"default"`、profile ID 或 `"primary:<modelId>"`）。
 * @returns 命中前缀且模型 ID 非空时返回去除空白后的模型 ID；否则返回 `null`。
 */
export function parsePrimaryModelRoute(target?: string | null): string | null {
  if (typeof target !== "string") return null;
  const trimmed = target.trim();
  if (!trimmed.startsWith(PRIMARY_MODEL_ROUTE_PREFIX)) return null;
  const model = trimmed.slice(PRIMARY_MODEL_ROUTE_PREFIX.length).trim();
  return model ? model : null;
}

/**
 * 独立的自定义 AI 模型档案（存储在本机 `state.json` 的 `aiProfiles` 数组中）。
 * 适用于同时接入多家模型供应商或不同 API 网关的场景。
 */
export type AiModelProfile = {
  /** 档案唯一 ID，被 `AiModelRouting[role]` 引用。 */
  id: string;
  /** 展示给用户的档案名称（如 `"DeepSeek 快速档"`、`"本地 Ollama"`）。 */
  name: string;
  /** OpenAI 兼容网关基础地址（如 `https://api.openai.com/v1`）。 */
  baseUrl: string;
  /** 该档案使用的默认模型 ID。 */
  model: string;
  /** 该档案专属的鉴权 API Key（仅存本机，不传后端）。 */
  apiKey: string;
  /** 可选，手动覆写该模型的上下文窗口上限（Token 数）；用于私有部署或内置正则表未覆盖的新模型。 */
  contextLimit?: number;
};

/**
 * 角色到路由目标的映射表。
 * 值可为 `"default"` / 空串（走主配置）、`"primary:<modelId>"`（同网关切模型）或 `AiModelProfile.id`（走独立档案）。
 */
export type AiModelRouting = Partial<Record<AiModelRole, string>>;

/**
 * 路由器所需的最小状态切片（与完整 `ClientState` 解耦，保持 `runtime/` 层零上层依赖）。
 */
export type AiRoutingSourceState = {
  /** 默认主模型配置。 */
  ai?: AiSettings;
  /** 可选的独立自定义模型档案列表。 */
  aiProfiles?: AiModelProfile[];
  /** 可选的按角色覆盖路由表。 */
  aiRouting?: AiModelRouting;
};

/**
 * 路由解析完成后的最终生效模型配置与来源元信息。
 */
export type ResolvedAiRoute = {
  /** 本次解析针对的 Agent 角色。 */
  role: AiModelRole;
  /** 命中的档案标识：`"default"`、`"primary:<modelId>"` 或自定义 `profile.id`。 */
  profileId: string;
  /** 面向 UI 与透视台展示的可读配置名称。 */
  profileName: string;
  /** 可直接传入 `llm-client.ts` 的最终 `AiSettings`。 */
  settings: AiSettings;
  /** 当命中带自定义上限的独立档案时透传的上下文 Token 上限覆写值。 */
  contextLimitOverride?: number;
  /**
   * 是否命中了用户显式配置的非默认路由（如 `primary:<modelId>` 或有效独立档案）。
   * 典型用途：判断 `vision` 角色是否显式绑定了专用视觉模型。
   */
  isExplicit: boolean;
  /**
   * 是否发生了异常回退：
   * - `false`：未配置覆写（正常使用默认主模型），或配置的覆写路由成功命中；
   * - `true`：用户为该角色指定了非默认路由 ID，但对应档案已删除或字段残缺，系统自动回退到了主配置。
   */
  isFallback: boolean;
};

/**
 * 运行时类型守卫：校验未知值是否为合法的 `AiModelRole`。
 *
 * @param value - 来自 HTTP 请求体或状态文件的待校验值。
 * @returns 是否属于 5 个受支持角色之一。
 */
export function isValidAiModelRole(value: unknown): value is AiModelRole {
  return (
    value === "chat" ||
    value === "coordinator" ||
    value === "worker" ||
    value === "compact" ||
    value === "vision"
  );
}

/**
 * 内部校验：判断某份 `AiSettings`（或 `AiModelProfile`）的三要素是否完整可用。
 * 任一关键字段（`baseUrl`、`model`、`apiKey`）缺失或仅含空白时视为不可用，触发回退逻辑。
 */
function isUsableAiSettings(settings?: Partial<AiSettings>): settings is AiSettings {
  return Boolean(
    settings &&
    typeof settings.baseUrl === "string" &&
    settings.baseUrl.trim() &&
    typeof settings.model === "string" &&
    settings.model.trim() &&
    typeof settings.apiKey === "string" &&
    settings.apiKey.trim(),
  );
}

/**
 * 为指定 Agent 角色解析当前实际生效的 LLM 网关配置。
 *
 * 解析优先级链：
 * 1. 若 `aiRouting[role]` 为 `primary:<modelId>`：复用主网关 `baseUrl`/`apiKey` 并覆盖 `model`（`isFallback: false`）；
 * 2. 若 `aiRouting[role]` 命中 `aiProfiles` 中的某条档案且其 `baseUrl`/`model`/`apiKey` 均非空：
 *    采用该档案配置，并在 `contextLimit > 0` 时透传 `contextLimitOverride`（`isFallback: false`）；
 * 3. 否则回退到主配置 `state.ai`：若原本配置了非 `"default"` 的路由目标但未命中，则标记 `isFallback: true` 便于观测告警。
 *
 * @param state - 包含主配置、档案列表与角色路由表的本机状态切片。
 * @param role - 需要调度模型的 Agent 角色。
 * @returns 解析完成的路由结果与最终 `AiSettings`。
 */
export function resolveAiSettingsForRole(
  state: AiRoutingSourceState,
  role: AiModelRole,
): ResolvedAiRoute {
  const routedId = (state.aiRouting?.[role] || "").trim();
  if (routedId && routedId !== "default") {
    // 分支 1：同网关模型覆写（`primary:<modelId>`），无需重复配置网关地址与 API Key
    const primaryModelOverride = parsePrimaryModelRoute(routedId);
    if (primaryModelOverride) {
      return {
        role,
        profileId: routedId,
        profileName: primaryModelOverride,
        settings: {
          baseUrl: state.ai?.baseUrl || "",
          model: primaryModelOverride,
          apiKey: state.ai?.apiKey || "",
        },
        isExplicit: true,
        isFallback: false,
      };
    }

    // 分支 2：按 ID 查找独立模型档案；只有档案三要素完整时才启用，防止半成品档案导致请求失败
    const profile = (state.aiProfiles ?? []).find((item) => item.id === routedId);
    if (profile && isUsableAiSettings(profile)) {
      return {
        role,
        profileId: profile.id,
        profileName: profile.name || profile.model,
        settings: {
          baseUrl: profile.baseUrl,
          model: profile.model,
          apiKey: profile.apiKey,
        },
        // 仅当显式配置了正整数上下文上限时挂载覆写字段，避免传入 0 或 NaN 破坏估算
        ...(typeof profile.contextLimit === "number" && profile.contextLimit > 0
          ? { contextLimitOverride: profile.contextLimit }
          : {}),
        isExplicit: true,
        isFallback: false,
      };
    }
  }

  // 分支 3：未配置覆写、显式选择 "default"，或所引用的独立档案已失效/不完整 → 回退主配置
  const primary: AiSettings = {
    baseUrl: state.ai?.baseUrl || "",
    model: state.ai?.model || "",
    apiKey: state.ai?.apiKey || "",
  };
  return {
    role,
    profileId: "default",
    profileName: primary.model || "默认主模型",
    settings: primary,
    isExplicit: false,
    // 只有用户配置了非 default 路由却没命中时才记为回退，正常使用默认配置时 isFallback 为 false
    isFallback: Boolean(routedId && routedId !== "default"),
  };
}

/**
 * 创建一个惰性读取本机状态的按角色模型解析函数。
 *
 * 为什么要接收 `loadState` 回调而非直接传入静态 `state` 对象：
 * - 用户可能在长任务运行间隙或连续对话期间于设置页热更新路由与密钥；
 * - 每次按角色解析时实时调用 `loadState()`，保证新发起的 LLM 请求立即感知最新配置，无需重启客户端进程。
 *
 * @param loadState - 实时读取当前本机状态切片的回调函数。
 * @returns 接收 `AiModelRole` 并返回对应 `ResolvedAiRoute` 的解析器函数。
 */
export function createRoleSettingsResolver(
  loadState: () => AiRoutingSourceState,
): (role: AiModelRole) => ResolvedAiRoute {
  return (role: AiModelRole) => resolveAiSettingsForRole(loadState(), role);
}
