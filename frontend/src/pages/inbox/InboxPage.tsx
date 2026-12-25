import { Activity, Inbox, Send, Sparkles, UserCog } from "lucide-react";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useDeployWatches, useHandoffSummary, useHandoffs } from "../../api/collaboration.ts";
import { useWorkspaces } from "../../api/hooks.ts";
import { useLocalMounts, useTeamMode } from "../../api/local.ts";
import { AppShell } from "../../components/AppShell.tsx";
import { Empty, ErrorState } from "../../components/Ui.tsx";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { DeployWatchPanel } from "./DeployWatchPanel.tsx";
import { HandoffCard } from "./HandoffCard.tsx";

type InboxTab = "inbox" | "outbox" | "watches";

function normalizeTab(raw: string | null): InboxTab {
  if (raw === "outbox" || raw === "watches") return raw;
  return "inbox";
}

export function InboxPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = normalizeTab(searchParams.get("tab"));

  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const currentMember = teamMode.currentMember;
  const summaryQuery = useHandoffSummary(teamEnabled && Boolean(currentMember));
  const inboxQuery = useHandoffs({ box: "inbox", enabled: teamEnabled && activeTab === "inbox" });
  const outboxQuery = useHandoffs({
    box: "outbox",
    enabled: teamEnabled && activeTab === "outbox",
  });
  const watchesQuery = useDeployWatches({ enabled: teamEnabled });
  const workspacesQuery = useWorkspaces(100);
  const mountsQuery = useLocalMounts();

  const mountedWorkspaceIds = useMemo(
    () => new Set((mountsQuery.data?.items ?? []).map((item) => item.workspaceId)),
    [mountsQuery.data?.items],
  );
  const workspaces = workspacesQuery.data?.items ?? [];

  const inboxCount =
    (summaryQuery.data?.inbox_pending ?? 0) + (summaryQuery.data?.inbox_waiting_deploy ?? 0);
  const outboxCount = summaryQuery.data?.outbox_active ?? 0;
  const activeWatchesCount = (watchesQuery.data?.items ?? []).filter(
    (item) => item.overall_status === "watching",
  ).length;

  function selectTab(next: InboxTab) {
    setSearchParams(next === "inbox" ? {} : { tab: next }, { replace: true });
  }

  const activeListQuery = activeTab === "outbox" ? outboxQuery : inboxQuery;
  const handoffItems = activeListQuery.data?.items ?? [];

  if (!teamMode.isLoading && !teamEnabled) {
    return (
      <AppShell>
        <section className="page enter collab-inbox-page">
          <header className="agent-page-header">
            <div className="agent-page-title-group">
              <h1 className="agent-page-title">协作收件箱</h1>
            </div>
          </header>
          <div className="collab-empty-wrap">
            <Empty
              title="团队协作模式未开启"
              detail="当前处于单机模式。前往「设置 → 团队与共享」开启团队协作模式后，即可使用 Agent 跨人交付收件箱、公共群 @ 提醒与 CI/CD + ArgoCD 部署追踪。"
            />
            <Link className="button-link primary" to="/settings#settings-team">
              前往设置开启团队协作模式
            </Link>
          </div>
        </section>
      </AppShell>
    );
  }

  return (
    <AppShell>
      <section className="page enter collab-inbox-page">
        <header className="agent-page-header">
          <div className="agent-page-title-group">
            <h1 className="agent-page-title">协作收件箱</h1>
            {inboxCount > 0 ? <span className="agent-count-pill">{inboxCount} 待处理</span> : null}
          </div>
          <div className="agent-page-actions">
            <BringToChatAction
              className="agent-handoff-btn"
              handoff={buildChatHandoffState({ prefillSkillId: "watch-deploy" })}
            >
              <Activity size={13} />
              <code>/watch-deploy</code>
            </BringToChatAction>
            <BringToChatAction
              className="agent-handoff-btn"
              handoff={buildChatHandoffState({ prefillSkillId: "handoff" })}
            >
              <Sparkles size={13} />
              <code>/handoff</code>
              <span>发起交付</span>
            </BringToChatAction>
          </div>
        </header>

        {!teamMode.isLoading && !currentMember ? (
          <div className="collab-identity-banner">
            <UserCog size={15} />
            <span>尚未配置本机成员身份，暂时无法按成员归属接收或发出 Agent 交付单。</span>
            <Link
              className="button-link primary"
              to="/chat"
              state={buildChatHandoffState({ prefillSkillId: "config-user", autoRunSkill: true })}
            >
              运行 /config-user 接入团队
            </Link>
          </div>
        ) : null}

        <div className="collab-tabs" role="tablist" aria-label="协作收件箱视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "inbox"}
            className={"collab-tab-btn" + (activeTab === "inbox" ? " is-active" : "")}
            onClick={() => selectTab("inbox")}
          >
            <Inbox size={14} />
            <span>待我签收</span>
            {inboxCount > 0 ? <small>{inboxCount}</small> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "outbox"}
            className={"collab-tab-btn" + (activeTab === "outbox" ? " is-active" : "")}
            onClick={() => selectTab("outbox")}
          >
            <Send size={14} />
            <span>我发出的</span>
            {outboxCount > 0 ? <small>{outboxCount}</small> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "watches"}
            className={"collab-tab-btn" + (activeTab === "watches" ? " is-active" : "")}
            onClick={() => selectTab("watches")}
          >
            <Activity size={14} />
            <span>CI/CD 与部署追踪</span>
            {activeWatchesCount > 0 ? <small>{activeWatchesCount}</small> : null}
          </button>
        </div>

        {activeTab === "watches" ? (
          <DeployWatchPanel />
        ) : activeListQuery.isLoading ? (
          <div className="skeleton detail" />
        ) : activeListQuery.isError ? (
          <ErrorState
            title="交付单列表加载失败"
            error={activeListQuery.error}
            onRetry={() => void activeListQuery.refetch()}
          />
        ) : handoffItems.length === 0 ? (
          <div className="collab-empty-wrap">
            <Empty
              title={
                activeTab === "inbox"
                  ? "当前没有待签收的 Agent 交付单"
                  : "还没有发出过 Agent 交付单"
              }
              detail={
                activeTab === "inbox"
                  ? "上游队友在对话中执行 /handoff 交付给你后，会连同改动分支、接口契约、Wiki 文档与 test 部署状态出现在这里。"
                  : "完成开发或合入 test 后，可在对话中输入 /handoff @队友，由主 Agent 自动整理上下文交付给下游。"
              }
            />
            <BringToChatAction
              className="agent-handoff-btn"
              handoff={buildChatHandoffState({ prefillSkillId: "handoff" })}
            >
              <Sparkles size={13} />
              <span>在对话中运行 /handoff</span>
            </BringToChatAction>
          </div>
        ) : (
          <div className="collab-card-list">
            {handoffItems.map((handoff) => (
              <HandoffCard
                key={handoff.id}
                handoff={handoff}
                currentMember={currentMember}
                workspaces={workspaces}
                mountedWorkspaceIds={mountedWorkspaceIds}
              />
            ))}
          </div>
        )}
      </section>
    </AppShell>
  );
}
