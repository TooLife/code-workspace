import { type ReactNode } from "react";
import { Link, NavLink } from "react-router-dom";
import { AssistantStatus } from "../features/assistant/AssistantGuide.tsx";
import { useApiQuery } from "../shared/hooks/useApiQuery.ts";
import {
  type Repository,
  type Requirement,
  type Version,
  type Workspace,
} from "../shared/types.ts";
import { Icon } from "../shared/ui/Icon.tsx";
export function Shell({
  children,
  username,
  onLogout,
}: {
  children: ReactNode;
  username?: string;
  onLogout?: () => void;
}) {
  const workspaces = useApiQuery<Workspace[]>(["workspaces"], "/workspaces");
  const requirements = useApiQuery<Requirement[]>(["requirements"], "/requirements");
  const versions = useApiQuery<Version[]>(["versions"], "/versions");
  const repositories = useApiQuery<Repository[]>(["repositories"], "/repositories");
  const nav = [
    ["/workspaces", "工作台", "grid", workspaces.data?.length],
    ["/requirements", "需求", "file", requirements.data?.length],
    ["/versions", "版本", "tag", versions.data?.length],
    ["/repositories", "仓库", "repo", repositories.data?.length],
    ["/settings", "设置", "settings", undefined],
  ] as const;
  return (
    <div className="app-shell">
      <header className="topbar shared-topbar">
        <div className="brand-block">
          <Link className="brand" to="/versions">
            <span className="brand-mark">CW</span>
            <span>Code Workspace</span>
          </Link>
          <AssistantStatus />
        </div>
        <nav>
          {nav.map(([to, label, icon, count]) => (
            <NavLink key={to} to={to} className={({ isActive }) => (isActive ? "active" : "")}>
              <Icon name={icon} />
              <span>{label}</span>
              {count !== undefined && <small>{count}</small>}
            </NavLink>
          ))}
        </nav>
        <div className="shared-device-control">
          <details className="account-menu">
            <summary aria-label={"账号菜单：" + (username || "账号")}>
              <span className="account-avatar" aria-hidden="true">
                {(username || "账").slice(0, 1).toUpperCase()}
              </span>
              <span className="account-name">{username || "账号"}</span>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="m4 6 4 4 4-4" />
              </svg>
            </summary>
            <div className="account-dropdown">
              <div className="account-info">
                <strong>{username || "账号"}</strong>
              </div>
              <button type="button" onClick={onLogout}>
                <span>退出登录</span>
              </button>
            </div>
          </details>
        </div>
      </header>
      <main>{children}</main>
    </div>
  );
}
