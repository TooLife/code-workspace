import type { FastifyInstance } from "fastify";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { getConfig, setConfig } from "../../infrastructure/config-store.ts";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import {
  credentialStorage,
  readSecret,
  writeSecret,
  type StoredNotifications,
} from "../../infrastructure/credential-store.ts";
import { releaseSnapshot, snapshotHash } from "../reviews/integrity.ts";
import { inclusionLabel, uncoveredRequirementLines } from "../reviews/report-format.ts";
import { renderPushPlan } from "@code-workspace/core";
import { pushPlanDraft } from "../releases/push-plan.ts";
type Channel = { platform: "wecom" | "feishu"; webhook: string; secret: string };
function valid(c: Channel) {
  const u = new URL(c.webhook);
  if (u.protocol !== "https:" || u.username || u.password || u.hash || u.port)
    throw new Error("Webhook 地址无效");
  if (
    c.platform === "wecom"
      ? u.hostname !== "qyapi.weixin.qq.com" ||
        u.pathname !== "/cgi-bin/webhook/send" ||
        !u.searchParams.get("key")
      : c.platform !== "feishu" ||
        u.hostname !== "open.feishu.cn" ||
        !/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+$/.test(u.pathname) ||
        u.search
  )
    throw new Error("请填写对应平台的官方群机器人 Webhook 地址");
}
async function deliver(c: Channel, content: string): Promise<{ state: string; message: string }> {
  valid(c);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const payload =
    c.platform === "wecom"
      ? { msgtype: "text", text: { content } }
      : {
          msg_type: "text",
          content: { text: content },
          ...(c.secret
            ? {
                timestamp,
                sign: createHmac("sha256", timestamp + "\n" + c.secret)
                  .update("")
                  .digest("base64"),
              }
            : {}),
        };
  try {
    const response = await fetch(c.webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return { state: "failed", message: "平台返回 HTTP " + response.status };
    const result = (await response.json()) as {
      errcode?: number;
      code?: number;
      StatusCode?: number;
    };
    const code = c.platform === "wecom" ? result.errcode : (result.code ?? result.StatusCode);
    return code === 0
      ? { state: "sent", message: "平台已接收" }
      : { state: "failed", message: "平台未确认成功，请检查机器人安全配置" };
  } catch {
    return { state: "unknown", message: "发送结果未知，请先查看群消息，不要直接重复发送" };
  }
}
export function registerNotifications(app: FastifyInstance, contexts: WorkbenchContextManager) {
  // Group robots belong to the workbench, not one account: the same chat receives every
  // notification, so a second account must not start from an empty configuration.
  const stored = () => getConfig<StoredNotifications>(contexts.current().db, "notifications") || {};
  const load = () =>
    Object.fromEntries(
      Object.entries(stored()).map(([key, c]) => [
        key,
        {
          platform: c.platform,
          webhook: readSecret(c.webhookRef),
          secret: readSecret(c.secretRef),
        },
      ]),
    ) as Record<string, Channel>;
  // The webhook is returned in full so the settings page can show and edit it directly.
  const publicConfig = () =>
    Object.fromEntries(
      Object.entries(stored()).map(([key, c]) => [
        key,
        {
          platform: c.platform,
          webhook: readSecret(c.webhookRef),
          secret: readSecret(c.secretRef),
          configured: Boolean(c.webhookRef),
          hasSecret: Boolean(c.secretRef),
          credentialStorage: credentialStorage(),
        },
      ]),
    );
  const save = (value: StoredNotifications) => {
    setConfig(contexts.forWrite().db, "notifications", value);
  };
  const ensure = () => {
    const { db } = contexts.forWrite();
    db.exec(
      "CREATE TABLE IF NOT EXISTS notification_deliveries (id TEXT PRIMARY KEY, report_id TEXT, purpose TEXT NOT NULL, fingerprint TEXT NOT NULL, content TEXT NOT NULL, state TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL)",
    );
    return db;
  };
  app.get("/api/settings/notifications", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return publicConfig();
  });
  app.patch("/api/settings/notifications/:purpose", async (request, reply) => {
    try {
      const { purpose } = request.params as { purpose: string };
      if (!["review", "plan"].includes(purpose)) throw new Error("功能无效");
      const body = request.body as Partial<Channel> & { clear?: boolean };
      const all = load(),
        old = all[purpose] || {
          platform: (body.platform || "wecom") as Channel["platform"],
          webhook: "",
          secret: "",
        };
      if (!body || !["wecom", "feishu"].includes(body.platform || ""))
        throw new Error("请选择平台");
      if (
        (body.webhook !== undefined && typeof body.webhook !== "string") ||
        (body.secret !== undefined && typeof body.secret !== "string")
      )
        throw new Error("配置格式无效");
      if (body.platform !== old.platform && !body.webhook?.trim() && !body.clear)
        throw new Error("切换平台请填写新的 Webhook");
      const next: Channel = {
        platform: body.platform!,
        webhook: body.clear ? "" : body.webhook?.trim() || old.webhook,
        secret: body.clear
          ? ""
          : body.webhook?.trim()
            ? body.secret?.trim() || ""
            : body.secret?.trim() || old.secret,
      };
      if (next.webhook) valid(next);
      all[purpose] = next;
      const config = stored(),
        previous = config[purpose] || { platform: next.platform };
      config[purpose] = {
        platform: next.platform,
        webhookRef:
          next.webhook === old?.webhook
            ? previous.webhookRef
            : next.webhook
              ? writeSecret(next.webhook)
              : "",
        secretRef:
          next.secret === old?.secret
            ? previous.secretRef
            : next.secret
              ? writeSecret(next.secret)
              : "",
      };
      save(config);
      return publicConfig();
    } catch (error) {
      return reply.code(400).send({
        error:
          "保存失败：" + (error instanceof Error ? error.message : "请检查平台与官方 Webhook 地址"),
      });
    }
  });
  app.post("/api/settings/notifications/:purpose/test", async (request, reply) => {
    const { purpose } = request.params as { purpose: string };
    if (!["review", "plan"].includes(purpose)) return reply.code(400).send({ error: "功能无效" });
    const c = load()[purpose];
    if (!c?.webhook) return reply.code(400).send({ error: "请先保存 Webhook" });
    const db = ensure(),
      id = randomUUID(),
      content =
        "Code Workspace：" +
        (purpose === "review" ? "版本审查" : "版本计划") +
        "通知测试，请忽略。";
    db.prepare("INSERT INTO notification_deliveries VALUES (?,NULL,?,?,?,?,?,?)").run(
      id,
      purpose,
      "test-" + id,
      content,
      "pending",
      "正在发送",
      new Date().toISOString(),
    );
    const result = await deliver(c, content);
    db.prepare("UPDATE notification_deliveries SET state=?,message=? WHERE id=?").run(
      result.state,
      result.message,
      id,
    );
    return result;
  });
  /**
   * The stored plan is what gets announced; the dialog may have unsaved edits, so the caller
   * sends the text it wants and this only builds the token and reminder text to check first.
   */
  function pushPlanPreview(db: WorkbenchDatabase, versionId: string, channel?: Channel) {
    if (!channel?.webhook) throw new Error("请先配置版本计划 Webhook");
    const plan = pushPlanDraft(db, versionId);
    if (!plan) throw new Error("版本不存在");
    const content = renderPushPlan(plan as Parameters<typeof renderPushPlan>[0]);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ id: versionId, content, channel }))
      .digest("hex");
    const previous = ensure()
      .prepare(
        "SELECT state FROM notification_deliveries WHERE fingerprint=? AND purpose='plan' ORDER BY created_at DESC LIMIT 1",
      )
      .get(fingerprint) as { state: string } | undefined;
    return {
      content,
      token: fingerprint,
      previous: previous?.state || null,
      platform: channel.platform,
    };
  }
  function preview(id: string) {
    const db = ensure();
    const run = db.prepare("SELECT * FROM audit_runs WHERE id=?").get(id) as any;
    if (!run) throw new Error("报告不存在");
    const snapshot = JSON.parse(run.snapshot_json);
    if (snapshot.type !== "release-integrity") throw new Error("请先生成发布完整性报告");
    const c = load().review;
    if (!c?.webhook) throw new Error("请先配置版本审查 Webhook");
    const current = releaseSnapshot(db, run.version_id);
    const stale = snapshotHash(snapshot.input) !== snapshotHash(current);
    if ((snapshot.formatVersion || 1) < 4)
      throw new Error("此报告使用旧审查口径，请重新审查后发送分支清单");
    const rows = snapshot.results as any[];
    const timeParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(run.created_at));
    const part = (name: string) => timeParts.find((p) => p.type === name)?.value || "";
    const reviewTime =
      part("year") +
      "-" +
      part("month") +
      "-" +
      part("day") +
      " " +
      part("hour") +
      ":" +
      part("minute") +
      ":" +
      part("second");
    const passed =
      run.result === "PASS" &&
      !stale &&
      !(snapshot.uncoveredRequirements || []).length &&
      rows.every((r) => r.status === "PASS" && !(r.nonVersionEntries || []).length);
    const content = [
      "【版本审查】" + (current.version?.name || snapshot.version.name),
      "发布日期：" + (current.version?.release_date || "待定"),
      "审查时间：" + reviewTime,
      "结果：" + (passed ? "审查通过" : "审查不通过"),
      ...uncoveredRequirementLines(snapshot.uncoveredRequirements),
      ...rows.flatMap((r) => {
        const outside = r.nonVersionEntries || [];
        return [
          "",
          r.alias,
          ...(r.status === "CONFLICT" ? ["staging 合入 production 存在冲突"] : []),
          "版本内分支：",
          ...r.branches.map(
            (branch: any) =>
              "- " + branch.name + "：" + inclusionLabel(branch, r.status === "ERROR"),
          ),
          ...(!r.branches.length ? ["- 未获取清单"] : []),
          ...(outside.length
            ? [
                "staging 多出的非版本内分支：",
                ...outside.map(
                  (entry: any) =>
                    "- " +
                    (entry.name || entry.sha) +
                    "：" +
                    (entry.kind === "branch" ? "本次引入，未在版本清单" : entry.reason),
                ),
              ]
            : []),
        ];
      }),
    ].join("\n");
    if (Buffer.byteLength(content) > 3800) throw new Error("通知摘要过长");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ id, content, c }))
      .digest("hex");
    const previous = db
      .prepare(
        "SELECT state FROM notification_deliveries WHERE fingerprint=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(fingerprint) as { state: string } | undefined;
    return {
      content,
      stale,
      token: fingerprint,
      previous: previous?.state || null,
      platform: c.platform,
    };
  }
  app.get("/api/audit-reports/:id/notification-preview", async (request, reply) => {
    try {
      return preview((request.params as { id: string }).id);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "无法预览" });
    }
  });
  app.post("/api/audit-reports/:id/notify", async (request, reply) => {
    const { id } = request.params as { id: string },
      body = request.body as { token?: string; confirmRepeat?: boolean; confirmStale?: boolean };
    try {
      const draft = preview(id);
      if (body?.token !== draft.token) throw new Error("报告或配置变化，请重新预览");
      if (draft.stale && !body.confirmStale) throw new Error("请明确确认发送过期报告");
      if (draft.previous === "pending")
        throw new Error("上次发送仍在处理中或中断，不能重复发送，请先核对群消息");
      if (draft.previous && draft.previous !== "failed" && !body.confirmRepeat)
        throw new Error("已发送或结果未知，请确认重复发送");
      const db = ensure(),
        deliveryId = randomUUID();
      db.prepare("INSERT INTO notification_deliveries VALUES (?,?,?,?,?,?,?,?)").run(
        deliveryId,
        id,
        "review",
        draft.token,
        draft.content,
        "pending",
        "正在发送",
        new Date().toISOString(),
      );
      const result = await deliver(load().review, draft.content);
      db.prepare("UPDATE notification_deliveries SET state=?,message=? WHERE id=?").run(
        result.state,
        result.message,
        deliveryId,
      );
      return result;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "发送失败" });
    }
  });
  app.get("/api/versions/:id/push-plan/notification-preview", async (request, reply) => {
    try {
      return pushPlanPreview(
        contexts.current().db,
        (request.params as { id: string }).id,
        load().plan,
      );
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "无法预览" });
    }
  });
  app.post("/api/versions/:id/push-plan/notify", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      token?: string;
      content?: string;
      confirmRepeat?: boolean;
    };
    try {
      const channel = load().plan;
      const draft = pushPlanPreview(contexts.current().db, id, channel);
      if (!body.content?.trim()) throw new Error("推送计划为空，请先生成或填写");
      // The token covers the stored draft, not the review-only edits made in the dialog, so the
      // caller sends its final text and the preview is only there to be checked first.
      if (body.token !== draft.token && body.content !== draft.content)
        throw new Error("推送计划已变化，请重新预览");
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({ id, content: body.content, channel }))
        .digest("hex");
      const previous = ensure()
        .prepare(
          "SELECT state FROM notification_deliveries WHERE fingerprint=? AND purpose='plan' ORDER BY created_at DESC LIMIT 1",
        )
        .get(fingerprint) as { state: string } | undefined;
      if (previous?.state === "pending")
        throw new Error("上次发送仍在处理中或中断，不能重复发送，请先核对群消息");
      if (previous && previous.state !== "failed" && !body.confirmRepeat)
        throw new Error("已发送或结果未知，请确认重复发送");
      const db = ensure(),
        deliveryId = randomUUID();
      db.prepare("INSERT INTO notification_deliveries VALUES (?,?,?,?,?,?,?,?)").run(
        deliveryId,
        id,
        "plan",
        fingerprint,
        body.content,
        "pending",
        "正在发送",
        new Date().toISOString(),
      );
      const result = await deliver(channel, body.content);
      db.prepare("UPDATE notification_deliveries SET state=?,message=? WHERE id=?").run(
        result.state,
        result.message,
        deliveryId,
      );
      return result;
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "发送失败" });
    }
  });
  app.get("/api/versions/:id/push-plan/deliveries", async (request) =>
    ensure()
      .prepare(
        "SELECT id,state,message,created_at AS createdAt,content FROM notification_deliveries WHERE report_id=? AND purpose='plan' ORDER BY created_at DESC",
      )
      .all((request.params as { id: string }).id),
  );
  app.get("/api/audit-reports/:id/deliveries", async (request) =>
    ensure()
      .prepare(
        "SELECT id,state,message,created_at AS createdAt,content FROM notification_deliveries WHERE report_id=? ORDER BY created_at DESC",
      )
      .all((request.params as { id: string }).id),
  );
}
