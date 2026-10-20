import { useState, type FormEvent } from "react";
import { submitAuth, type AuthStatus, type AuthUser } from "../../shared/api/client";

export function AuthScreen({
  status,
  onDone,
}: {
  status: AuthStatus;
  onDone: (user: AuthUser) => void;
}) {
  const [mode, setMode] = useState<"login" | "setup" | "register">(
    status.hasAccount ? "login" : "setup",
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = {
      username: String(form.get("username") || "").trim(),
      password: String(form.get("password") || ""),
      code: String(form.get("code") || "").trim(),
    };
    setBusy(true);
    setError("");
    try {
      const path =
        mode === "setup"
          ? "/api/auth/setup"
          : mode === "register"
            ? "/api/auth/register"
            : "/api/auth/login";
      onDone(await submitAuth(path, body));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "登录失败");
    } finally {
      setBusy(false);
    }
  }
  const title =
    mode === "setup" ? "创建第一个账号" : mode === "register" ? "使用邀请码创建账号" : "登录";
  return (
    <main className="auth-screen">
      <form className="auth-card" onSubmit={submit}>
        <h1>{title}</h1>
        <p>
          {mode === "setup"
            ? "这台工作台还没有账号。密码至少 8 位。"
            : "登录后才能查看需求和 Workspace。"}
        </p>
        <label>
          用户名
          <input name="username" autoComplete="username" required />
        </label>
        <label>
          密码
          <input
            name="password"
            type="password"
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            required
            minLength={mode === "login" ? undefined : 8}
          />
        </label>
        {mode === "register" && (
          <label>
            邀请码
            <input name="code" required autoComplete="off" />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? "处理中…" : title}
        </button>
        {status.hasAccount && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setMode(mode === "register" ? "login" : "register");
              setError("");
            }}
          >
            {mode === "register" ? "返回登录" : "使用邀请码创建账号"}
          </button>
        )}
      </form>
    </main>
  );
}
