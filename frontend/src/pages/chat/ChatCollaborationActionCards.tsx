import { Activity, BellRing, Send } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { Link } from "react-router-dom";
import type { ChatActionCard } from "../../api/chat.ts";
import { useMembers, useRepositories } from "../../api/hooks.ts";
import { useTeamMode } from "../../api/local.ts";

type MemberOption = { slug: string; display_name: string };

type HandoffPayloadInner = {
  repositories?: Array<{
    alias?: string;
    branch?: string;
    commit_sha?: string;
    api_contracts?: string[];
  }>;
  wiki_links?: Array<{ title?: string; url?: string }>;
  checklist?: Array<{ text?: string; done?: boolean }>;
  downstream_prompt?: string;
};

export type ChatCollaborationActionCardsProps = {
  intent: ChatActionCard["intent"];
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  editable: boolean;
  busy: boolean;
  setPayload: Dispatch<SetStateAction<Record<string, unknown>>>;
};

export function CollaborationIntentIcon({
  intent,
  size = 15,
}: {
  intent: ChatActionCard["intent"];
  size?: number;
}) {
  if (intent === "create_handoff") return <Send size={size} />;
  if (intent === "send_team_reminder") return <BellRing size={size} />;
  if (intent === "start_deploy_watch") return <Activity size={size} />;
  return null;
}

function resolveMemberOptions(
  previewMembers: unknown,
  fetchedMembers?: Array<{ slug: string; display_name: string }>,
): MemberOption[] {
  const map = new Map<string, MemberOption>();
  if (Array.isArray(previewMembers)) {
    for (const item of previewMembers) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { slug?: unknown }).slug === "string"
      ) {
        const slug = String((item as { slug: string }).slug).trim();
        if (slug) {
          map.set(slug, {
            slug,
            display_name: String((item as { display_name?: string }).display_name || slug),
          });
        }
      }
    }
  }
  for (const item of fetchedMembers ?? []) {
    if (item.slug && !map.has(item.slug)) {
      map.set(item.slug, { slug: item.slug, display_name: item.display_name || item.slug });
    }
  }
  return [...map.values()];
}

