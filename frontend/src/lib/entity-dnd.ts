import { useSyncExternalStore, type DragEvent } from "react";
import type { ChatMention } from "../api/chat.ts";

export const ENTITY_DND_MIME = "application/x-cwm-entity";

export const ENTITY_TYPE_LABELS: Record<ChatMention["type"], string> = {
  requirement: "需求",
  repository: "仓库",
  workspace: "工作台",
  release: "版本",
  member: "成员",
};

export type EntityQuickAction = {
  id: string;
  label: string;
  mode: "send" | "prefill";
  prompt: string;
  skillId?: string;
};

export const ENTITY_QUICK_ACTIONS: Record<ChatMention["type"], EntityQuickAction[]> = {
  workspace: [
    {
      id: "ws-git-status",
      label: "检查代码改动与风险",
      mode: "send",
      prompt: "检查当前 Workspace 的本机 Git 状态、未推送提交与相对基线分支的改动风险",
    },
    {
      id: "ws-sessions",
      label: "回顾 Agent 会话",
      mode: "send",
      prompt:
        "聚合当前 Workspace 的外部 Coding Agent 会话进度、本机 Git 改动与关联需求验收项，汇报目前进展和阻塞点",
    },
    {
      id: "ws-code-search",
      label: "检索相关代码链路",
      mode: "prefill",
      skillId: "code-search",
      prompt: "",
    },
    {
      id: "ws-open-tool",
      label: "打开本地开发工具",
      mode: "prefill",
      prompt: "写入交接简报并用 Cursor Agent 打开当前 Workspace",
    },
  ],
  requirement: [
    {
      id: "req-impact",
      label: "影响面分析与方案评估",
      mode: "send",
      skillId: "impact-analysis",
      prompt: "",
    },
    {
      id: "req-progress",
      label: "汇总外部 Agent 进度",
      mode: "send",
      prompt: "聚合这个需求关联 Workspace 的外部 Agent 会话进展与验收项完成度",
    },
    {
      id: "req-code-search",
      label: "检索相关代码链路",
      mode: "prefill",
      skillId: "code-search",
      prompt: "",
    },
    {
      id: "req-create-ws",
      label: "生成本地 Workspace",
      mode: "send",
      prompt: "基于这个需求规划生成本地 Workspace 并挂载相关仓库",
    },
    {
      id: "req-schedule",
      label: "安排发布排期",
      mode: "prefill",
      prompt: "把这个需求排期到 ",
    },
  ],
  release: [
    {
      id: "rel-staging-review",
      label: "Staging 内容审查",
      mode: "send",
      skillId: "staging-review",
      prompt: "",
    },
    {
      id: "rel-notify",
      label: "预览并发送群通知",
      mode: "prefill",
      prompt: "帮我预览并发送这个版本的审查通知",
    },
  ],
  repository: [
    {
      id: "repo-draft-requirement",
      label: "结合代码录入需求",
      mode: "prefill",
      skillId: "requirement-draft",
      prompt: "录入需求：",
    },
    {
      id: "repo-summary",
      label: "生成仓库画像",
      mode: "send",
      skillId: "repo-summary",
      prompt: "",
    },
    {
      id: "repo-code-search",
      label: "检索核心代码链路",
      mode: "prefill",
      skillId: "code-search",
      prompt: "",
    },
    {
      id: "repo-group",
      label: "查看所属业务分组",
      mode: "send",
      prompt: "查看这个仓库当前的配置与所属业务模块分组",
    },
  ],
  member: [
    {
      id: "member-handoff",
      label: "发起 /handoff 交付给 TA",
      mode: "send",
      skillId: "handoff",
      prompt: "",
    },
    {
      id: "member-remind",
      label: "在公共群 @TA 提醒",
      mode: "prefill",
      prompt: "帮我在公共群 @这位成员 提醒：",
    },
    {
      id: "member-overview",
      label: "查看 TA 的需求与排期",
      mode: "send",
      prompt: "查看这位成员当前的进行中需求、活跃工作台与发布排期",
    },
    {
      id: "member-team-sync",
      label: "排查同仓碰撞与团队动态",
      mode: "send",
      skillId: "team-sync",
      prompt: "",
    },
    {
      id: "member-cross-check",
      label: "对比与我的协作交叉",
      mode: "send",
      prompt: "对比这位成员和我当前进行中的需求与挂载仓库，列出需要提前对齐的接口或版本依赖",
    },
  ],
};

