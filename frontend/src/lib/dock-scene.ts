import type { ChatPageContextPayload, TopicEntityType } from "../api/chat.ts";

export type DockScene =
  | {
      kind: "entity_detail";
      entityType: TopicEntityType;
      entityId: string;
      label: string;
    }
  | {
      kind: "entity_list";
      entityType: TopicEntityType;
      label: string;
    }
  | { kind: "inbox"; label: string }
  | { kind: "archives"; label: string }
  | { kind: "settings"; label: string }
  | { kind: "chat"; label: string }
  | { kind: "global"; label: string };

export const DOCK_ENTITY_LABEL: Record<TopicEntityType, string> = {
  workspace: "工作台",
  requirement: "需求",
  release: "版本",
  repository: "仓库",
};

export type SceneQuickAction = {
  key: string;
  label: string;
  skillId?: string;
  prefillInput?: string;
  includeEntityMention?: boolean;
};

export function resolveDockScene(pathname: string): DockScene {
  const clean = (pathname || "/").split(/[?#]/)[0] || "/";

  if (clean === "/versions/archives" || clean.startsWith("/versions/archives/")) {
    return { kind: "archives", label: "归档中心" };
  }
  if (clean === "/versions/unscheduled" || clean.startsWith("/versions/unscheduled/")) {
    return { kind: "entity_list", entityType: "release", label: "未排期" };
  }

  const wsMatch = /^\/workspaces\/([^/?#]+)/.exec(clean);
  if (wsMatch) {
    return {
      kind: "entity_detail",
      entityType: "workspace",
      entityId: decodeURIComponent(wsMatch[1]),
      label: "工作台",
    };
  }
  const reqMatch = /^\/requirements\/([^/?#]+)/.exec(clean);
  if (reqMatch) {
    return {
      kind: "entity_detail",
      entityType: "requirement",
      entityId: decodeURIComponent(reqMatch[1]),
      label: "需求",
    };
  }
  const verMatch = /^\/versions\/([^/?#]+)/.exec(clean);
  if (verMatch) {
    return {
      kind: "entity_detail",
      entityType: "release",
      entityId: decodeURIComponent(verMatch[1]),
      label: "版本",
    };
  }
  const repoMatch = /^\/repositories\/([^/?#]+)/.exec(clean);
  if (repoMatch) {
    return {
      kind: "entity_detail",
      entityType: "repository",
      entityId: decodeURIComponent(repoMatch[1]),
      label: "仓库",
    };
  }

  if (clean === "/workspaces") {
    return { kind: "entity_list", entityType: "workspace", label: "工作台" };
  }
  if (clean === "/requirements") {
    return { kind: "entity_list", entityType: "requirement", label: "需求" };
  }
  if (clean === "/versions") {
    return { kind: "entity_list", entityType: "release", label: "版本" };
  }
  if (clean === "/repositories") {
    return { kind: "entity_list", entityType: "repository", label: "仓库" };
  }
  if (clean === "/inbox" || clean.startsWith("/inbox/")) {
    return { kind: "inbox", label: "收件箱" };
  }
  if (clean === "/settings" || clean.startsWith("/settings/")) {
    return { kind: "settings", label: "设置" };
  }
  if (clean === "/chat" || clean.startsWith("/chat/")) {
    return { kind: "chat", label: "对话" };
  }
  return { kind: "global", label: "对话" };
}

export function derivePageContext(pathname: string): ChatPageContextPayload | null {
  const scene = resolveDockScene(pathname);
  if (scene.kind !== "entity_detail") return null;
  if (scene.entityType === "workspace") {
    return { path: pathname, workspace_id: scene.entityId };
  }
  if (scene.entityType === "requirement") {
    return { path: pathname, requirement_id: scene.entityId };
  }
  if (scene.entityType === "release") {
    return { path: pathname, release_id: scene.entityId };
  }
  return { path: pathname, repository_id: scene.entityId };
}

/**
 * 详情页或列表页无关联活跃会话时，提供的轻量冷启动快捷胶囊。
 */
export function getSceneQuickActions(scene: DockScene): SceneQuickAction[] {
  if (scene.kind === "entity_detail") {
    if (scene.entityType === "requirement") {
      return [
        { key: "new-req-chat", label: "围绕此需求对话", includeEntityMention: true },
        {
          key: "req-predev",
          label: "发起前置分析",
          prefillInput: "请帮我做前置技术分析：",
          includeEntityMention: true,
        },
      ];
    }
    if (scene.entityType === "workspace") {
      return [
        { key: "new-ws-chat", label: "围绕此工作台对话", includeEntityMention: true },
        {
          key: "ws-dispatch",
          label: "同步/派发任务",
          prefillInput: "请帮我检查当前工作台状态并给出下一步动作：",
          includeEntityMention: true,
        },
      ];
    }
    if (scene.entityType === "release") {
      return [
        { key: "new-rel-chat", label: "围绕此版本对话", includeEntityMention: true },
        {
          key: "rel-push",
          label: "生成推送计划",
          prefillInput: "请帮我整理该版本的推送计划：",
          includeEntityMention: true,
        },
      ];
    }
    return [
      {
        key: "repo-summary",
        label: "/repo-summary",
        skillId: "repo-summary",
        includeEntityMention: true,
      },
      { key: "new-repo-chat", label: "围绕此仓库对话", includeEntityMention: true },
    ];
  }

  if (scene.kind === "entity_list") {
    if (scene.entityType === "requirement") {
      return [{ key: "list-new-req", label: "录入新需求", prefillInput: "帮我录入一个新需求：" }];
    }
    if (scene.entityType === "release") {
      return [{ key: "list-new-rel", label: "排期 / 建版本", prefillInput: "帮我规划版本排期：" }];
    }
    if (scene.entityType === "repository") {
      return [{ key: "list-new-repo", label: "注册仓库", prefillInput: "帮我注册一个代码仓库：" }];
    }
    return [{ key: "list-new-ws", label: "创建工作台", prefillInput: "帮我创建一个工作台：" }];
  }

  return [];
}
