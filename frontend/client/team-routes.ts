import type { FastifyInstance } from "fastify";
import { runConfigUserBootstrap } from "./skills/builtin/config-user/skill.ts";
import { ensureDeviceId, readState, stateDirectory } from "./state.ts";
import {
  buildTeamPublicPayload,
  probeLocalTeamConnection,
  saveLocalTeamConfig,
  type TeamProbeInput,
  type TeamSaveInput,
} from "./team-service.ts";

export function registerTeamRoutes(
  app: FastifyInstance,
  home = stateDirectory(),
  fallbackApiOrigin = process.env.CWM_API_ORIGIN || "http://127.0.0.1:8000",
  options?: { onTeamModeDisabled?: () => void },
) {
  app.get("/local/team", async () => {
    const deviceId = ensureDeviceId(home);
    return buildTeamPublicPayload(readState(home), fallbackApiOrigin, deviceId);
  });

  app.patch("/local/team", async (request) => {
    const body = (request.body ?? {}) as TeamSaveInput;
    const saved = await saveLocalTeamConfig(home, fallbackApiOrigin, body);
    if (!saved.enabled) {
      options?.onTeamModeDisabled?.();
    }
    return saved;
  });

  app.post("/local/team/test", async (request) => {
    const body = (request.body ?? {}) as TeamProbeInput;
    return await probeLocalTeamConnection(home, fallbackApiOrigin, body);
  });

  app.post("/local/team/onboarding-bootstrap", async (request) => {
    const body = (request.body ?? {}) as { userMessage?: string };
    const result = await runConfigUserBootstrap({
      home,
      fallbackApiOrigin,
      userMessage: typeof body.userMessage === "string" ? body.userMessage : "",
    });
    return {
      steps: result.steps,
      markdown: result.markdown,
      proposal: result.proposal,
      team: result.team,
      probe: result.probe,
    };
  });

  app.post("/local/team/onboarding-apply", async (request) => {
    const body = (request.body ?? {}) as {
      api_origin?: string;
      apiOrigin?: string;
      member?: string;
      display_name?: string;
      displayName?: string;
      aliases?: string[] | string;
      im_handles?: { wecom_userid?: string; mobile?: string; feishu_open_id?: string };
      imHandles?: { wecomUserId?: string; mobile?: string; feishuOpenId?: string };
      team_token?: string;
      teamToken?: string;
      clear_team_token?: boolean;
      clearTeamToken?: boolean;
      claim_unowned?: boolean;
      claimUnowned?: boolean;
      allow_member_switch?: boolean;
      allowMemberSwitch?: boolean;
      onboarding_dismissed?: boolean;
      onboardingDismissed?: boolean;
    };

    const dismiss = Boolean(body.onboardingDismissed ?? body.onboarding_dismissed);
    if (dismiss) {
      const saved = await saveLocalTeamConfig(home, fallbackApiOrigin, {
        enabled: false,
        onboardingDismissed: true,
      });
      options?.onTeamModeDisabled?.();
      return {
        status: "dismissed" as const,
        team: saved,
        result: {
          dismissed: true,
          member: saved.member,
          display_name: saved.displayName,
          effective_api_origin: saved.effectiveApiOrigin,
        },
      };
    }

    const memberRaw = typeof body.member === "string" ? body.member.trim() : "";
    if (!memberRaw) {
      throw new Error("请填写本机成员标识（如 jason、alice），或点击「保持单机模式」");
    }

    const rawAliases = body.aliases;
    const aliases = Array.isArray(rawAliases)
      ? rawAliases.map((item) => String(item ?? "").trim()).filter(Boolean)
      : typeof rawAliases === "string"
        ? rawAliases
            .split(/[,\uFF0C、/\n]+/)
            .map((item) => item.trim())
            .filter(Boolean)
        : undefined;

    const apiOrigin =
      body.apiOrigin !== undefined
        ? body.apiOrigin
        : body.api_origin !== undefined
          ? body.api_origin
          : undefined;
    const displayName =
      body.displayName !== undefined
        ? body.displayName
        : body.display_name !== undefined
          ? body.display_name
          : undefined;
    const teamToken =
      body.teamToken !== undefined
        ? body.teamToken
        : body.team_token !== undefined
          ? body.team_token
          : undefined;
    const clearTeamToken = Boolean(body.clearTeamToken ?? body.clear_team_token);
    const claimUnowned = Boolean(body.claimUnowned ?? body.claim_unowned);
    const allowMemberSwitch = Boolean(body.allowMemberSwitch ?? body.allow_member_switch);

    const rawIm = body.imHandles ?? body.im_handles;
    const imHandles = rawIm
      ? {
          wecomUserId:
            "wecomUserId" in rawIm
              ? rawIm.wecomUserId
              : "wecom_userid" in rawIm
                ? rawIm.wecom_userid
                : undefined,
          mobile: rawIm.mobile,
          feishuOpenId:
            "feishuOpenId" in rawIm
              ? rawIm.feishuOpenId
              : "feishu_open_id" in rawIm
                ? rawIm.feishu_open_id
                : undefined,
        }
      : undefined;

    const saved = await saveLocalTeamConfig(home, fallbackApiOrigin, {
      enabled: true,
      ...(apiOrigin !== undefined ? { apiOrigin } : {}),
      member: memberRaw,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(aliases !== undefined ? { aliases } : {}),
      ...(imHandles ? { imHandles } : {}),
      ...(teamToken !== undefined ? { teamToken } : {}),
      clearTeamToken,
      claimUnowned,
      allowMemberSwitch,
      onboardingDismissed: false,
    });
    const probe = await probeLocalTeamConnection(home, fallbackApiOrigin, {
      apiOrigin: saved.effectiveApiOrigin,
    });

    return {
      status: "succeeded" as const,
      team: saved,
      probe,
      result: {
        member: saved.member,
        display_name: saved.displayName || saved.member,
        aliases: saved.aliases,
        api_origin: saved.apiOrigin,
        effective_api_origin: saved.effectiveApiOrigin,
        team_token_set: saved.teamTokenSet,
        profile_synced: saved.profileSynced,
        claimed: saved.claimed ?? null,
        member_changed: saved.memberChanged,
        origin_changed: saved.originChanged,
        mcp_endpoint: saved.mcpEndpoint,
        mcp_config_snippet: saved.mcpConfigSnippet,
        probe,
        href: "/settings#settings-team",
        label: "前往团队与共享设置",
      },
    };
  });
}
