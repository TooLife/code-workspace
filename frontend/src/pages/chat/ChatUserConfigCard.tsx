import {
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Lock,
  Plug,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Users,
} from "lucide-react";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Link } from "react-router-dom";
import type { ChatActionCard } from "../../api/chat.ts";
import {
  useLocalSettings,
  useTestLocalTeam,
  type LocalTeamMemberBrief,
  type LocalTeamTestResult,
} from "../../api/local.ts";
import { notify } from "../../components/Ui.tsx";

function parseAliasList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,\uFF0C、/\n]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ].slice(0, 20);
}

function asProbeResult(value: unknown): LocalTeamTestResult | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Partial<LocalTeamTestResult>;
  if (typeof rec.ok !== "boolean" || !rec.health || !rec.api || !rec.mcp) return null;
  return rec as LocalTeamTestResult;
}

function asMemberList(value: unknown): LocalTeamMemberBrief[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is LocalTeamMemberBrief =>
    Boolean(
      item && typeof item === "object" && typeof (item as { slug?: unknown }).slug === "string",
    ),
  );
}

export type ChatUserConfigCardProps = {
  status: ChatActionCard["status"];
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  result: Record<string, unknown>;
  editable: boolean;
  busy: boolean;
  setPayload: Dispatch<SetStateAction<Record<string, unknown>>>;
  onDismissStandalone?: () => void;
  onQuickFollowUp?: (action: { prompt?: string; skillId?: string }) => void;
};

