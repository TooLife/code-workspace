import * as Dialog from "@radix-ui/react-dialog";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useReducer, useState, useSyncExternalStore } from "react";
import { centralApi } from "../../shared/api/client.ts";
import { notify } from "../../shared/ui/notifications.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import "./assistant.css";
import {
  assistantAccount,
  assistantAuthenticated,
  assistantSnapshot,
  assistantStatusLabel,
  checkAssistant,
  closeAssistant,
  pairAssistant,
  revokeAssistant,
  showAssistant,
  subscribeAssistant,
} from "./controller.ts";
import { configurationDraft, emptyConfigurationDraft } from "./configuration-draft.ts";
import { AiModelSettings } from "./AiModelSettings.tsx";
import {
  type AssistantUpgradeStatus,
  type UpgradeAttempt,
  pendingUpgrade,
} from "./upgrade-state.ts";

export function AssistantStatus() {
  const state = useSyncExternalStore(subscribeAssistant, assistantSnapshot);
  const connected = state.status === "connected";
  const label = assistantStatusLabel(state.status);
  return (
    <button
      className="assistant-status"
      data-state={state.status}
      onClick={showAssistant}
      aria-label={"Workspace 助手：" + label}
      title={"Workspace 助手 · " + label}
    >
      <span className="assistant-glyph" aria-hidden="true">
        {connected ? (
          <svg viewBox="0 0 12 12" fill="none">
            <path
              d="M2.6 6.2 4.7 8.3 9.4 3.6"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : (
          <svg viewBox="0 0 12 12" fill="none">
            <path
              d="M3.8 3.8 8.2 8.2M8.2 3.8 3.8 8.2"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
            />
          </svg>
        )}
      </span>
      <span className="assistant-status-name">Workspace 助手</span>
      {!connected && <span className="assistant-status-label">{label}</span>}
    </button>
  );
}
export function AssistantGuide() {
  const state = useSyncExternalStore(subscribeAssistant, assistantSnapshot);
  const client = useQueryClient();
  const [draft, dispatch] = useReducer(configurationDraft, emptyConfigurationDraft);
  const { root, git } = draft;
  const account = assistantAccount();
  const setRoot = (value: string) => dispatch({ type: "change", field: "root", value });
  const setGit = (value: string) => dispatch({ type: "change", field: "git", value });
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [release, setRelease] = useState<{
    version: string;
    package: string;
    published: boolean;
    node: string;
    git: string;
  }>();
  const [upgrade, setUpgrade] = useState<AssistantUpgradeStatus>();
  /** The upgrade this page started; the panel stops waiting once the assistant reports its target. */
  const [attempt, setAttempt] = useState<UpgradeAttempt>();
  const currentVersion = state.capabilities?.device.version || "";
  // /upgrade is re-polled during an upgrade, so its answer is the fresher one; the heartbeat's
  // capabilities (30 s) are the fallback while the assistant is away.
  const upgrading = Boolean(
    pendingUpgrade(attempt, upgrade, [upgrade?.version || "", currentVersion]),
  );
  const refreshUpgrade = useCallback(async () => {
    const value = await assistantAuthenticated<AssistantUpgradeStatus>("/upgrade");
    setUpgrade(value);
    return value;
  }, []);
  useEffect(() => {
    if (state.open)
      void centralApi<{
        version: string;
        package: string;
        published: boolean;
        node: string;
        git: string;
      }>("/assistant/releases")
        .then(setRelease)
        .catch((cause) => setError((cause as Error).message));
  }, [state.open]);
  const installCommand = release?.published
    ? `npm install -g ${release.package}@${release.version}`
    : `npm install -g ${release?.package || "cwm-assistant"}@latest`;
  useEffect(() => {
    if (state.capabilities) {
      dispatch({
        type: "hydrate",
        scope: account + ":" + state.capabilities.device.id,
        root: state.capabilities.root,
        git: state.capabilities.git,
      });
    }
  }, [state.capabilities, account]);
  useEffect(() => {
    // A pending upgrade keeps polling even if the connection blips: the daemon is deliberately
    // down while npm runs, and the answer to "did it land" is the version /upgrade reports.
    if (!state.open || (!upgrading && state.status !== "connected")) return;
    let cancelled = false;
    let timer = 0;
    const load = async () => {
      window.clearTimeout(timer);
      let value: AssistantUpgradeStatus | undefined;
      try {
        value = await refreshUpgrade();
      } catch {
        // npm has the daemon down for a few seconds at a time; the next round retries.
      }
      if (cancelled) return;
      if (value && attempt && !pendingUpgrade(attempt, value, [value.version])) {
        setAttempt(undefined);
        if (value.version === attempt.target) {
          notify("助手已升级到 v" + attempt.target);
          // The dialog's badge reads the heartbeat's capabilities, which are up to 30 s stale;
          // probe now so the panel and the top-bar dot agree with the version just installed.
          void checkAssistant(false);
        }
      }
      // Keep asking until the reported version catches up. The connection never leaves
      // "connected", because the old build answers the first heartbeat after npm replaced it.
      if (upgrading) timer = window.setTimeout(load, 2000);
    };
    void load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [state.open, state.status, upgrading, attempt, refreshUpgrade]);
  const configured = Boolean(state.capabilities);
  const mounted = state.capabilities?.mountedWorkspaces ?? 0;
  // Copies live under the working directory, so changing it would strand them. The directory is
  // read-only until they are removed; Git's path has no such coupling and stays editable.
  const rootLocked = mounted > 0;
  const label = assistantStatusLabel(state.status);
  async function action(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function saveConfiguration() {
    await assistantAuthenticated("/settings", {
      method: "PATCH",
      body: JSON.stringify({ parentFolder: root, git }),
    });
    dispatch({ type: "saved", scope: draft.scope, root, git });
    await checkAssistant();
    if (assistantSnapshot().status !== "connected") {
      // The save landed but the probe still fails: keep the dialog open with its error visible.
      throw new Error("配置已保存，但助手未就绪，请检查工作目录与 Git 路径");
    }
    notify("本机配置已保存");
    // The root decides which workspaces count as local, so every list that classifies them has to
    // be refetched; otherwise the page keeps showing copies under the previous directory.
    await client.invalidateQueries();
    // checkAssistant has already resolved any waiter, so closing cannot cancel a pending operation.
    closeAssistant();
  }
  async function useDefaultDirectory() {
    const result = await assistantAuthenticated<{ path: string }>("/directories/default", {
      method: "POST",
      body: "{}",
    });
    setRoot(result.path);
  }
  async function startUpgrade() {
    if (!upgrade) return;
    const started: UpgradeAttempt = { target: upgrade.latest, startedAt: Date.now() };
    setAttempt(started);
    setError("");
    try {
      await assistantAuthenticated("/upgrade", { method: "POST", body: "{}" });
      // The daemon exits to let npm replace it; the heartbeat reconnects once it is back.
      notify("正在升级到 " + upgrade.latest + "，助手会短暂断开");
    } catch (cause) {
      // Nothing was started, so the panel must not sit on "正在升级…".
      setAttempt(undefined);
      setError((cause as Error).message);
    }
  }
  return (
    <Dialog.Root
      open={state.open}
      onOpenChange={(open) => {
        if (!open) closeAssistant();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="assistant-guide" aria-busy={busy}>
          <header className="assistant-heading">
            <span className="assistant-heading-icon" aria-hidden="true">
              <Icon name="repo" />
            </span>
            <div>
              <Dialog.Title>
                Workspace 助手
                {state.capabilities && (
                  <span className="assistant-version">v{state.capabilities.device.version}</span>
                )}
              </Dialog.Title>
              <Dialog.Description>连接当前电脑，让 Workspace 在本机就绪。</Dialog.Description>
            </div>
            <Dialog.Close className="assistant-close" aria-label="关闭助手设置">
              ×
            </Dialog.Close>
          </header>
          <div className="assistant-connection" data-state={state.status} role="status">
            <span className="assistant-dot" aria-hidden="true" />
            <strong>{label}</strong>
            <span>{state.capabilities ? state.capabilities.device.name : ""}</span>
          </div>
          {state.status === "incompatible" ? (
            <section className="assistant-notice" data-tone="warn">
              <h3>助手版本不兼容</h3>
              <p>当前工作台与助手的协议版本不一致，请升级助手后重新打开页面。</p>
              <pre>{installCommand}</pre>
            </section>
          ) : null}
          {/* While an upgrade runs the daemon is meant to be down for a few seconds; the upgrade
              notice above already says so, and "助手未运行" would read as a failed install. */}
          {!upgrading && ["disconnected", "checking"].includes(state.status) ? (
            <section className="assistant-notice">
              <h3>{state.status === "checking" ? "正在连接" : "助手未运行"}</h3>
              <p>安装后助手会自动在后台启动并注册登录自启动，无需再执行 setup。若尚未安装：</p>
              <pre>{installCommand}</pre>
              <p>
                已安装但未运行：<code>cwm-assistant start</code>；查看日志：
                <code>cwm-assistant logs</code>
              </p>
            </section>
          ) : null}
          {state.status === "unpaired" ? (
            <section className="assistant-notice" data-tone="warn">
              <h3>当前浏览器尚未连接</h3>
              <p>助手已就绪，点击连接即可把本机 Git 与目录能力授权给这个浏览器。</p>
              <button className="primary" disabled={busy} onClick={() => action(pairAssistant)}>
                {busy ? "连接中…" : "连接本机助手"}
              </button>
            </section>
          ) : null}
          {upgrade?.available ? (
            <section className="assistant-notice" data-tone="warn">
              <h3>{upgrading ? "正在升级" : "有新版本可用"}</h3>
              <p>
                当前 v{upgrade.version}，最新 v{upgrade.latest}。
                {upgrade.upgradeable
                  ? "升级会在后台进行，助手会短暂断开后自动重连。"
                  : upgrade.reason}
              </p>
              {upgrade.upgradeable ? (
                <button
                  className="primary"
                  disabled={upgrading || upgrade.busy}
                  onClick={() => action(startUpgrade)}
                >
                  {upgrading ? "正在升级…" : "立即升级到 v" + upgrade.latest}
                </button>
              ) : (
                <pre>{`npm install -g cwm-assistant@${upgrade.latest}`}</pre>
              )}
              {upgrade.busy && upgrade.upgradeable ? (
                <p>有本地任务正在运行，完成后再升级。</p>
              ) : null}
              {/* A previous attempt that failed leaves the daemon at the old version; say why
                  instead of showing the same "upgrade available" button again. It is hidden while
                  this page retries, where it would only describe a condition already in motion. */}
              {!upgrading && upgrade.previous?.state === "failed" ? (
                <p>
                  上次升级到 v{upgrade.previous.target} 失败：
                  {upgrade.previous.error || "未知原因"}。请运行{" "}
                  <code>npm install -g cwm-assistant@{upgrade.previous.target}</code> 手动完成。
                </p>
              ) : null}
            </section>
          ) : null}
          <section className="assistant-config" data-disabled={!configured}>
            <div className="assistant-field">
              <label htmlFor="assistant-root">工作目录</label>
              <div className="assistant-directory-row">
                <input
                  id="assistant-root"
                  value={root}
                  onChange={(event) => setRoot(event.target.value)}
                  placeholder="选择一个用于存放仓库和 Git worktree 的目录"
                  spellCheck={false}
                  disabled={!configured || rootLocked}
                  title={rootLocked ? "工作目录下仍有本机副本，移除后才能更换" : undefined}
                />
                <button
                  disabled={!configured || busy || rootLocked}
                  title={rootLocked ? "工作目录下仍有本机副本，移除后才能更换" : undefined}
                  onClick={() =>
                    action(async () => {
                      const result = await assistantAuthenticated<{ path: string } | undefined>(
                        "/directories/select",
                        {
                          method: "POST",
                          body: JSON.stringify({ initialPath: root || undefined }),
                        },
                      );
                      if (result) setRoot(result.path);
                    })
                  }
                >
                  选择目录
                </button>
              </div>
              {rootLocked ? (
                <p className="assistant-field-note" data-tone="locked">
                  工作目录下还有 {mounted} 个本机副本，暂不能更换。请先到 Workspace
                  页面移除这些本机副本。
                </p>
              ) : !root && configured ? (
                <div className="assistant-field-hint">
                  <span>还没有工作目录。可以先用默认位置：</span>
                  <button
                    className="assistant-link"
                    disabled={busy}
                    onClick={() => action(useDefaultDirectory)}
                  >
                    ~/Documents/code-workspace
                  </button>
                </div>
              ) : (
                <p className="assistant-field-note">
                  Workspace、仓库和 Git worktree 都保存在这里，中心数据库不随此目录移动。
                </p>
              )}
            </div>
            <div className="assistant-field">
              <label htmlFor="assistant-git">Git 程序路径</label>
              <input
                id="assistant-git"
                value={git}
                onChange={(event) => setGit(event.target.value)}
                placeholder="git"
                spellCheck={false}
                disabled={!configured}
              />
              <p className="assistant-field-note">
                {state.capabilities?.gitVersion || "尚未检测到 Git"}
                {state.capabilities && !state.capabilities.gitReady
                  ? " · 需要 2.38 或更高版本"
                  : ""}
              </p>
            </div>
            <AiModelSettings enabled={configured && state.status === "connected"} />
          </section>
          {(error || state.error) && (
            <p className="assistant-error" role="alert">
              {error || state.error}
            </p>
          )}
          <footer className="assistant-footer">
            {configured ? (
              <button
                className="assistant-link"
                disabled={busy}
                onClick={() => action(revokeAssistant)}
              >
                撤销当前浏览器配对
              </button>
            ) : (
              <span />
            )}
            {configured && (
              <button
                className="primary"
                // Always available: "nothing changed" is not a state the user has to reason about,
                // and saving an unchanged form is harmless.
                disabled={busy}
                onClick={() => action(saveConfiguration)}
              >
                {busy ? "正在保存…" : "保存"}
              </button>
            )}
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