export function ChatCollaborationActionCards({
  intent,
  payload,
  preview,
  editable,
  busy,
  setPayload,
}: ChatCollaborationActionCardsProps) {
  const teamMode = useTeamMode();
  const membersQuery = useMembers(teamMode.enabled);
  const reposQuery = useRepositories(100);
  const memberOptions = resolveMemberOptions(preview.members, membersQuery.data?.items);

  if (intent === "create_handoff") {
    const inner = (
      payload.payload && typeof payload.payload === "object" ? payload.payload : {}
    ) as HandoffPayloadInner;
    const repos = Array.isArray(inner.repositories) ? inner.repositories : [];
    const wikiLinks = Array.isArray(inner.wiki_links) ? inner.wiki_links : [];
    const checklist = Array.isArray(inner.checklist) ? inner.checklist : [];
    const toMember = String(payload.to_member || "");
    const deployWatchId = String(payload.deploy_watch_id || "");
    const matchedWatch =
      preview.matched_watch && typeof preview.matched_watch === "object"
        ? (preview.matched_watch as {
            repo_alias?: string;
            environment?: string;
            overall_status?: string;
          })
        : null;

    return (
      <div className="chat-card-form">
        <div className="chat-card-grid">
          <label>
            接收成员
            {memberOptions.length > 0 ? (
              <select
                aria-label="接收成员"
                value={toMember}
                disabled={!editable || busy}
                onChange={(event) =>
                  setPayload((current) => ({ ...current, to_member: event.target.value }))
                }
              >
                <option value="">请选择接收成员</option>
                {memberOptions.map((item) => (
                  <option key={item.slug} value={item.slug}>
                    {item.display_name} ({item.slug})
                  </option>
                ))}
              </select>
            ) : (
              <input
                aria-label="接收成员"
                value={toMember}
                disabled={!editable || busy}
                placeholder="例如 alice"
                onChange={(event) =>
                  setPayload((current) => ({ ...current, to_member: event.target.value }))
                }
              />
            )}
          </label>
          <label>
            交付标题
            <input
              aria-label="交付标题"
              value={String(payload.title || "")}
              disabled={!editable || busy}
              placeholder="例如 订单导出接口已完成并合入 test"
              onChange={(event) =>
                setPayload((current) => ({ ...current, title: event.target.value }))
              }
            />
          </label>
        </div>

        <label>
          交付摘要与接口说明（Markdown）
          <textarea
            aria-label="交付摘要"
            rows={4}
            value={String(payload.summary_md || "")}
            disabled={!editable || busy}
            placeholder="写明已完成内容、新增/变更接口、测试账号或联调注意事项"
            onChange={(event) =>
              setPayload((current) => ({ ...current, summary_md: event.target.value }))
            }
          />
        </label>

        <label>
          给下游 Agent 的接力指引（签收后自动写入 .cwm-handoff.md）
          <input
            aria-label="下游接力指引"
            value={String(inner.downstream_prompt || "")}
            disabled={!editable || busy}
            placeholder="例如：请基于最新接口契约补齐前端联调与边界单测"
            onChange={(event) =>
              setPayload((current) => ({
                ...current,
                payload: {
                  ...inner,
                  downstream_prompt: event.target.value,
                },
              }))
            }
          />
        </label>

        {repos.length > 0 || wikiLinks.length > 0 || checklist.length > 0 ? (
          <div className="chat-collab-digest">
            {repos.length > 0 ? (
              <p className="chat-card-meta">
                附带仓库：
                {repos
                  .map(
                    (r) =>
                      `${r.alias || ""}${r.branch ? ` (${r.branch})` : ""}${r.commit_sha ? ` ${r.commit_sha.slice(0, 7)}` : ""}`,
                  )
                  .join("、")}
              </p>
            ) : null}
            {wikiLinks.length > 0 ? (
              <p className="chat-card-meta">附带文档：{wikiLinks.length} 条 Wiki / 接口链接</p>
            ) : null}
            {checklist.length > 0 ? (
              <p className="chat-card-meta">核对清单：{checklist.length} 项</p>
            ) : null}
          </div>
        ) : null}

        {deployWatchId ? (
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={Boolean(payload.wait_for_deploy)}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((current) => ({ ...current, wait_for_deploy: event.target.checked }))
              }
            />
            <span>
              等待部署追踪完成再自动解锁并通知对方
              {matchedWatch?.repo_alias
                ? `（${matchedWatch.repo_alias} · ${matchedWatch.environment || "test"}）`
                : ""}
            </span>
          </label>
        ) : null}

        <label className="chat-card-checkbox">
          <input
            type="checkbox"
            checked={payload.notify_group !== false}
            disabled={!editable || busy}
            onChange={(event) =>
              setPayload((current) => ({ ...current, notify_group: event.target.checked }))
            }
          />
          <span>同时在公共群机器人原生 @接收成员 提醒签收</span>
        </label>
      </div>
    );
  }

  if (intent === "send_team_reminder") {
    const selectedTargets = Array.isArray(payload.target_members)
      ? (payload.target_members as unknown[]).map((v) => String(v ?? "").trim()).filter(Boolean)
      : [];
    const targetSet = new Set(selectedTargets);

    function toggleTarget(slug: string) {
      const next = targetSet.has(slug)
        ? selectedTargets.filter((item) => item !== slug)
        : [...selectedTargets, slug];
      setPayload((current) => ({ ...current, target_members: next }));
    }

    return (
      <div className="chat-card-form">
        <div className="chat-group-members">
          <span className="chat-card-meta">选择要原生 @提醒 的成员：</span>
          {memberOptions.length > 0 ? (
            <div className="chat-group-member-pills">
              {memberOptions.map((item) => {
                const active = targetSet.has(item.slug);
                return (
                  <button
                    key={item.slug}
                    type="button"
                    className={"chat-group-member-pill" + (active ? " is-primary" : "")}
                    disabled={!editable || busy}
                    onClick={() => toggleTarget(item.slug)}
                  >
                    <span>@{item.display_name}</span>
                    <small>{item.slug}</small>
                  </button>
                );
              })}
            </div>
          ) : (
            <input
              aria-label="提醒成员"
              value={selectedTargets.join(", ")}
              disabled={!editable || busy}
              placeholder="输入成员 slug，逗号分隔"
              onChange={(event) =>
                setPayload((current) => ({
                  ...current,
                  target_members: event.target.value
                    .split(/[,，、\s]+/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                }))
              }
            />
          )}
        </div>

        <label>
          提醒标题（选填）
          <input
            aria-label="提醒标题"
            value={String(payload.title || "")}
            disabled={!editable || busy}
            placeholder="例如 联调接口已更新"
            onChange={(event) =>
              setPayload((current) => ({ ...current, title: event.target.value }))
            }
          />
        </label>

        <label>
          群消息正文（可编辑后发送）
          <textarea
            aria-label="提醒内容"
            rows={4}
            value={String(payload.content || "")}
            disabled={!editable || busy}
            onChange={(event) =>
              setPayload((current) => ({ ...current, content: event.target.value }))
            }
          />
        </label>

        <p className="chat-card-meta">
          将通过「设置 → 通知配置 → 团队协作与部署提醒」群机器人发送，并按成员 IM 账号触发原生 @。
        </p>
      </div>
    );
  }

  if (intent === "start_deploy_watch") {
    const repoOptions = reposQuery.data?.items ?? [];
    const repoAlias = String(payload.repo_alias || "");
    const environment = String(payload.environment || "test");
    const selectedNotify = Array.isArray(payload.notify_members)
      ? (payload.notify_members as unknown[]).map((v) => String(v ?? "").trim()).filter(Boolean)
      : [];
    const notifySet = new Set(selectedNotify);
    const ciMcpOk = Boolean(preview.ci_mcp_configured);
    const argoMcpOk = Boolean(preview.argo_mcp_configured);

    function toggleNotifyMember(slug: string) {
      const next = notifySet.has(slug)
        ? selectedNotify.filter((item) => item !== slug)
        : [...selectedNotify, slug];
      setPayload((current) => ({ ...current, notify_members: next }));
    }

    return (
      <div className="chat-card-form">
        <div className="chat-card-grid">
          <label>
            目标仓库
            {repoOptions.length > 0 ? (
              <select
                aria-label="目标仓库"
                value={repoAlias}
                disabled={!editable || busy}
                onChange={(event) => {
                  const nextAlias = event.target.value;
                  const matched = repoOptions.find((r) => r.alias === nextAlias);
                  setPayload((current) => ({
                    ...current,
                    repo_alias: nextAlias,
                    repository_id: matched?.id ?? null,
                  }));
                }}
              >
                <option value="">请选择仓库</option>
                {repoOptions.map((r) => (
                  <option key={r.id} value={r.alias}>
                    {r.alias}
                  </option>
                ))}
              </select>
            ) : (
              <input
                aria-label="目标仓库"
                value={repoAlias}
                disabled={!editable || busy}
                placeholder="例如 order-service"
                onChange={(event) =>
                  setPayload((current) => ({ ...current, repo_alias: event.target.value }))
                }
              />
            )}
          </label>
          <label>
            目标环境
            <select
              aria-label="目标环境"
              value={environment}
              disabled={!editable || busy}
              onChange={(event) => {
                const nextEnv = event.target.value;
                setPayload((current) => ({
                  ...current,
                  environment: nextEnv,
                  target_branch: nextEnv,
                }));
              }}
            >
              <option value="test">test</option>
              <option value="staging">staging</option>
            </select>
          </label>
        </div>

        <div className="chat-card-grid">
          <label>
            目标分支
            <input
              aria-label="目标分支"
              value={String(payload.target_branch || environment)}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((current) => ({ ...current, target_branch: event.target.value }))
              }
            />
          </label>
          <label>
            Commit SHA（可选）
            <input
              aria-label="Commit SHA"
              value={String(payload.commit_sha || "")}
              disabled={!editable || busy}
              placeholder="留空按最新构建匹配"
              onChange={(event) =>
                setPayload((current) => ({ ...current, commit_sha: event.target.value }))
              }
            />
          </label>
        </div>

        <div className="chat-collab-inline-checks">
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={payload.track_ci !== false}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((current) => ({ ...current, track_ci: event.target.checked }))
              }
            />
            <span>追踪 CI/CD 构建</span>
          </label>
          <label className="chat-card-checkbox">
            <input
              type="checkbox"
              checked={payload.track_deploy !== false}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((current) => ({ ...current, track_deploy: event.target.checked }))
              }
            />
            <span>追踪 ArgoCD 部署</span>
          </label>
        </div>

        {memberOptions.length > 0 ? (
          <div className="chat-group-members">
            <span className="chat-card-meta">终态公共群 @提醒 成员：</span>
            <div className="chat-group-member-pills">
              {memberOptions.map((item) => {
                const active = notifySet.has(item.slug);
                return (
                  <button
                    key={item.slug}
                    type="button"
                    className={"chat-group-member-pill" + (active ? " is-primary" : "")}
                    disabled={!editable || busy}
                    onClick={() => toggleNotifyMember(item.slug)}
                  >
                    <span>@{item.display_name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <p className="chat-card-meta">
          本机追踪能力：CI MCP{" "}
          {ciMcpOk ? `已绑定 (${String(preview.ci_tool_label || "")})` : "未绑定"} · ArgoCD MCP{" "}
          {argoMcpOk ? `已绑定 (${String(preview.argo_tool_label || "")})` : "未绑定"} · 同时支持
          Webhook 回调。
          {!ciMcpOk && !argoMcpOk ? (
            <>
              {" "}
              <Link to="/settings#settings-pipelines">去配置流水线联动 →</Link>
            </>
          ) : null}
        </p>
      </div>
    );
  }

  return null;
}
