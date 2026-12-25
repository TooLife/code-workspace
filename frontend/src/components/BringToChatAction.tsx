import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { buildChatHandoffState, type ChatHandoffState } from "../lib/agent-handoff.ts";
import { stageIntoQuickDock } from "../lib/chat-draft-store.ts";

/**
 * 统一的「带入对话 / 触发 Skill」动作按钮：
 * - 在任意非 `/chat` 业务页面点击时，**不跳转路由**，直接把实体、Skill 与预填内容原地注入底部全局浮窗并聚焦展开；
 * - 仅当当前已在 `/chat` 页面、或显式指定 `autoRunSkill`（如立即运行 `/config-user`）时，才跳转至 `/chat`。
 */
export function BringToChatAction({
  handoff,
  className,
  title,
  ariaLabel,
  role,
  onAfterTrigger,
  children,
}: {
  handoff: ChatHandoffState;
  className?: string;
  title?: string;
  ariaLabel?: string;
  role?: string;
  onAfterTrigger?: () => void;
  children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();

  function handleClick() {
    const onChatPage = location.pathname === "/" || location.pathname.startsWith("/chat");
    if (onChatPage || handoff.autoRunSkill) {
      navigate("/chat", { state: buildChatHandoffState(handoff) });
    } else {
      stageIntoQuickDock(handoff);
    }
    onAfterTrigger?.();
  }

  return (
    <button
      type="button"
      role={role}
      className={className}
      title={title}
      aria-label={ariaLabel}
      onClick={handleClick}
    >
      {children}
    </button>
  );
}
