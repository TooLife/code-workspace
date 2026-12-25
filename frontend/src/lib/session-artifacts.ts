import type { ChatActionCard, ChatMention, ChatMessage } from "../api/chat.ts";

export type SessionArtifactKind = "requirement" | "workspace" | "release";

export type SessionArtifactEntity = {
  kind: SessionArtifactKind;
  id: string;
  /** 胶囊展示文案（如 D-043 配送库销比预警 / requirement-d-039 / V1.9.25） */
  label: string;
  /** 简短状态动作说明（用于 tooltip 提示，如「已创建」「已排期」「已编排子 Agent」） */
  actionLabel: string;
  /** 点击直达对应业务详情页路由 */
  href: string;
  /** 一键带入输入框 @引用 时使用的标准结构 */
  mention: ChatMention;
  /** 最近生效顺序号（越大越新，用于倒序展示） */
  order: number;
};

type ActionUnit = {
  intent: string;
  status: string;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  result: Record<string, unknown>;
};

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function extractIdFromHref(href: string, prefix: string): string {
  if (!href.startsWith(prefix)) return "";
  return href.slice(prefix.length).split(/[/?#]/)[0]?.trim() || "";
}

function expandActionCardUnits(card: ChatActionCard): ActionUnit[] {
  if (card.intent === "task_plan" && Array.isArray(card.payload?.tasks)) {
    return (card.payload.tasks as Array<Record<string, unknown>>)
      .filter((t) => t && typeof t === "object")
      .map((t) => ({
        intent: str(t.intent),
        status: str(t.status),
        payload: asRecord(t.payload),
        preview: asRecord(t.preview),
        result: asRecord(t.result),
      }));
  }
  return [
    {
      intent: card.intent,
      status: card.status,
      payload: asRecord(card.payload),
      preview: asRecord(card.preview),
      result: asRecord(card.result),
    },
  ];
}

function formatRequirementLabel(key: string, title: string, fallbackId: string): string {
  if (key && title && !title.startsWith(key)) return `${key} ${title}`;
  return title || key || fallbackId;
}

/**
 * 从当前对话消息的动作卡片（含自主回执卡与 task_plan 子任务）中提取本会话内**仍然有效**的
 * 需求（requirement）、Workspace（workspace）、版本（release）产物列表：
 * - 严格按 `(kind, id)` 去重并演进至最新操作状态；
 * - 已取消/彻底删除的需求、已删除定义的 Workspace、已归档的版本自动移出（仅展示有效实体）；
 * - 按最近生效时间倒序排列。
 */
export function extractSessionArtifactEntities(
  messages: Array<Pick<ChatMessage, "action_cards">>,
): SessionArtifactEntity[] {
  const byKey = new Map<string, SessionArtifactEntity>();
  let seq = 0;

  const upsert = (
    kind: SessionArtifactKind,
    id: string,
    label: string,
    actionLabel: string,
    href: string,
  ) => {
    const cleanId = id.trim();
    if (!cleanId) return;
    const key = `${kind}:${cleanId}`;
    const existing = byKey.get(key);
    const cleanLabel = label.trim() || existing?.label || cleanId;
    seq += 1;
    byKey.set(key, {
      kind,
      id: cleanId,
      label: cleanLabel,
      actionLabel,
      href,
      mention: { type: kind, id: cleanId, label: cleanLabel },
      order: seq,
    });
  };

  const remove = (kind: SessionArtifactKind, id: string) => {
    const cleanId = id.trim();
    if (!cleanId) return;
    byKey.delete(`${kind}:${cleanId}`);
  };

  for (const msg of messages) {
    for (const card of msg.action_cards ?? []) {
      const units = expandActionCardUnits(card);
      for (const unit of units) {
        if (unit.status !== "succeeded" && unit.status !== "partial_failed") continue;
        const { intent, payload, preview, result } = unit;

        if (intent === "create_requirement" || intent === "update_requirement") {
          const id =
            str(result.id) ||
            str(payload.requirement_id) ||
            extractIdFromHref(str(result.href), "/requirements/");
          const reqKey = str(result.key) || str(payload.key) || str(preview.requirement_key);
          const reqTitle =
            str(result.title) || str(payload.title) || str(preview.requirement_title);
          upsert(
            "requirement",
            id,
            formatRequirementLabel(reqKey, reqTitle, id),
            intent === "create_requirement" ? "已创建" : "已更新",
            `/requirements/${encodeURIComponent(id)}`,
          );
          continue;
        }

        if (intent === "delete_requirement") {
          const id = str(result.id) || str(payload.requirement_id);
          remove("requirement", id);
          continue;
        }

        if (intent === "schedule_requirement") {
          const completedIds = Array.isArray(result.completed_requirement_ids)
            ? new Set((result.completed_requirement_ids as unknown[]).map((v) => str(v)))
            : null;
          const rawReqs = Array.isArray(payload.requirements)
            ? (payload.requirements as Array<Record<string, unknown>>)
            : [
                {
                  requirement_id: payload.requirement_id,
                  requirement_key: payload.requirement_key || preview.requirement_key,
                  requirement_title: payload.requirement_title || preview.requirement_title,
                },
              ];
          for (const item of rawReqs) {
            const reqId = str(item.requirement_id);
            if (!reqId) continue;
            if (unit.status === "partial_failed" && completedIds && !completedIds.has(reqId)) {
              continue;
            }
            const reqKey = str(item.requirement_key);
            const reqTitle = str(item.requirement_title);
            upsert(
              "requirement",
              reqId,
              formatRequirementLabel(reqKey, reqTitle, reqId),
              "已排期",
              `/requirements/${encodeURIComponent(reqId)}`,
            );
          }

          const releaseId = str(result.id) || extractIdFromHref(str(result.href), "/versions/");
          const releaseName =
            str(result.name) || str(result.release_date) || str(payload.release_date);
          if (releaseId) {
            upsert(
              "release",
              releaseId,
              releaseName || releaseId,
              "已排期",
              `/versions/${encodeURIComponent(releaseId)}`,
            );
          }
          continue;
        }

        if (intent === "create_workspace" || intent === "update_workspace") {
          const id =
            str(result.id) ||
            str(payload.workspace_id) ||
            extractIdFromHref(str(result.href), "/workspaces/");
          const slug = str(result.slug) || str(payload.slug) || str(preview.slug);
          upsert(
            "workspace",
            id,
            slug || id,
            intent === "create_workspace" ? "已创建" : "已更新",
            `/workspaces/${encodeURIComponent(id)}`,
          );
          continue;
        }

        if (intent === "dispatch_workers" || intent === "open_workspace_tool") {
          const id =
            str(result.workspace_id) ||
            str(payload.workspace_id) ||
            extractIdFromHref(str(result.href), "/workspaces/");
          const slug =
            str(result.workspace_slug) ||
            str(payload.workspace_slug) ||
            str(preview.workspace_slug);
          upsert(
            "workspace",
            id,
            slug || id,
            intent === "dispatch_workers" ? "已编排子 Agent" : "已打开工具",
            `/workspaces/${encodeURIComponent(id)}`,
          );
          continue;
        }

        if (intent === "delete_workspace") {
          const id = str(result.id) || str(payload.workspace_id);
          const defDeleted =
            result.definition_deleted === true ||
            (payload.delete_definition === true && str(result.href) === "/workspaces");
          if (defDeleted) {
            remove("workspace", id);
          }
          continue;
        }

        if (
          intent === "update_release" ||
          intent === "save_push_plan" ||
          intent === "send_notification"
        ) {
          const id =
            str(result.id) ||
            str(result.release_id) ||
            str(payload.release_id) ||
            extractIdFromHref(str(result.href), "/versions/");
          const name =
            str(result.name) ||
            str(payload.release_name) ||
            str(preview.release_name) ||
            str(result.release_date);
          if (id) {
            upsert(
              "release",
              id,
              name || id,
              intent === "update_release"
                ? "已更新"
                : intent === "save_push_plan"
                  ? "已保存推送计划"
                  : "已发通知",
              `/versions/${encodeURIComponent(id)}`,
            );
          }
          continue;
        }

        if (intent === "archive_release") {
          const id = str(result.id) || str(payload.release_id);
          remove("release", id);
          continue;
        }

        if (intent === "system_control") {
          const action = str(payload.action);
          if (action === "create_release") {
            const id = str(result.id) || extractIdFromHref(str(result.href), "/versions/");
            const name = str(result.name) || str(payload.release_date);
            if (id) {
              upsert("release", id, name || id, "已创建", `/versions/${encodeURIComponent(id)}`);
            }
          } else if (action === "restore_archive") {
            const entityType = str(payload.entity_type);
            const id = str(payload.entity_id) || str(result.id);
            const label = str(result.label) || str(preview.target_label) || id;
            if (entityType === "requirement" && id) {
              upsert("requirement", id, label, "已恢复", `/requirements/${encodeURIComponent(id)}`);
            } else if (entityType === "workspace" && id) {
              upsert("workspace", id, label, "已恢复", `/workspaces/${encodeURIComponent(id)}`);
            } else if (entityType === "release" && id) {
              upsert("release", id, label, "已恢复", `/versions/${encodeURIComponent(id)}`);
            }
          } else if (
            action === "materialize_workspace" ||
            action === "sync_workspace" ||
            action === "register_workspace_branch"
          ) {
            const id =
              str(payload.workspace_id) || extractIdFromHref(str(result.href), "/workspaces/");
            const slug = str(result.slug) || str(preview.workspace_slug) || id;
            if (id) {
              upsert("workspace", id, slug, "已同步", `/workspaces/${encodeURIComponent(id)}`);
            }
          } else if (
            action === "manage_requirement_acceptance" ||
            action === "start_predev_analysis"
          ) {
            const id =
              str(payload.requirement_id) || extractIdFromHref(str(result.href), "/requirements/");
            const label = str(preview.requirement_label) || str(result.key) || id;
            if (id) {
              upsert("requirement", id, label, "已更新", `/requirements/${encodeURIComponent(id)}`);
            }
          }
        }
      }
    }
  }

  return [...byKey.values()].sort((a, b) => b.order - a.order);
}
