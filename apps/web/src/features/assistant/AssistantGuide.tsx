import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useReducer, useState, useSyncExternalStore } from "react";
import { centralApi } from "../../shared/api/client.ts";
import { notify } from "../../shared/ui/notifications.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import "./assistant.css";
import {
  assistantAccount,
  assistantAuthenticated,
  assistantPort,
  assistantSnapshot,
  checkAssistant,
  closeAssistant,
  pairAssistant,
  revokeAssistant,
  setAssistantPort,
  showAssistant,
  subscribeAssistant,
} from "./controller.ts";
import { configurationDraft, emptyConfigurationDraft } from "./configuration-draft.ts";

const labels = {
  checking: "检测中",
  disconnected: "未连接",
  unpaired: "待配对",
  unconfigured: "配置未完成",
  connected: "已连接",
  incompatible: "需要更新",
};
export function AssistantStatus() {
  const state = useSyncExternalStore(subscribeAssistant, assistantSnapshot);
  const connected = state.status === "connected";
  return (
    <button
      className="assistant-status"
      data-state={state.status}
      onClick={showAssistant}
      aria-label={"本机助手：" + labels[state.status]}
      title={"本机助手 · " + labels[state.status]}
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
              d="M4.6 2.4 3.3 1.1M9.6 7.4l1.3 1.3"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
            <path
              d="M4.9 7.1a2.2 2.2 0 0 1 0-3.1l1-1a2.2 2.2 0 0 1 3.1 3.1l-.6.6"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
            <path
              d="M7.1 4.9a2.2 2.2 0 0 1 0 3.1l-1 1a2.2 2.2 0 0 1-3.1-3.1l.6-.6"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </svg>
        )}
      </span>
      <span className="assistant-status-name">本机助手</span>
      {!connected && <span className="assistant-status-label">{labels[state.status]}</span>}
    </button>
  );
}
export function AssistantGuide() {
  const state = useSyncExternalStore(subscribeAssistant, assistantSnapshot);
  const [draft, dispatch] = useReducer(configurationDraft, emptyConfigurationDraft);
  const { root, git } = draft;
  const account = assistantAccount();
  const setRoot = (value: string) => dispatch({ type: "change", field: "root", value });
  const setGit = (value: string) => dispatch({ type: "change", field: "git", value });
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [port, setPort] = useState(assistantPort());
  const [diagnostics, setDiagnostics] = useState<unknown>(null);
  const [release, setRelease] = useState<{
    version: string;
    package: string;
    published: boolean;
    node: string;
    git: string;
  }>();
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
  const command = release?.published
    ? `npm install -g ${release.package}@${release.version}\ncwm-assistant setup`
    : "npm install -g ./cwm-assistant-0.1.0.tgz\ncwm-assistant setup";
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
  async function checkAndFinish() {
    await checkAssistant();
    const checked = assistantSnapshot();
    if (checked.status === "connected") {
      notify("检查成功，CWM 助手已连接");
      closeAssistant();
    }
  }
  async function saveConfiguration() {
    await assistantAuthenticated("/settings", {
      method: "PATCH",
      body: JSON.stringify({ parentFolder: root, git }),
    });
    dispatch({ type: "saved", scope: draft.scope, root, git });
    await checkAndFinish();
  }
  const step = state.capabilities ? 3 : state.status === "unpaired" ? 2 : 1;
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
              <Dialog.Title>CWM 助手</Dialog.Title>
              <Dialog.Description>连接当前电脑，让 Workspace 在本机就绪。</Dialog.Description>
            </div>
            <Dialog.Close className="assistant-close" aria-label="关闭助手设置">
              ×
            </Dialog.Close>
          </header>
          <ol className="assistant-steps">
            {["准备环境", "安装启动", "连接确认", "本机配置"].map((label, index) => (
              <li
                key={label}
                data-state={index < step ? "done" : index === step ? "active" : "pending"}
                aria-current={index === step ? "step" : undefined}
              >
                <span aria-hidden="true">{index < step ? "✓" : index + 1}</span>
                {label}
              </li>
            ))}
          </ol>
          <div className="assistant-connection" data-state={state.status} role="status">
            <span className="assistant-dot" aria-hidden="true" />
            <strong>{labels[state.status]}</strong>
            <span>{state.capabilities?.device.name || "Windows 与 macOS 使用相同流程"}</span>
          </div>
          {["disconnected", "checking", "incompatible"].includes(state.status) && (
            <section>
              <h3>安装并启动助手</h3>
              <p>
                需要 Node.js 22 或更高版本（推荐 24 LTS）、Git 2.38
                或更高版本。安装后确认登录电脑时自动启动。
              </p>
              {!release?.published && (
                <p>
                  当前为开发验收版本，公共 npm 包尚未发布。请安装项目生成的
                  cwm-assistant-0.1.0.tgz，勿安装来源不明的同名包。
                </p>
              )}
              <pre>{command}</pre>
              <button onClick={() => action(() => navigator.clipboard.writeText(command))}>
                复制安装与启动命令
              </button>
              <p>
                setup 中填写工作台地址：<code>{window.location.origin}</code>
              </p>
              <p>
                已有助手：运行 <code>cwm-assistant start</code>。更换浏览器：运行{" "}
                <code>cwm-assistant pair</code>。
              </p>
              <button className="primary" disabled={busy} onClick={() => action(checkAndFinish)}>
                已启动，检测连接
              </button>
              <details>
                <summary>连接诊断与端口</summary>
                <p>
                  若浏览器提示访问本地网络，请允许当前工作台。未允许时可在站点权限中恢复，再重新检测。
                </p>
                <label>
                  本机端口
                  <input
                    type="number"
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value))}
                  />
                </label>
                <button
                  onClick={() =>
                    action(async () => {
                      setAssistantPort(port);
                      await checkAndFinish();
                    })
                  }
                >
                  保存端口并检测
                </button>
                <p>
                  终端诊断：<code>cwm-assistant doctor</code>；日志：<code>cwm-assistant logs</code>
                  。
                </p>
              </details>
            </section>
          )}
          {state.status === "unpaired" && (
            <section>
              <h3>确认当前电脑</h3>
              <p>
                助手只监听本机 <code>127.0.0.1:46322</code>，且当前工作台已在它的授权列表里，
                点击即可连接并选择本机目录。
              </p>
              <button
                className="primary"
                disabled={busy}
                onClick={() => action(() => pairAssistant())}
              >
                {busy ? "连接中…" : "连接本机助手"}
              </button>
            </section>
          )}
          {state.capabilities && (
            <section>
              <h3>本机配置</h3>
              <p className="assistant-hint">
                配置只用于当前电脑，仓库和 Git worktree 将保存在下方目录。
              </p>
              <label htmlFor="assistant-root">工作目录</label>
              <div className="assistant-directory-row">
                <input
                  id="assistant-root"
                  value={root}
                  onChange={(e) => setRoot(e.target.value)}
                  spellCheck={false}
                />
                <button
                  disabled={busy}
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
              <label>
                Git 程序路径
                <input value={git} onChange={(e) => setGit(e.target.value)} spellCheck={false} />
              </label>
              <p className="assistant-hint">
                {state.capabilities.gitVersion || "未检测到 Git"} ·{" "}
                {state.capabilities.autostart ? "已配置自启动" : "未配置自启动"}
              </p>
              <details className="assistant-advanced">
                <summary>诊断与连接管理</summary>
                <button
                  disabled={busy}
                  onClick={() =>
                    action(async () => setDiagnostics(await assistantAuthenticated("/diagnostics")))
                  }
                >
                  查看诊断
                </button>
                {diagnostics !== null && <pre>{JSON.stringify(diagnostics, null, 2)}</pre>}
                {state.capabilities.autostart && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      action(async () => {
                        await assistantAuthenticated("/autostart/disable", {
                          method: "POST",
                          body: "{}",
                        });
                        await checkAssistant();
                      })
                    }
                  >
                    关闭登录自启动
                  </button>
                )}
                <button disabled={busy} onClick={() => action(revokeAssistant)}>
                  撤销当前浏览器配对
                </button>
              </details>
            </section>
          )}
          {(error || state.error) && (
            <p className="assistant-error" role="alert">
              {error || state.error}
            </p>
          )}
          <footer className="assistant-footer">
            <button className="assistant-secondary" onClick={closeAssistant}>
              {state.capabilities ? "取消" : "稍后设置"}
            </button>
            {state.capabilities && (
              <button className="primary" disabled={busy} onClick={() => action(saveConfiguration)}>
                {busy ? "正在处理…" : "保存并检查"}
              </button>
            )}
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
