import type { ChatActionProposal, ChatAgentStep } from "../../../runtime/index.ts";
import { ensureDeviceId, readState } from "../../../state.ts";
import {
  buildTeamPublicPayload,
  deriveMemberSlugFromName,
  detectLocalIdentitySuggestion,
  probeLocalTeamConnection,
  probeUnownedDataCounts,
  type TeamProbeResult,
  type TeamPublicPayload,
  type UnownedDataCounts,
} from "../../../team-service.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

type ParsedConfigUserOverrides = {
  apiOrigin?: string;
  member?: string;
  displayName?: string;
  aliases?: string[];
};

function stripCommandPrefix(raw: string): string {
  return String(raw || "")
    .replace(/^\/config-user\b\s*/i, "")
    .trim();
}

export function parseConfigUserOverrides(userMessage = ""): ParsedConfigUserOverrides {
  const cleaned = stripCommandPrefix(userMessage);
  if (!cleaned) return {};
  const out: ParsedConfigUserOverrides = {};

  const urlMatch = /https?:\/\/[^\s"'<>，。；;,]+/i.exec(cleaned);
  if (urlMatch?.[0]) {
    out.apiOrigin = urlMatch[0].replace(/[.,;，。；]+$/, "");
  }

  const memberMatch = /(?:成员标识|成员|member|slug)\s*[:：=\s]\s*([a-zA-Z0-9._-]{1,32})/i.exec(
    cleaned,
  );
  if (memberMatch?.[1]) {
    const slug = deriveMemberSlugFromName(memberMatch[1]);
    if (slug) out.member = slug;
  }

  const displayMatch = /(?:显示名|昵称|名称|displayName)\s*[:：=\s]\s*([^\s,，。;；]{1,60})/i.exec(
    cleaned,
  );
  if (displayMatch?.[1]) {
    out.displayName = displayMatch[1].trim();
  }

  const aliasMatch = /(?:常用别名|别名|aliases?)\s*[:：=\s]\s*([^\n。;；]{1,120})/i.exec(cleaned);
  if (aliasMatch?.[1]) {
    const aliases = aliasMatch[1]
      .split(/[,\uFF0C、/\s]+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 20);
    if (aliases.length > 0) out.aliases = aliases;
  }

  return out;
}

export type ConfigUserBootstrapResult = {
  steps: ChatAgentStep[];
  markdown: string;
  proposal: ChatActionProposal;
  team: TeamPublicPayload;
  probe: TeamProbeResult;
  unownedCounts: UnownedDataCounts;
};

export async function runConfigUserBootstrap(options: {
  home: string;
  fallbackApiOrigin: string;
  userMessage?: string;
  emitStep?: {
    start: (step: ChatAgentStep) => void;
    done: (step: ChatAgentStep) => void;
  };
}): Promise<ConfigUserBootstrapResult> {
  const steps: ChatAgentStep[] = [];
  const pushStepStart = (step: ChatAgentStep) => {
    options.emitStep?.start(step);
  };
  const pushStepDone = (step: ChatAgentStep) => {
    steps.push(step);
    options.emitStep?.done(step);
  };

  const deviceId = ensureDeviceId(options.home);
  const currentState = readState(options.home);
  const team = buildTeamPublicPayload(currentState, options.fallbackApiOrigin, deviceId);
  const overrides = parseConfigUserOverrides(options.userMessage);

  const stepIdentityStart = Date.now();
  const stepIdentityBase: ChatAgentStep = {
    id: "step-config-user-identity",
    kind: "tool",
    title: "探测本机成员身份与设备信息",
    subtitle: "Team Identity",
    tool_name: "probe_local_identity",
    duration_ms: 0,
    status: "running",
    summary: "正在读取本机配置与 Git / 系统用户名…",
    detail: "",
  };
  pushStepStart(stepIdentityBase);

  const suggestion = await detectLocalIdentitySuggestion(options.home);
  const identitySummary = team.member
    ? `当前本机已配置为 ${team.displayName || team.member}（${team.member}）`
    : suggestion.suggestedSlug || suggestion.suggestedDisplayName
      ? `检测到本机${suggestion.source === "git" ? " Git " : "系统"}用户名「${suggestion.suggestedDisplayName || suggestion.suggestedSlug}」，已自动预填`
      : "尚未配置本机成员身份，请在下方卡片填写";

  pushStepDone({
    ...stepIdentityBase,
    duration_ms: Math.max(1, Date.now() - stepIdentityStart),
    status: "completed",
    summary: identitySummary,
    detail: JSON.stringify(
      {
        deviceId: team.deviceId,
        currentMember: team.member || null,
        currentDisplayName: team.displayName || null,
        currentApiOrigin: team.apiOrigin || null,
        defaultApiOrigin: team.defaultApiOrigin,
        suggestion,
        overrides,
      },
      null,
      2,
    ),
  });

  const targetOrigin = overrides.apiOrigin || team.apiOrigin || team.defaultApiOrigin;
  const stepProbeStart = Date.now();
  const stepProbeBase: ChatAgentStep = {
    id: "step-config-user-backend",
    kind: "tool",
    title: "探测共享服务端与 /mcp 连通性",
    subtitle: "Team Backend",
    tool_name: "probe_team_backend",
    duration_ms: 0,
    status: "running",
    summary: `正在探测 ${targetOrigin}（/health、/api/members、/mcp）…`,
    detail: "",
  };
  pushStepStart(stepProbeBase);

  const probe = await probeLocalTeamConnection(options.home, options.fallbackApiOrigin, {
    apiOrigin: targetOrigin,
  });
  const unownedCounts: UnownedDataCounts = probe.api.ok
    ? await probeUnownedDataCounts(options.home, probe.apiOrigin)
    : { requirements: 0, workspaces: 0, total: 0 };

  const probeSummary = probe.ok
    ? `已连通 ${probe.apiOrigin}（${probe.latencyMs}ms · ${probe.api.memberCount} 位成员 · /mcp ${
        probe.mcp.ok ? `${probe.mcp.toolCount} 工具` : "暂未就绪"
      }）`
    : probe.health.ok
      ? `服务端可达，但访问团队 API 需鉴权或受限：${probe.api.error || "请检查团队访问口令"}`
      : `暂未连通 ${probe.apiOrigin}（${probe.health.error || "请在下方填写正确的局域网服务端地址"}）`;

  pushStepDone({
    ...stepProbeBase,
    duration_ms: Math.max(1, Date.now() - stepProbeStart),
    status: probe.ok ? "completed" : "error",
    summary: probeSummary,
    detail: JSON.stringify(
      {
        probe,
        unownedCounts,
      },
      null,
      2,
    ),
  });

  const prefilledApiOrigin = overrides.apiOrigin ?? team.apiOrigin;
  const prefilledMember = overrides.member || team.member || suggestion.suggestedSlug || "";
  const prefilledDisplayName =
    overrides.displayName || team.displayName || suggestion.suggestedDisplayName || "";
  const prefilledAliases = overrides.aliases?.length ? overrides.aliases : team.aliases;
  const isOnboarding = team.needsOnboarding;

  const lines: string[] = [];
  if (isOnboarding) {
    lines.push(
      "你好，欢迎接入 **Code Workspace**！已完成本机用户名与服务端探测，请直接在下方卡片核对并保存（单人使用可点「保持单机模式」）。",
    );
  } else {
    lines.push("已完成本机身份与团队共享连接探测，请在下方卡片调整并确认保存。");
  }
  if (!probe.ok && probe.health.ok) {
    lines.push(
      "",
      "> 服务端已开启访问保护，请在下方填写团队访问口令（仅保存在当前电脑，绝不写入共享数据库）。",
    );
  } else if (!probe.ok) {
    lines.push(
      "",
      `> 暂未连通 \`${probe.apiOrigin}\`（${probe.health.error || "请确认服务端地址"}），可在下方修改局域网服务端地址并点击「测试连接」。`,
    );
  }

  const markdown = lines.join("\n");
  const proposal: ChatActionProposal = {
    intent: "configure_user",
    title: isOnboarding ? "首次接入：配置本机成员与团队共享" : "配置本机成员与团队共享",
    payload: {
      api_origin: prefilledApiOrigin,
      member: prefilledMember,
      display_name: prefilledDisplayName,
      aliases: prefilledAliases,
      im_handles: {
        wecom_userid: team.imHandles?.wecomUserId || "",
        mobile: team.imHandles?.mobile || "",
        feishu_open_id: team.imHandles?.feishuOpenId || "",
      },
      claim_unowned: false,
      clear_team_token: false,
    },
    preview: {
      is_onboarding: isOnboarding,
      effective_api_origin: probe.apiOrigin,
      default_api_origin: team.defaultApiOrigin,
      current_member: team.member,
      current_display_name: team.displayName,
      device_id: team.deviceId,
      team_token_set: team.teamTokenSet,
      suggestion,
      probe,
      existing_members: probe.api.members,
      unowned_counts: unownedCounts,
      mcp_endpoint: team.mcpEndpoint,
      mcp_config_snippet: team.mcpConfigSnippet,
    },
  };

  return { steps, markdown, proposal, team, probe, unownedCounts };
}

export const configUserSkillHandler: RegisteredSkillHandler = {
  id: "config-user",
  async executeFromChat(ctx: SkillChatInvocation, _doc: LoadedSkillDocument) {
    const result = await runConfigUserBootstrap({
      home: ctx.home,
      fallbackApiOrigin: ctx.apiOrigin,
      userMessage: ctx.userMessage,
      emitStep: ctx.emitStep,
    });
    ctx.onTextDelta?.(result.markdown);
    ctx.emitProposal(result.proposal);
    return {
      markdown: result.markdown,
      proposals: [result.proposal],
      usageTokens: 0,
      data: {
        team: result.team,
        probe: result.probe,
        unownedCounts: result.unownedCounts,
      },
    };
  },
};
