import fs from "node:fs";
import path from "node:path";
import { resolveApiOrigin } from "../../../api-client.ts";
import {
  fetchAllApiPages,
  fetchTeamMembers,
  type RepositoryDto,
  type WorkspaceDto,
} from "../../../agent-tool-helpers.ts";
import { tryGit, type ChatActionProposal, type ChatAgentStep } from "../../../runtime/index.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

export const watchDeploySkillHandler: RegisteredSkillHandler = {
  id: "watch-deploy",
  async executeFromChat(ctx: SkillChatInvocation, _doc: LoadedSkillDocument) {
    const state = ctx.loadState();
    const currentMember = (state.team?.member || "").trim().toLowerCase();
    const cfg = state.pipelineWatch ?? {};

    const stepStart = Date.now();
    const stepBase: ChatAgentStep = {
      id: "step-watch-deploy-prepare",
      kind: "tool",
      title: "识别目标仓库、Commit 与 CI/ArgoCD MCP 配置",
      subtitle: "Deploy Watch",
      tool_name: "prepare_deploy_watch",
      duration_ms: 0,
      status: "running",
      summary: "正在读取仓库配置、本机提交与流水线追踪绑定…",
      detail: "",
    };
    ctx.emitStep.start(stepBase);

    const [repositories, workspaces, members] = await Promise.all([
      fetchAllApiPages<RepositoryDto>(ctx.apiOrigin, "/api/repositories"),
      fetchAllApiPages<WorkspaceDto>(ctx.apiOrigin, "/api/workspaces"),
      fetchTeamMembers(ctx.apiOrigin),
    ]);

    const repoMention = ctx.mentions.find((m) => m.type === "repository");
    const wsMention = ctx.mentions.find((m) => m.type === "workspace");
    const reqMention = ctx.mentions.find((m) => m.type === "requirement");
    const memberMentions = ctx.mentions.filter((m) => m.type === "member").map((m) => m.id);

    const cleanedMsg = ctx.userMessage.replace(/^\/watch-deploy\b\s*/i, "").trim();
    const env = /\bstaging\b/i.test(cleanedMsg) ? "staging" : "test";

    let targetRepo = repoMention ? repositories.find((r) => r.id === repoMention.id) : undefined;
    const selectedWs = wsMention
      ? workspaces.find((w) => w.id === wsMention.id)
      : reqMention
        ? workspaces.find((w) => !w.archived_at && w.requirement_id === reqMention.id)
        : undefined;
    if (!targetRepo && selectedWs?.repositories?.length) {
      targetRepo = repositories.find((r) => r.id === selectedWs.repositories![0]!.repository_id);
    }
    if (!targetRepo) {
      targetRepo = repositories.find((r) =>
        cleanedMsg.toLowerCase().includes(r.alias.toLowerCase()),
      );
    }
    if (!targetRepo && repositories.length > 0) {
      targetRepo = repositories[0];
    }

    let commitSha = "";
    if (targetRepo) {
      const mount = selectedWs ? state.mounts[selectedWs.id] : undefined;
      const folder =
        mount?.repositoryFolders?.[targetRepo.id] ||
        (mount?.directory ? path.join(mount.directory, targetRepo.alias) : "") ||
        state.repositoryPaths?.[targetRepo.id] ||
        "";
      if (folder && fs.existsSync(folder)) {
        const sha = await tryGit(folder, ["rev-parse", "--short=12", "HEAD"]).catch(
          () => undefined,
        );
        commitSha = (sha || "").trim();
      }
    }

    const notifyMembers = [
      ...new Set([...(currentMember ? [currentMember] : []), ...memberMentions]),
    ];
    const hasCiMcp = Boolean(cfg.ciMcpServerId && cfg.ciToolName);
    const hasArgoMcp = Boolean(cfg.argoMcpServerId && cfg.argoToolName);
    const effectiveOrigin = resolveApiOrigin(state, ctx.apiOrigin);

    ctx.emitStep.done({
      ...stepBase,
      duration_ms: Math.max(1, Date.now() - stepStart),
      status: "completed",
      summary: `已准备追踪 ${targetRepo?.alias || "待选仓库"}（${env}）· CI MCP ${hasCiMcp ? "已绑定" : "未绑定"} · ArgoCD MCP ${hasArgoMcp ? "已绑定" : "未绑定"}`,
      detail: JSON.stringify(
        {
          repo: targetRepo?.alias || null,
          environment: env,
          commitSha: commitSha || null,
          hasCiMcp,
          hasArgoMcp,
        },
        null,
        2,
      ),
    });

    const lines = [
      `已准备好 **${targetRepo?.alias || "目标仓库"}**（\`${env}\` 环境）的构建与部署追踪配置，确认后将在后台实时跟进并在终态通过公共群机器人提醒相关成员：`,
    ];
    if (!hasCiMcp && !hasArgoMcp) {
      lines.push(
        "",
        `> 当前本机尚未在「设置 → 流水线联动」绑定公司 CI/CD MCP 或 ArgoCD MCP 工具；启动后仍可通过 Webhook（\`${effectiveOrigin}/webhooks/deploy/generic\`）实时接收回调，或前往设置页绑定已有 MCP 工具开启零改造自动轮询。`,
      );
    }

    const proposal: ChatActionProposal = {
      intent: "start_deploy_watch",
      title: `追踪 ${targetRepo?.alias || "仓库"} (${env}) 构建与部署`,
      payload: {
        repository_id: targetRepo?.id ?? null,
        repo_alias: targetRepo?.alias || "",
        workspace_id: selectedWs?.id ?? null,
        requirement_id: reqMention?.id ?? selectedWs?.requirement_id ?? null,
        target_branch: env,
        environment: env,
        commit_sha: commitSha,
        track_ci: true,
        track_deploy: true,
        notify_members: notifyMembers,
      },
      preview: {
        ci_mcp_configured: hasCiMcp,
        argo_mcp_configured: hasArgoMcp,
        ci_tool_label: hasCiMcp ? `${cfg.ciMcpServerId} / ${cfg.ciToolName}` : "",
        argo_tool_label: hasArgoMcp ? `${cfg.argoMcpServerId} / ${cfg.argoToolName}` : "",
        webhook_url: `${effectiveOrigin}/webhooks/deploy/generic`,
        repositories: repositories.map((r) => ({ id: r.id, alias: r.alias })),
        members: members.map((m) => ({ slug: m.slug, display_name: m.display_name })),
      },
    };

    const md = lines.join("\n");
    ctx.onTextDelta?.(md);
    ctx.emitProposal(proposal);
    return { markdown: md, proposals: [proposal], usageTokens: 0 };
  },
};