const VALID_ENTITY_TYPES = new Set<ChatMention["type"]>([
  "requirement",
  "repository",
  "workspace",
  "release",
  "member",
]);

let activeDraggedEntity: ChatMention | null = null;
const listeners = new Set<() => void>();
let globalListenersBound = false;

function notifyListeners() {
  for (const listener of listeners) listener();
}

function ensureGlobalCleanupListeners() {
  if (globalListenersBound || typeof window === "undefined") return;
  globalListenersBound = true;
  const clear = () => {
    if (activeDraggedEntity !== null) {
      activeDraggedEntity = null;
      notifyListeners();
    }
  };
  window.addEventListener("dragend", clear, true);
  window.addEventListener("drop", clear, true);
}

function subscribe(listener: () => void) {
  ensureGlobalCleanupListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveDraggedEntity(): ChatMention | null {
  return activeDraggedEntity;
}

export function setActiveDraggedEntity(entity: ChatMention | null): void {
  ensureGlobalCleanupListeners();
  if (
    activeDraggedEntity?.type === entity?.type &&
    activeDraggedEntity?.id === entity?.id &&
    activeDraggedEntity?.label === entity?.label
  ) {
    return;
  }
  activeDraggedEntity = entity;
  notifyListeners();
}

export function useActiveDraggedEntity(): ChatMention | null {
  return useSyncExternalStore(subscribe, getActiveDraggedEntity, () => null);
}

export function endEntityDrag(): void {
  setActiveDraggedEntity(null);
}

export function resetEntityDndStoreForTests(): void {
  activeDraggedEntity = null;
  notifyListeners();
}

function parseMentionJson(raw: string): ChatMention | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ChatMention>;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.type === "string" &&
      VALID_ENTITY_TYPES.has(parsed.type as ChatMention["type"]) &&
      typeof parsed.id === "string" &&
      parsed.id.trim() &&
      typeof parsed.label === "string" &&
      parsed.label.trim()
    ) {
      return {
        type: parsed.type as ChatMention["type"],
        id: parsed.id.trim(),
        label: parsed.label.trim(),
      };
    }
  } catch {
    // ignore invalid json
  }
  return null;
}

export function hasEntityDragPayload(dataTransfer: DataTransfer | null | undefined): boolean {
  if (activeDraggedEntity !== null) return true;
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes(ENTITY_DND_MIME);
}

export function startEntityDrag(
  event: DragEvent<HTMLElement>,
  entity: ChatMention,
  options?: { stopPropagation?: boolean },
): void {
  const target = event.target as HTMLElement | null;
  if (target?.closest("input, textarea, select, [contenteditable='true']")) {
    event.preventDefault();
    return;
  }
  if (options?.stopPropagation) {
    event.stopPropagation();
  }
  const clean: ChatMention = {
    type: entity.type,
    id: entity.id.trim(),
    label: entity.label.trim(),
  };
  if (!clean.id || !clean.label) return;

  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "copy";
    try {
      event.dataTransfer.setData(ENTITY_DND_MIME, JSON.stringify(clean));
      event.dataTransfer.setData("text/plain", `@${clean.label}`);
    } catch {
      // ignore restricted dataTransfer in synthetic test events
    }
    if (typeof document !== "undefined" && typeof event.dataTransfer.setDragImage === "function") {
      try {
        const ghost = document.createElement("div");
        ghost.className = "entity-drag-ghost";
        ghost.textContent = `@${ENTITY_TYPE_LABELS[clean.type]} · ${clean.label}`;
        document.body.appendChild(ghost);
        event.dataTransfer.setDragImage(ghost, 18, 16);
        window.requestAnimationFrame(() => {
          ghost.remove();
        });
      } catch {
        // fallback to native drag image
      }
    }
  }
  setActiveDraggedEntity(clean);
}

export function extractEntityFromDrop(event: DragEvent<HTMLElement>): ChatMention | null {
  const raw = event.dataTransfer?.getData?.(ENTITY_DND_MIME) || "";
  const entity = parseMentionJson(raw) ?? activeDraggedEntity;
  endEntityDrag();
  return entity;
}