export function ChatUserConfigCard({
  status,
  payload,
  preview,
  result,
  editable,
  busy,
  setPayload,
  onDismissStandalone,
  onQuickFollowUp,
}: ChatUserConfigCardProps) {
  const localSettings = useLocalSettings();
  const testTeam = useTestLocalTeam();
  const [liveProbe, setLiveProbe] = useState<LocalTeamTestResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<"" | "url" | "json">("");
  const [switchingMember, setSwitchingMember] = useState(false);

  const aliasesArray = Array.isArray(payload.aliases)
    ? (payload.aliases as unknown[]).map((item) => String(item ?? "").trim()).filter(Boolean)
    : [];
  const serializedAliases = aliasesArray.join(", ");
  const [aliasesInput, setAliasesInput] = useState(serializedAliases);
  const lastAliasesRef = useRef(serializedAliases);

  useEffect(() => {
    if (serializedAliases !== lastAliasesRef.current) {
      lastAliasesRef.current = serializedAliases;
      setAliasesInput(serializedAliases);
    }
  }, [serializedAliases]);

  async function copyText(text: string, key: "url" | "json", label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      notify(`已复制${label}`, "success");
      setTimeout(() => setCopiedKey((prev) => (prev === key ? "" : prev)), 1800);
    } catch {
      notify("剪贴板复制失败，请手动选中复制", "error");
    }
  }

  const aiConfigured = Boolean(
    localSettings.data?.ai?.baseUrl &&
    localSettings.data?.ai?.model &&
    localSettings.data?.ai?.apiKeySet,
  );

  if (status === "succeeded") {
    const dismissed = Boolean(result.dismissed);
    if (dismissed) {
      return (
        <div className="chat-user-config-done">
          <p className="chat-card-meta">
            已保持单机模式。随时可在「设置 → 团队与共享」开启团队协作模式并接入团队共享服务端。
          </p>
        </div>
      );
    }

    const member = String(result.member || payload.member || "");
    const displayName = String(result.display_name || payload.display_name || member);
    const effectiveApiOrigin = String(
      result.effective_api_origin || preview.effective_api_origin || "",
    );
    const profileSynced = Boolean(result.profile_synced);
    const mcpEndpoint = String(result.mcp_endpoint || preview.mcp_endpoint || "");
    const mcpConfigSnippet = String(result.mcp_config_snippet || preview.mcp_config_snippet || "");
    const claimed = result.claimed as
      { requirements?: number; workspaces?: number; chat_sessions?: number } | null | undefined;
    const claimedTotal =
      Number(claimed?.requirements || 0) +
      Number(claimed?.workspaces || 0) +
      Number(claimed?.chat_sessions || 0);

    return (
      <div className="chat-user-config-done">
        <div className="chat-user-config-summary-grid">
          <div className="chat-user-config-kv">
            <span>本机成员</span>
            <strong>
              {displayName} <code>{member}</code>
            </strong>
          </div>
          <div className="chat-user-config-kv">
            <span>共享服务端</span>
            <code>{effectiveApiOrigin}</code>
          </div>
          <div className="chat-user-config-kv">
            <span>档案同步</span>
            <strong>{profileSynced ? "已同步至共享服务端" : "已保存本机（服务端暂未同步）"}</strong>
          </div>
          {claimedTotal > 0 ? (
            <div className="chat-user-config-kv">
              <span>已认领无主数据</span>
              <strong>
                {Number(claimed?.requirements || 0)} 需求 · {Number(claimed?.workspaces || 0)}{" "}
                工作台 · {Number(claimed?.chat_sessions || 0)} 对话
              </strong>
            </div>
          ) : null}
        </div>

        {mcpEndpoint ? (
          <div className="chat-user-config-mcp">
            <div className="chat-user-config-mcp-row">
              <span className="chat-user-config-mcp-label">
                <Plug size={13} /> 只读 MCP
              </span>
              <code>{mcpEndpoint}</code>
              <button
                type="button"
                className="chat-user-config-mini-btn"
                onClick={() => void copyText(mcpEndpoint, "url", " /mcp 地址")}
              >
                {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "url" ? "已复制" : "复制地址"}</span>
              </button>
              {mcpConfigSnippet ? (
                <button
                  type="button"
                  className="chat-user-config-mini-btn"
                  onClick={() => void copyText(mcpConfigSnippet, "json", " MCP 客户端配置")}
                >
                  {copiedKey === "json" ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === "json" ? "已复制 JSON" : "复制 MCP JSON"}</span>
                </button>
              ) : null}
            </div>
            {mcpConfigSnippet ? (
              <details className="chat-user-config-mcp-fold">
                <summary>查看 Cursor / Claude Code / Antigravity 接入片段</summary>
                <pre className="chat-user-config-snippet">{mcpConfigSnippet}</pre>
              </details>
            ) : null}
          </div>
        ) : null}

        {onQuickFollowUp ? (
          <div className="chat-user-config-next">
            <button
              type="button"
              className="chat-user-config-next-btn"
              onClick={() => onQuickFollowUp({ prompt: "查看我的进行中需求、工作台与发布排期" })}
            >
              <Sparkles size={13} />
              <span>查看我的需求</span>
            </button>
            <button
              type="button"
              className="chat-user-config-next-btn"
              onClick={() => onQuickFollowUp({ skillId: "team-sync", prompt: "" })}
            >
              <Users size={13} />
              <span>运行 /team-sync 团队态势</span>
            </button>
            {!aiConfigured ? (
              <Link className="chat-user-config-next-link" to="/settings">
                前往配置 AI 模型 →
              </Link>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const activeProbe = liveProbe ?? asProbeResult(preview.probe);
  const existingMembers = liveProbe?.api.members?.length
    ? liveProbe.api.members
    : asMemberList(preview.existing_members);
  const defaultApiOrigin = String(
    preview.default_api_origin || preview.effective_api_origin || "http://127.0.0.1:8000",
  );
  const deviceId = String(preview.device_id || "");
  const deviceShort = deviceId ? deviceId.slice(0, 8) : "";
  const teamTokenSet = Boolean(preview.team_token_set);
  const isOnboarding = Boolean(preview.is_onboarding);
  const unowned = (preview.unowned_counts ?? {}) as {
    requirements?: number;
    workspaces?: number;
    total?: number;
  };
  const unownedReqs = Number(unowned.requirements || 0);
  const unownedWs = Number(unowned.workspaces || 0);
  const unownedTotal = Number(unowned.total || unownedReqs + unownedWs);

  const boundMember = String(preview.current_member || "").trim();
  const isMemberIdLocked = Boolean(boundMember) && !switchingMember;
  const memberValue = String(payload.member ?? "");
  const matchedExisting = existingMembers.find(
    (item) => item.slug.toLowerCase() === memberValue.trim().toLowerCase(),
  );

  function selectMemberPill(item: LocalTeamMemberBrief) {
    if (!editable || busy || isMemberIdLocked) return;
    setPayload((current) => ({
      ...current,
      member: item.slug,
      display_name: item.display_name || item.slug,
      aliases: item.aliases ?? [],
      ...(boundMember && item.slug.toLowerCase() !== boundMember.toLowerCase()
        ? { allow_member_switch: true }
        : {}),
    }));
  }

  function handleProbeClick() {
    const apiOriginInput = String(payload.api_origin ?? "").trim();
    const tokenInput = String(payload.team_token ?? "").trim();
    const memberInput = String(payload.member ?? "").trim();
    testTeam.mutate(
      {
        ...(apiOriginInput ? { apiOrigin: apiOriginInput } : {}),
        ...(tokenInput ? { teamToken: tokenInput } : {}),
        ...(memberInput ? { member: memberInput } : {}),
      },
      {
        onSuccess: (res) => {
          setLiveProbe(res);
          notify(
            res.ok ? `连接成功（${res.latencyMs}ms）` : "探测未通过，请查看上方提示",
            res.ok ? "success" : "warning",
          );
        },
        onError: (err) => {
          notify(err instanceof Error ? err.message : "连接探测失败", "error");
        },
      },
    );
  }

  return (
    <div className="chat-card-form chat-user-config-form">
      <div
        className={
          "chat-user-config-status-strip" +
          (activeProbe ? (activeProbe.ok ? " is-ok" : " is-warn") : "")
        }
      >
        <div className="chat-user-config-status-main">
          {activeProbe?.ok ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
          <span>
            {activeProbe
              ? activeProbe.ok
                ? `已连通 ${activeProbe.apiOrigin} · ${activeProbe.api.memberCount} 位成员 · /mcp ${
                    activeProbe.mcp.ok ? `${activeProbe.mcp.toolCount} 工具` : "未就绪"
                  }`
                : activeProbe.health.ok
                  ? `服务端可达，API 受限：${activeProbe.api.error || "请核对团队口令"}`
                  : `暂未连通 ${activeProbe.apiOrigin}：${activeProbe.health.error || "请核对地址"}`
              : `目标服务端：${defaultApiOrigin}`}
          </span>
        </div>
        {deviceShort ? (
          <span className="chat-user-config-device-tag" title={`本机设备标识：${deviceId}`}>
            设备 {deviceShort}
          </span>
        ) : null}
      </div>

      <div className="chat-card-grid chat-user-config-grid">
        <label className="chat-user-config-wide">
          共享服务端地址
          <input
            aria-label="共享服务端地址"
            type="url"
            placeholder={defaultApiOrigin}
            value={String(payload.api_origin ?? "")}
            disabled={!editable || busy}
            onChange={(event) =>
              setPayload((current) => ({ ...current, api_origin: event.target.value }))
            }
          />
          <small className="chat-user-config-hint">
            留空默认连接 <code>{defaultApiOrigin}</code>；局域网协作时填服务端 IP（如{" "}
            <code>http://192.168.1.10:8000</code>）
          </small>
        </label>

        <div className="team-field-group">
          <div className="team-field-label-row">
            <label htmlFor="cwm-chat-member-id">
              {boundMember ? "成员 ID（绑定后不可修改）" : "成员 ID（唯一标识）"}
            </label>
            {boundMember && editable ? (
              <button
                type="button"
                className="team-switch-link"
                disabled={busy}
                onClick={() => {
                  if (switchingMember) {
                    setSwitchingMember(false);
                    setPayload((current) => ({
                      ...current,
                      member: boundMember,
                      allow_member_switch: false,
                    }));
                  } else {
                    setSwitchingMember(true);
                    setPayload((current) => ({ ...current, allow_member_switch: true }));
                  }
                }}
              >
                {switchingMember ? "取消切换" : "切换其他成员"}
              </button>
            ) : null}
          </div>
          <div className="team-id-input-wrap">
            <input
              id="cwm-chat-member-id"
              aria-label="成员标识"
              className={isMemberIdLocked ? "team-id-locked-input" : undefined}
              placeholder="例如 jason / alice"
              value={memberValue}
              readOnly={isMemberIdLocked}
              disabled={!editable || busy}
              onChange={(event) => {
                if (isMemberIdLocked) return;
                const next = event.target.value.toLowerCase();
                setPayload((current) => ({
                  ...current,
                  member: next,
                  ...(boundMember && next.trim() !== boundMember.toLowerCase()
                    ? { allow_member_switch: true }
                    : {}),
                }));
              }}
            />
            {isMemberIdLocked ? (
              <Lock size={13} className="team-id-lock-icon" aria-hidden="true" />
            ) : null}
          </div>
          {isMemberIdLocked ? (
            <small className="chat-user-config-hint">
              成员 ID 不可修改；改称呼请直接修改右侧「显示名称」或下方「常用别名」。
            </small>
          ) : matchedExisting ? (
            <small className="chat-user-config-hint">
              将绑定已有成员：{matchedExisting.display_name}（
              {matchedExisting.active_requirement_count} 需求）
            </small>
          ) : (
            <small className="chat-user-config-hint">
              小写字母、数字、点、下划线或连字符，绑定后作为唯一 ID 不可修改
            </small>
          )}
        </div>

        <label>
          显示名称（可随时修改）
          <input
            aria-label="显示名称"
            placeholder="例如 Jason"
            value={String(payload.display_name ?? "")}
            disabled={!editable || busy}
            onChange={(event) =>
              setPayload((current) => ({ ...current, display_name: event.target.value }))
            }
          />
        </label>

        {switchingMember && boundMember && editable ? (
          <div className="team-disable-confirm chat-user-config-wide" role="status">
            <p>
              切换成员 ID 仅变更本机当前身份：原成员 <code>{boundMember}</code>{" "}
              名下的需求、Workspace 与对话保留在原 ID
              下（不会迁移）。可直接点击下方「已有队友」快速切换。
            </p>
          </div>
        ) : null}

        <label className="chat-user-config-wide">
          常用别名（逗号或顿号分隔，供对话 @成员 与 MCP 查询识别）
          <input
            aria-label="常用别名"
            placeholder="例如 杰森, 小张"
            value={aliasesInput}
            disabled={!editable || busy}
            onChange={(event) => {
              const raw = event.target.value;
              setAliasesInput(raw);
              const parsed = parseAliasList(raw);
              lastAliasesRef.current = parsed.join(", ");
              setPayload((current) => ({ ...current, aliases: parsed }));
            }}
          />
        </label>

        <label className="chat-user-config-wide">
          团队访问口令（可选，仅保存在当前电脑，绝不写入共享数据库）
          <input
            aria-label="团队访问口令"
            type="password"
            autoComplete="off"
            placeholder={
              teamTokenSet ? "已保存团队口令（留空保持不变）" : "服务端未启用口令保护可留空"
            }
            value={String(payload.team_token ?? "")}
            disabled={!editable || busy}
            onChange={(event) =>
              setPayload((current) => ({
                ...current,
                team_token: event.target.value,
                clear_team_token: false,
              }))
            }
          />
        </label>
      </div>

      <details className="chat-user-config-im-fold">
        <summary>选填：配置企业微信 / 飞书账号（用于公共群机器人原生 @我）</summary>
        <div className="chat-card-grid chat-user-config-grid">
          <label>
            企业微信 UserID
            <input
              aria-label="企业微信 UserID"
              placeholder="例如 zhangsan"
              value={String(
                (payload.im_handles as Record<string, unknown> | undefined)?.wecom_userid ?? "",
              )}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((current) => ({
                  ...current,
                  im_handles: {
                    ...((current.im_handles as Record<string, unknown> | undefined) ?? {}),
                    wecom_userid: event.target.value,
                  },
                }))
              }
            />
          </label>
          <label>
            手机号（企微 @ 兜底）
            <input
              aria-label="企微提醒手机号"
              placeholder="例如 13800138000"
              value={String(
                (payload.im_handles as Record<string, unknown> | undefined)?.mobile ?? "",
              )}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((current) => ({
                  ...current,
                  im_handles: {
                    ...((current.im_handles as Record<string, unknown> | undefined) ?? {}),
                    mobile: event.target.value,
                  },
                }))
              }
            />
          </label>
          <label className="chat-user-config-wide">
            飞书 OpenID
            <input
              aria-label="飞书 OpenID"
              placeholder="例如 ou_xxxxxxxxxxxx"
              value={String(
                (payload.im_handles as Record<string, unknown> | undefined)?.feishu_open_id ?? "",
              )}
              disabled={!editable || busy}
              onChange={(event) =>
                setPayload((current) => ({
                  ...current,
                  im_handles: {
                    ...((current.im_handles as Record<string, unknown> | undefined) ?? {}),
                    feishu_open_id: event.target.value,
                  },
                }))
              }
            />
          </label>
        </div>
      </details>

      {teamTokenSet && editable ? (
        <label className="chat-card-checkbox">
          <input
            type="checkbox"
            checked={Boolean(payload.clear_team_token)}
            disabled={busy}
            onChange={(event) =>
              setPayload((current) => ({
                ...current,
                clear_team_token: event.target.checked,
                ...(event.target.checked ? { team_token: "" } : {}),
              }))
            }
          />
          <span>清除当前电脑已保存的团队访问口令</span>
        </label>
      ) : null}

      {existingMembers.length > 0 ? (
        <div className="chat-user-config-members">
          <span className="chat-user-config-members-label">
            {editable && !isMemberIdLocked ? "已有队友（点击绑定）：" : "已有队友："}
          </span>
          <div className="chat-user-config-member-pills">
            {existingMembers.slice(0, 10).map((item) =>
              editable && !isMemberIdLocked ? (
                <button
                  key={item.slug}
                  type="button"
                  className={
                    "chat-user-config-member-pill is-clickable" +
                    (memberValue.trim().toLowerCase() === item.slug.toLowerCase()
                      ? " is-selected"
                      : "")
                  }
                  disabled={busy}
                  onClick={() => selectMemberPill(item)}
                >
                  {item.display_name} <code>{item.slug}</code>
                </button>
              ) : (
                <span key={item.slug} className="chat-user-config-member-pill">
                  {item.display_name} <code>{item.slug}</code>
                </span>
              ),
            )}
          </div>
        </div>
      ) : null}

      {(unownedTotal > 0 || Boolean(payload.claim_unowned)) && editable ? (
        <label className="chat-card-checkbox">
          <input
            type="checkbox"
            checked={Boolean(payload.claim_unowned)}
            disabled={busy}
            onChange={(event) =>
              setPayload((current) => ({ ...current, claim_unowned: event.target.checked }))
            }
          />
          <span>
            保存后认领当前库中无主历史数据（{unownedReqs} 条需求 · {unownedWs} 个工作台）
          </span>
        </label>
      ) : null}

      {editable ? (
        <div className="chat-user-config-inline-actions">
          <button
            type="button"
            className="chat-user-config-mini-btn"
            disabled={busy || testTeam.isPending}
            onClick={handleProbeClick}
          >
            {testTeam.isPending ? (
              <Loader2 size={12} className="chat-step-spin" />
            ) : (
              <RefreshCw size={12} />
            )}
            <span>{testTeam.isPending ? "探测中…" : "测试连接（含 /mcp）"}</span>
          </button>
          {isOnboarding && onDismissStandalone ? (
            <button
              type="button"
              className="chat-user-config-ghost-btn"
              disabled={busy}
              onClick={onDismissStandalone}
            >
              保持单机模式
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
