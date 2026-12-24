import { Check, Copy, Lock, Shield } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import { useClaimUnownedData, useMembers } from "../../api/hooks.ts";
import {
  resolveTeamModeEnabled,
  useLocalTeam,
  useSaveLocalTeam,
  useTestLocalTeam,
} from "../../api/local.ts";
import { ToastMessage } from "../../components/Ui.tsx";

export function TeamSettingsPanel() {
  const teamQuery = useLocalTeam();
  const teamEnabled = resolveTeamModeEnabled(teamQuery.data);
  const membersQuery = useMembers(teamEnabled);
  const saveTeam = useSaveLocalTeam();
  const testTeam = useTestLocalTeam();
  const claimUnowned = useClaimUnownedData();

  const [apiOrigin, setApiOrigin] = useState("");
  const [member, setMember] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [aliasesText, setAliasesText] = useState("");
  const [wecomUserId, setWecomUserId] = useState("");
  const [mobile, setMobile] = useState("");
  const [feishuOpenId, setFeishuOpenId] = useState("");
  const [teamToken, setTeamToken] = useState("");
  const [clearTeamToken, setClearTeamToken] = useState(false);
  const [mcpProbeToken, setMcpProbeToken] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const [copiedKey, setCopiedKey] = useState<"" | "mcp" | "url" | "device">("");
  const [confirmingClaim, setConfirmingClaim] = useState(false);
  const [confirmingDisable, setConfirmingDisable] = useState(false);
  const [switchingMember, setSwitchingMember] = useState(false);

  useEffect(() => {
    if (!teamQuery.data) return;
    setApiOrigin(teamQuery.data.apiOrigin || "");
    setMember(teamQuery.data.member || "");
    setDisplayName(teamQuery.data.displayName || "");
    setAliasesText((teamQuery.data.aliases ?? []).join(", "));
    setWecomUserId(teamQuery.data.imHandles?.wecomUserId || "");
    setMobile(teamQuery.data.imHandles?.mobile || "");
    setFeishuOpenId(teamQuery.data.imHandles?.feishuOpenId || "");
    setTeamToken("");
    setClearTeamToken(false);
    setSwitchingMember(false);
  }, [teamQuery.data]);

  const data = teamQuery.data;
  const boundMember = data?.member || "";
  const isMemberIdLocked = Boolean(boundMember) && !switchingMember;
  const members = membersQuery.data?.items ?? [];

  function parseAliases(raw: string): string[] {
    return raw
      .split(/[,，、\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  async function copyText(key: "mcp" | "url" | "device", text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? "" : curr)), 2000);
    } catch {
      // ignore clipboard errors in restricted environments
    }
  }

  function handleToggleTeamMode(nextEnabled: boolean) {
    setSavedNotice("");
    if (!nextEnabled && data?.member && !confirmingDisable) {
      setConfirmingDisable(true);
      return;
    }
    setConfirmingDisable(false);
    saveTeam.mutate(
      { enabled: nextEnabled },
      {
        onSuccess: (res) => {
          setSavedNotice(
            resolveTeamModeEnabled(res)
              ? "已开启团队协作模式（协作收件箱、成员筛选、群 @ 提醒与流水线追踪已解锁）"
              : "已关闭团队协作模式，当前客户端已切回单机模式（团队配置已保留，随时可重新开启）",
          );
        },
      },
    );
  }

  function handleSave() {
    setSavedNotice("");
    const effectiveMember = isMemberIdLocked ? boundMember : member.trim();
    const isSwitchingToOther = Boolean(
      boundMember && switchingMember && effectiveMember.toLowerCase() !== boundMember.toLowerCase(),
    );
    saveTeam.mutate(
      {
        enabled: true,
        apiOrigin: apiOrigin.trim(),
        member: effectiveMember,
        ...(isSwitchingToOther ? { allowMemberSwitch: true } : {}),
        displayName: displayName.trim(),
        aliases: parseAliases(aliasesText),
        imHandles: {
          wecomUserId: wecomUserId.trim(),
          mobile: mobile.trim(),
          feishuOpenId: feishuOpenId.trim(),
        },
        ...(teamToken.trim() ? { teamToken: teamToken.trim() } : {}),
        ...(clearTeamToken ? { clearTeamToken: true } : {}),
      },
      {
        onSuccess: (res) => {
          setTeamToken("");
          setClearTeamToken(false);
          setSwitchingMember(false);
          setSavedNotice(
            res.member
              ? res.profileSynced
                ? `团队设置已保存，成员「${res.member}」信息已同步至服务端`
                : `团队设置已保存到本机（成员：${res.member}）`
              : "团队连接设置已保存到本机",
          );
        },
      },
    );
  }

  function handlePickSwitchMember(target: {
    slug: string;
    display_name?: string;
    aliases?: string[];
    im_handles?: { wecom_userid?: string; mobile?: string; feishu_open_id?: string };
  }) {
    setMember(target.slug);
    setDisplayName(target.display_name || target.slug);
    setAliasesText((target.aliases ?? []).join(", "));
    setWecomUserId(target.im_handles?.wecom_userid || "");
    setMobile(target.im_handles?.mobile || "");
    setFeishuOpenId(target.im_handles?.feishu_open_id || "");
  }

  function handleTest() {
    testTeam.mutate({
      apiOrigin: apiOrigin.trim() || undefined,
      member: member.trim() || undefined,
      teamToken: teamToken.trim() || undefined,
      mcpToken: mcpProbeToken.trim() || undefined,
    });
  }

  if (teamQuery.isLoading && !data) {
    return <p className="muted">正在加载团队连接与身份配置…</p>;
  }

  return (
    <div className="settings-kv-stack">
      {savedNotice ? <ToastMessage>{savedNotice}</ToastMessage> : null}

      <div className="settings-kv-block team-mode-toggle-block">
        <div className="vn-switch-row">
          <div className="vn-switch-copy">
            <strong>开启团队协作模式</strong>
            <small>
              {teamEnabled
                ? "已开启团队协作：已解锁共享服务端与成员视角、协作收件箱（/inbox & /handoff）、公共群原生 @ 提醒、CI/CD + ArgoCD 部署追踪与只读 /mcp。"
                : "当前为单机模式：隐藏所有多人协作与流水线追踪入口，不占用对话上下文 Token，保持极简单机工作台体验。"}
            </small>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={teamEnabled}
            aria-label="开启团队协作模式"
            className={"vn-switch" + (teamEnabled ? " is-on" : "")}
            disabled={saveTeam.isPending}
            onClick={() => handleToggleTeamMode(!teamEnabled)}
          >
            <span className="vn-switch-thumb" />
          </button>
        </div>

        {confirmingDisable ? (
          <div className="team-disable-confirm" role="status">
            <p>
              关闭后将立即切回单机模式：隐藏协作收件箱、成员筛选、群 @
              提醒与流水线追踪，并暂停本机后台部署轮询。你已填写的服务端地址、成员身份与口令仍保留在本机，重新开启即可恢复；同一数据库下以成员身份产生的对话记录需重新开启后查看。
            </p>
            <div className="workspace-actions">
              <button
                type="button"
                disabled={saveTeam.isPending}
                onClick={() => setConfirmingDisable(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={saveTeam.isPending}
                onClick={() => handleToggleTeamMode(false)}
              >
                {saveTeam.isPending ? "切换中…" : "确认切回单机模式"}
              </button>
            </div>
          </div>
        ) : null}

        {!teamEnabled ? (
          <ul className="team-mode-feature-list">
            <li>局域网共享后端、成员花名册与外部 AI 只读 /mcp 端点（8 个工具）</li>
            <li>Agent 协作收件箱（/inbox）、结构化跨人交付（/handoff）与公共群原生 @ 提醒</li>
            <li>合入 test 自动追踪 CI/CD 构建与 ArgoCD 部署状态（MCP 轮询 + Webhook）</li>
          </ul>
        ) : null}

        {!teamEnabled && saveTeam.error instanceof ApiClientError ? (
          <div className="error-box" role="alert">
            {saveTeam.error.message}
          </div>
        ) : null}
      </div>

      {teamEnabled ? (
        <>
          <div className="settings-kv-block">
            <div className="settings-kv-head">
              <div>
                <strong>共享服务端与成员身份</strong>
                <small>
                  指向同一台共享服务端即可互通需求、版本与碰撞预警；AI 密钥与对话历史保持本机隔离。
                </small>
              </div>
              {data?.deviceId ? (
                <button
                  type="button"
                  className="settings-chip team-device-chip"
                  title="当前电脑唯一设备标识（隔离本地 Workspace 挂载状态），点击复制"
                  onClick={() => void copyText("device", data.deviceId)}
                >
                  <span>设备 {data.deviceId.slice(0, 8)}</span>
                  {copiedKey === "device" ? <Check size={11} /> : <Copy size={11} />}
                </button>
              ) : null}
            </div>

            <div className="team-settings-grid">
              <label className="team-field-wide">
                共享服务端地址
                <input
                  aria-label="共享服务端地址"
                  value={apiOrigin}
                  placeholder={data?.defaultApiOrigin || "http://127.0.0.1:8000"}
                  spellCheck={false}
                  disabled={saveTeam.isPending}
                  onChange={(event) => setApiOrigin(event.target.value)}
                />
                <small>
                  留空使用默认地址（当前生效：<code>{data?.effectiveApiOrigin}</code>
                  ），修改后即时生效。
                </small>
              </label>

              <div className="team-field-group">
                <div className="team-field-label-row">
                  <label htmlFor="cwm-team-member-id">
                    {boundMember ? "成员 ID（绑定后不可修改）" : "成员 ID（唯一标识）"}
                  </label>
                  {boundMember ? (
                    <button
                      type="button"
                      className="team-switch-link"
                      disabled={saveTeam.isPending}
                      onClick={() => {
                        if (switchingMember) {
                          setSwitchingMember(false);
                          setMember(boundMember);
                          setDisplayName(data?.displayName || "");
                          setAliasesText((data?.aliases ?? []).join(", "));
                        } else {
                          setSwitchingMember(true);
                        }
                      }}
                    >
                      {switchingMember ? "取消切换" : "切换其他成员"}
                    </button>
                  ) : null}
                </div>
                <div className="team-id-input-wrap">
                  <input
                    id="cwm-team-member-id"
                    aria-label="我的成员标识"
                    className={isMemberIdLocked ? "team-id-locked-input" : undefined}
                    value={member}
                    placeholder="例如 jason（小写字母/数字/._-）"
                    spellCheck={false}
                    readOnly={isMemberIdLocked}
                    disabled={saveTeam.isPending}
                    onChange={(event) => {
                      if (!isMemberIdLocked) setMember(event.target.value);
                    }}
                  />
                  {isMemberIdLocked ? (
                    <Lock size={13} className="team-id-lock-icon" aria-hidden="true" />
                  ) : null}
                </div>
                <small>
                  {isMemberIdLocked
                    ? "成员 ID 是全库唯一归属键，绑定后不可修改；改称呼请直接修改右侧「显示名称」或「常用别名」。"
                    : "仅小写字母、数字、点、下划线或连字符，用作需求/Workspace/对话唯一归属 ID。"}
                </small>
              </div>

              <label>
                显示名称（可随时修改）
                <input
                  aria-label="显示名称"
                  value={displayName}
                  placeholder="例如 Jason"
                  disabled={saveTeam.isPending}
                  onChange={(event) => setDisplayName(event.target.value)}
                />
                <small>对外展示与 @ 提醒名称，修改不影响已有需求与 Workspace 归属。</small>
              </label>

              {switchingMember && boundMember ? (
                <div className="team-disable-confirm team-field-wide" role="status">
                  <p>
                    切换成员 ID 仅变更本机当前身份：原成员 <code>{boundMember}</code>{" "}
                    名下的需求、Workspace 与历史对话均保留在原 ID
                    下（不会迁移或删除）。如果只是想修改名字，请点「取消切换」后直接改「显示名称」。
                  </p>
                  {members.length > 0 ? (
                    <div className="team-switch-member-pills">
                      <span className="team-switch-member-label">点击直接切换至已有成员：</span>
                      {members.map((item) => (
                        <button
                          key={item.slug}
                          type="button"
                          className={
                            "team-switch-member-pill" +
                            (member.trim().toLowerCase() === item.slug.toLowerCase()
                              ? " is-selected"
                              : "")
                          }
                          onClick={() => handlePickSwitchMember(item)}
                        >
                          <span>{item.display_name || item.slug}</span>
                          <code>{item.slug}</code>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              <label className="team-field-wide">
                常用别名（供 AI 对话消歧）
                <input
                  aria-label="常用别名"
                  value={aliasesText}
                  placeholder="例如 杰森, 张磊（逗号分隔）"
                  disabled={saveTeam.isPending}
                  onChange={(event) => setAliasesText(event.target.value)}
                />
                <small>同事按昵称或中文名提问时自动匹配到你的成员标识。</small>
              </label>

              <label>
                企业微信 UserID（选填，群机器人原生 @）
                <input
                  aria-label="企业微信 UserID"
                  value={wecomUserId}
                  placeholder="例如 zhangsan"
                  spellCheck={false}
                  disabled={saveTeam.isPending}
                  onChange={(event) => setWecomUserId(event.target.value)}
                />
                <small>用于企业微信群机器人 mentioned_list 原生 @提醒。</small>
              </label>

              <label>
                提醒手机号 / 飞书 OpenID（选填）
                <div className="pipeline-number-pair">
                  <input
                    aria-label="企微提醒手机号"
                    value={mobile}
                    placeholder="手机号（企微 @ 兜底）"
                    spellCheck={false}
                    disabled={saveTeam.isPending}
                    onChange={(event) => setMobile(event.target.value)}
                  />
                  <input
                    aria-label="飞书 OpenID"
                    value={feishuOpenId}
                    placeholder="飞书 ou_xxxx"
                    spellCheck={false}
                    disabled={saveTeam.isPending}
                    onChange={(event) => setFeishuOpenId(event.target.value)}
                  />
                </div>
                <small>飞书群机器人使用 OpenID 触发原生 &lt;at&gt; 提醒。</small>
              </label>

              <label>
                团队访问口令（可选）
                <input
                  aria-label="团队访问口令"
                  type="password"
                  value={teamToken}
                  placeholder={
                    data?.teamTokenSet ? "已保存，留空则不修改" : "服务端配置 CWM_TEAM_TOKEN 时填写"
                  }
                  spellCheck={false}
                  disabled={saveTeam.isPending || clearTeamToken}
                  onChange={(event) => setTeamToken(event.target.value)}
                />
                <small>仅存本机状态目录，不写入数据库。</small>
              </label>

              <label>
                只读 MCP 探测口令（可选）
                <input
                  aria-label="只读 MCP 探测口令"
                  type="password"
                  value={mcpProbeToken}
                  placeholder="服务端配置 CWM_MCP_TOKEN 时用于探测"
                  spellCheck={false}
                  disabled={testTeam.isPending}
                  onChange={(event) => setMcpProbeToken(event.target.value)}
                />
                <small>不落盘，仅用于「测试连接」验证 /mcp。</small>
              </label>
            </div>

            {data?.teamTokenSet ? (
              <label className="credential-clear">
                <input
                  type="checkbox"
                  checked={clearTeamToken}
                  disabled={saveTeam.isPending}
                  onChange={(event) => setClearTeamToken(event.target.checked)}
                />
                <span>清除本机已保存的团队访问口令</span>
              </label>
            ) : null}

            <div className="workspace-actions settings-card-actions">
              <button
                type="button"
                className="primary"
                disabled={saveTeam.isPending}
                onClick={handleSave}
              >
                {saveTeam.isPending ? "保存中…" : "保存团队设置"}
              </button>
              <button type="button" disabled={testTeam.isPending} onClick={handleTest}>
                {testTeam.isPending ? "探测中…" : "测试连接（含 /mcp）"}
              </button>
            </div>

            {saveTeam.error instanceof ApiClientError ? (
              <div className="error-box" role="alert">
                {saveTeam.error.message}
              </div>
            ) : null}

            {testTeam.data ? (
              <div
                className={"team-probe-result" + (testTeam.data.ok ? " is-ok" : " is-fail")}
                role="status"
              >
                <div className="team-probe-head">
                  <strong>
                    {testTeam.data.ok ? "共享服务端连接正常" : "服务端连接或鉴权异常"}
                  </strong>
                  <span>{testTeam.data.latencyMs} ms</span>
                </div>
                <ul className="team-probe-list">
                  <li>
                    <span>/health 健康检查：</span>
                    <strong>
                      {testTeam.data.health.ok ? "通过" : testTeam.data.health.error || "失败"}
                    </strong>
                  </li>
                  <li>
                    <span>/api/members 团队接口：</span>
                    <strong>
                      {testTeam.data.api.ok
                        ? `通过（已登记 ${testTeam.data.api.memberCount} 位成员）`
                        : testTeam.data.api.error || "失败"}
                    </strong>
                  </li>
                  <li>
                    <span>/mcp 只读端点：</span>
                    <strong>
                      {testTeam.data.mcp.ok
                        ? `就绪（${testTeam.data.mcp.toolCount} 个只读工具）`
                        : testTeam.data.mcp.error || "不可达"}
                    </strong>
                  </li>
                </ul>
              </div>
            ) : null}
          </div>

          <div className="settings-kv-block">
            <div className="settings-kv-head">
              <div>
                <strong>外部 AI 工具只读 MCP 接入</strong>
                <small>
                  共享服务端提供无状态 Streamable HTTP 只读端点（8
                  个工具，含团队交付与部署查询，均声明 <code>readOnlyHint: true</code>），适用于
                  Cursor / Claude Code / Antigravity。
                </small>
              </div>
              <span className="settings-chip">
                <Shield size={11} />
                <span>只读安全</span>
              </span>
            </div>
            <div className="team-mcp-endpoint-row">
              <code>{data?.mcpEndpoint || "http://127.0.0.1:8000/mcp"}</code>
              <button type="button" onClick={() => void copyText("url", data?.mcpEndpoint || "")}>
                {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "url" ? "已复制地址" : "复制地址"}</span>
              </button>
              <button
                type="button"
                onClick={() => void copyText("mcp", data?.mcpConfigSnippet || "")}
              >
                {copiedKey === "mcp" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "mcp" ? "已复制 JSON" : "复制 MCP 配置"}</span>
              </button>
            </div>
            <pre className="team-mcp-snippet">
              <code>{data?.mcpConfigSnippet || ""}</code>
            </pre>
          </div>

          {members.length > 0 ? (
            <div className="settings-kv-block">
              <div className="settings-kv-head">
                <div>
                  <strong>已登记成员（{members.length}）</strong>
                  <small>按共享服务端成员表自动同步，各成员可通过别名被 AI 对话检索。</small>
                </div>
              </div>
              <div className="update-status-grid">
                {members.map((item) => (
                  <div className="settings-data-row" key={item.slug}>
                    <div className="settings-data-label">
                      <strong>{item.display_name || item.slug}</strong>
                      <span className="settings-chip">
                        <code>{item.slug}</code>
                      </span>
                      {item.aliases.length > 0 ? (
                        <span className="team-member-aliases">{item.aliases.join(" / ")}</span>
                      ) : null}
                      {item.im_handles?.wecom_userid ||
                      item.im_handles?.mobile ||
                      item.im_handles?.feishu_open_id ? (
                        <span className="settings-chip">已配群 @</span>
                      ) : null}
                    </div>
                    <div className="settings-data-value">
                      <span className="team-member-counts">
                        需求 {item.active_requirement_count} · Workspace{" "}
                        {item.active_workspace_count}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {data?.member ? (
            <div className="settings-kv-block">
              <div className="settings-kv-head">
                <div>
                  <strong>单机升级：认领历史无主数据</strong>
                  <small>
                    将共享库中 <code>owner</code> 为空的历史需求、Workspace、对话与附件归属到{" "}
                    <code>{data.member}</code>。
                  </small>
                </div>
                {confirmingClaim ? (
                  <div className="workspace-actions">
                    <button
                      type="button"
                      disabled={claimUnowned.isPending}
                      onClick={() => setConfirmingClaim(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="team-confirm-btn"
                      disabled={claimUnowned.isPending}
                      onClick={() =>
                        claimUnowned.mutate(undefined, {
                          onSuccess: () => setConfirmingClaim(false),
                        })
                      }
                    >
                      {claimUnowned.isPending ? "认领中…" : `确认归属到 ${data.member}`}
                    </button>
                  </div>
                ) : (
                  <div className="workspace-actions">
                    <button type="button" onClick={() => setConfirmingClaim(true)}>
                      认领无主数据
                    </button>
                  </div>
                )}
              </div>
              {claimUnowned.error instanceof ApiClientError ? (
                <div className="error-box" role="alert">
                  {claimUnowned.error.message}
                </div>
              ) : null}
              {claimUnowned.data ? (
                <ToastMessage>
                  已将 {claimUnowned.data.requirements} 条需求、{claimUnowned.data.workspaces} 个
                  Workspace、{claimUnowned.data.chat_sessions} 段对话归属到{" "}
                  {claimUnowned.data.member}
                </ToastMessage>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
