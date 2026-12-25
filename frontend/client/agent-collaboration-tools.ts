import { clientBackendFetch } from "./api-client.ts";
import {
  fetchAllApiPages,
  fetchTeamMembers,
  resolveOwnerSlug,
  type RepositoryDto,
} from "./agent-tool-helpers.ts";
import type { ChatActionProposal, ChatAgentTool } from "./runtime/index.ts";
import type { ClientState } from "./state.ts";

type HandoffSummaryDto = {
  id: string;
  title: string;
  from_member: string;
  from_display_name: string;
  to_member: string;
  to_display_name: string;
  status: string;
  requirement_key: string;
  summary_md: string;
  deploy_watch?: {
    id: string;
    repo_alias: string;
    environment: string;
    overall_status: string;
    ci_status: string;
    deploy_status: string;
  } | null;
  created_at: string;
};

type DeployWatchItemDto = {
  id: string;
  owner: string;
  owner_display_name: string;
  repo_alias: string;
  target_branch: string;
  environment: string;
  commit_sha: string;
  ci_status: string;
  deploy_status: string;
  overall_status: string;
  ci_summary: string;
  deploy_summary: string;
  ci_url: string;
  deploy_url: string;
  created_at: string;
};

export function createChatCollaborationTools(
  apiOrigin: string,
  loadState: () => ClientState,
): ChatAgentTool[] {
  return [
    {
      name: "list_agent_handoffs",
      label: "查询 Agent 交付单",
      category: "Team Collaboration",
      description:
        "查询团队成员之间的结构化 Agent 交付单（如 Jason 交付给 Alice 的接口契约、分支改动、Wiki 文档与签收状态）。支持按 box（inbox/outbox/mine/all）、成员或状态筛选。",
      parameters: {
        type: "object",
        properties: {
          box: {
            type: "string",
            enum: ["inbox", "outbox", "mine", "all"],
            description: "查询维度：inbox（收件箱）/ outbox（发出）/ mine / all（默认 mine）",
          },
          member: {
            type: "string",
            description: "可选，按成员（slug、显示名或别名）查询；留空默认当前成员",
          },
          status: {
            type: "string",
            description:
              "可选，按状态筛选（waiting_deploy / pending / accepted / changes_requested / completed）",
          },
        },
      },
      execute: async (args) => {
        const box = String(args.box || "mine").trim() || "mine";
        const memberRaw = String(args.member || "").trim();
        const status = String(args.status || "").trim();
        const params = new URLSearchParams({ box, page: "1", page_size: "30" });
        if (memberRaw) {
          const members = await fetchTeamMembers(apiOrigin);
          params.set("member", resolveOwnerSlug(members, memberRaw));
        }
        if (status) params.set("status", status);
        const res = await clientBackendFetch(apiOrigin, `/api/handoffs?${params.toString()}`);
        if (!res.ok) throw new Error(`查询交付单失败（HTTP ${res.status}）`);
        const body = (await res.json()) as { items?: HandoffSummaryDto[]; total?: number };
        const items = body.items ?? [];
        return {
          summary: `查询到 ${body.total ?? items.length} 条 Agent 交付单`,
          data: { total: body.total ?? items.length, items },
        };
      },
    },
    {
      name: "list_deploy_watches",
      label: "查询构建部署追踪",
      category: "CI/CD & ArgoCD",
      description:
        "查询仓库合入 test / staging 后的 CI/CD 构建与 ArgoCD 部署追踪状态（含 commit、CI 状态、ArgoCD 同步状态与日志链接）。",
      parameters: {
        type: "object",
        properties: {
          repo_alias: { type: "string", description: "可选，按仓库别名筛选" },
          environment: { type: "string", description: "可选，按环境筛选（如 test / staging）" },
          owner: { type: "string", description: "可选，按触发人（slug/显示名/别名）筛选" },
          status: {
            type: "string",
            description: "可选，按总状态筛选（watching / succeeded / failed / timeout）",
          },
        },
      },
      execute: async (args) => {
        const params = new URLSearchParams({ page: "1", page_size: "20" });
        if (typeof args.repo_alias === "string" && args.repo_alias.trim()) {
          params.set("repo_alias", args.repo_alias.trim());
        }
        if (typeof args.environment === "string" && args.environment.trim()) {
          params.set("environment", args.environment.trim().toLowerCase());
        }
        if (typeof args.owner === "string" && args.owner.trim()) {
          const members = await fetchTeamMembers(apiOrigin);
          params.set("owner", resolveOwnerSlug(members, args.owner.trim()));
        }
        if (typeof args.status === "string" && args.status.trim()) {
          params.set("status", args.status.trim().toLowerCase());
        }
        const res = await clientBackendFetch(
          apiOrigin,
          `/api/pipelines/watches?${params.toString()}`,
        );
        if (!res.ok) throw new Error(`查询构建部署状态失败（HTTP ${res.status}）`);
        const body = (await res.json()) as { items?: DeployWatchItemDto[]; total?: number };
        const items = body.items ?? [];
        return {
          summary: `查询到 ${body.total ?? items.length} 条构建部署追踪记录`,
          data: { total: body.total ?? items.length, items },
        };
      },
    },
    {
      name: "propose_create_handoff",
      label: "生成 Agent 交付单卡片",
      category: "Team Collaboration",
      actionMeta: {
        intent: "create_handoff",
        risk: "external",
        defaultOutputKey: "id",
        outputFields: ["id", "to_member", "handoff_status"],
      },
      description:
        "整理结构化跨成员 Agent 交付单确认卡片（含接收成员、交付摘要、涉及仓库/分支/接口契约、Wiki 链接、交接清单与给下游 Agent 的接力指引；支持可选等待 test 环境部署成功后自动解锁并 @提醒）。",
      parameters: {
        type: "object",
        properties: {
          to_member: {
            type: "string",
            description: "必填，接收成员标识、显示名或别名（如 alice）",
          },
          title: { type: "string", description: "必填，交付单标题" },
          summary_md: { type: "string", description: "交付内容摘要（Markdown）" },
          requirement_id: { type: "string", description: "可选，关联需求 UUID" },
          source_workspace_id: { type: "string", description: "可选，发起方 Workspace UUID" },
          deploy_watch_id: { type: "string", description: "可选，关联的构建部署追踪 ID" },
          wait_for_deploy: {
            type: "boolean",
            description: "是否等待关联 deploy_watch 成功后自动解锁交付，默认 false",
          },
          notify_group: {
            type: "boolean",
            description: "是否在公共群机器人原生 @接收成员，默认 true",
          },
          downstream_prompt: {
            type: "string",
            description: "给下游成员 Agent 签收后的开局接力指引",
          },
          wiki_links: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                url: { type: "string" },
              },
              required: ["url"],
            },
            description: "可选，关联的 Wiki 或接口文档链接列表",
          },
          repositories: {
            type: "array",
            items: {
              type: "object",
              properties: {
                alias: { type: "string" },
                branch: { type: "string" },
                target_branch: { type: "string" },
                commit_sha: { type: "string" },
                api_contracts: { type: "array", items: { type: "string" } },
                changed_files: { type: "array", items: { type: "string" } },
              },
              required: ["alias"],
            },
            description: "可选，上游涉及的仓库、分支与接口契约列表",
          },
          checklist: {
            type: "array",
            items: { type: "string" },
            description: "可选，下游联调/核对清单",
          },
        },
        required: ["to_member", "title"],
      },
      execute: async (args) => {
        const members = await fetchTeamMembers(apiOrigin);
        const toSlug = resolveOwnerSlug(members, String(args.to_member || "").trim());
        const target = members.find((m) => m.slug === toSlug);
        const title = String(args.title || "").trim();
        if (!toSlug || !title) {
          throw new Error("创建交付单需要指定接收成员（to_member）与标题（title）");
        }
        const checklist = Array.isArray(args.checklist)
          ? args.checklist
              .map((item) => String(item ?? "").trim())
              .filter(Boolean)
              .map((text) => ({ text, done: false }))
          : [];
        const wikiLinks = Array.isArray(args.wiki_links)
          ? (args.wiki_links as Array<{ title?: string; url?: string }>)
              .filter((w) => typeof w?.url === "string" && w.url.trim())
              .map((w) => ({ title: String(w.title || "").trim(), url: String(w.url).trim() }))
          : [];
        const repositories = Array.isArray(args.repositories)
          ? (args.repositories as Array<Record<string, unknown>>)
              .filter((r) => typeof r?.alias === "string" && String(r.alias).trim())
              .map((r) => ({
                alias: String(r.alias).trim(),
                branch: String(r.branch || "").trim(),
                target_branch: String(r.target_branch || "").trim(),
                commit_sha: String(r.commit_sha || "").trim(),
                api_contracts: Array.isArray(r.api_contracts) ? r.api_contracts.map(String) : [],
                changed_files: Array.isArray(r.changed_files) ? r.changed_files.map(String) : [],
              }))
          : [];

        const proposal: ChatActionProposal = {
          intent: "create_handoff",
          title: `向 ${target?.display_name || toSlug} 交付：${title}`,
          payload: {
            to_member: toSlug,
            title,
            summary_md: String(args.summary_md || "").trim(),
            requirement_id:
              typeof args.requirement_id === "string" ? args.requirement_id.trim() || null : null,
            source_workspace_id:
              typeof args.source_workspace_id === "string"
                ? args.source_workspace_id.trim() || null
                : null,
            deploy_watch_id:
              typeof args.deploy_watch_id === "string" ? args.deploy_watch_id.trim() || null : null,
            wait_for_deploy: Boolean(args.wait_for_deploy),
            notify_group: args.notify_group !== false,
            payload: {
              repositories,
              wiki_links: wikiLinks,
              checklist,
              downstream_prompt: String(args.downstream_prompt || "").trim(),
            },
          },
          preview: {
            from_member: loadState().team?.member || "",
            to_member: toSlug,
            to_display_name: target?.display_name || toSlug,
            members: members.map((m) => ({
              slug: m.slug,
              display_name: m.display_name,
            })),
          },
        };
        return {
          summary: `已生成向 ${target?.display_name || toSlug} 的 Agent 交付单确认卡片`,
          data: { proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_send_team_reminder",
      label: "公共群 @成员 提醒",
      category: "Team Collaboration",
      actionMeta: {
        intent: "send_team_reminder",
        risk: "external",
        defaultOutputKey: "state",
        outputFields: ["state", "mentioned_members"],
        refreshPreviewBeforeConfirm: true,
      },
      description:
        "生成公共群机器人原生 @成员 提醒确认卡片（复用企业微信 / 飞书「团队协作与部署提醒」群机器人，按成员档案的 userid/手机号/open_id 触发真 @提醒）。",
      parameters: {
        type: "object",
        properties: {
          target_members: {
            type: "array",
            items: { type: "string" },
            description: "必填，需要 @提醒 的成员标识、显示名或别名列表",
          },
          title: { type: "string", description: "可选，提醒标题" },
          content: { type: "string", description: "必填，提醒正文内容" },
        },
        required: ["target_members", "content"],
      },
      execute: async (args) => {
        const members = await fetchTeamMembers(apiOrigin);
        const rawTargets = Array.isArray(args.target_members)
          ? args.target_members.map((item) => String(item ?? "").trim()).filter(Boolean)
          : [];
        const resolved = [
          ...new Set(rawTargets.map((item) => resolveOwnerSlug(members, item)).filter(Boolean)),
        ];
        const content = String(args.content || "").trim();
        if (!resolved.length || !content) {
          throw new Error("发送公共群提醒需要指定至少一位成员与提醒内容");
        }
        const labels = resolved.map(
          (slug) => members.find((m) => m.slug === slug)?.display_name || slug,
        );
        const title = String(args.title || "").trim() || `团队协作提醒（@${labels.join(" @")}）`;
        const proposal: ChatActionProposal = {
          intent: "send_team_reminder",
          title: `公共群 @${labels.join("、")} 提醒`,
          payload: {
            target_members: resolved,
            title,
            content,
            confirm_repeat: false,
          },
          preview: {
            member_labels: labels,
            members: members.map((m) => ({
              slug: m.slug,
              display_name: m.display_name,
            })),
          },
        };
        return {
          summary: `已生成公共群 @${labels.join("、")} 提醒确认卡片`,
          data: { proposal },
          proposal,
        };
      },
    },
    {
      name: "propose_start_deploy_watch",
      label: "追踪 CI/CD 与 ArgoCD 部署",
      category: "CI/CD & ArgoCD",
      actionMeta: {
        intent: "start_deploy_watch",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["id", "repo_alias", "environment", "overall_status"],
      },
      description:
        "生成构建部署追踪确认卡片：对指定仓库与环境（默认 test）启动后台 CI/CD MCP + ArgoCD MCP 自动追踪（并同步接收 Webhook 回调），到达终态后自动公共群 @提醒 并解锁关联的下游交付单。",
      parameters: {
        type: "object",
        properties: {
          repo_alias: { type: "string", description: "必填，目标仓库别名" },
          environment: { type: "string", description: "可选，目标环境（默认 test，可选 staging）" },
          target_branch: { type: "string", description: "可选，目标分支（默认同 environment）" },
          commit_sha: { type: "string", description: "可选，目标提交 SHA" },
          notify_members: {
            type: "array",
            items: { type: "string" },
            description: "可选，构建部署完成后需要 @提醒 的成员列表（默认当前成员）",
          },
          workspace_id: { type: "string", description: "可选，关联 Workspace UUID" },
          requirement_id: { type: "string", description: "可选，关联需求 UUID" },
        },
        required: ["repo_alias"],
      },
      execute: async (args) => {
        const repoAlias = String(args.repo_alias || "").trim();
        if (!repoAlias) throw new Error("请指定要追踪构建部署的仓库别名");
        const [repos, members] = await Promise.all([
          fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories"),
          fetchTeamMembers(apiOrigin),
        ]);
        const matchedRepo = repos.find(
          (item) => item.alias.toLowerCase() === repoAlias.toLowerCase(),
        );
        const env =
          String(args.environment || "test")
            .trim()
            .toLowerCase() || "test";
        const targetBranch = String(args.target_branch || env).trim() || env;
        const currentMember = loadState().team?.member || "";
        const rawNotify = Array.isArray(args.notify_members)
          ? args.notify_members.map(String).filter(Boolean)
          : currentMember
            ? [currentMember]
            : [];
        const notifySlugs = [
          ...new Set(rawNotify.map((item) => resolveOwnerSlug(members, item)).filter(Boolean)),
        ];
        const cfg = loadState().pipelineWatch ?? {};
        const proposal: ChatActionProposal = {
          intent: "start_deploy_watch",
          title: `追踪 ${matchedRepo?.alias || repoAlias} (${env}) 构建与部署`,
          payload: {
            repository_id: matchedRepo?.id ?? null,
            repo_alias: matchedRepo?.alias || repoAlias,
            workspace_id:
              typeof args.workspace_id === "string" ? args.workspace_id.trim() || null : null,
            requirement_id:
              typeof args.requirement_id === "string" ? args.requirement_id.trim() || null : null,
            target_branch: targetBranch,
            environment: env,
            commit_sha: String(args.commit_sha || "").trim(),
            track_ci: true,
            track_deploy: true,
            notify_members: notifySlugs,
          },
          preview: {
            ci_mcp_configured: Boolean(cfg.ciMcpServerId && cfg.ciToolName),
            argo_mcp_configured: Boolean(cfg.argoMcpServerId && cfg.argoToolName),
            ci_tool_label: cfg.ciToolName ? `${cfg.ciMcpServerId} / ${cfg.ciToolName}` : "",
            argo_tool_label: cfg.argoToolName ? `${cfg.argoMcpServerId} / ${cfg.argoToolName}` : "",
            members: members.map((m) => ({ slug: m.slug, display_name: m.display_name })),
          },
        };
        return {
          summary: `已生成追踪 ${matchedRepo?.alias || repoAlias} (${env}) 构建部署的确认卡片`,
          data: { proposal },
          proposal,
        };
      },
    },
  ];
}
