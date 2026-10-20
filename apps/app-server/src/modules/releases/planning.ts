import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";

type Row = {
  id: string;
  name: string;
  release_date: string | null;
  schedule_order: number;
  published_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  notes_md: string;
};
export type PlanInput = {
  operation: "create" | "edit" | "split" | "baseline" | "publish" | "schedule";
  requirementId?: string;
  expectedVersionId?: string | null;
  id?: string;
  targetVersionId?: string;
  releaseDate?: string | null;
  scheduleOrder?: number;
  notesMd?: string;
  requirementIds?: string[];
  baseline?: string;
  token?: string;
};
const stamp = () => new Date().toISOString();
export function versionParts(value: string): number[] {
  const match = /^V?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/i.exec(value);
  if (!match) throw new Error("版本号格式应为 V1.9.12");
  const parts = match.slice(1).map(Number);
  if (parts.some((n) => !Number.isSafeInteger(n)) || parts[2] > 99)
    throw new Error("版本号末段须在 0 到 99 之间");
  return parts;
}
const compare = (a: string, b: string) => {
  const x = versionParts(a),
    y = versionParts(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
const next = (name: string) => {
  const [a, b, c] = versionParts(name);
  if (!Number.isSafeInteger(b + (c === 99 ? 1 : 0))) throw new Error("版本号超出范围");
  return `V${a}.${b + (c === 99 ? 1 : 0)}.${c === 99 ? 0 : c + 1}`;
};
export function releaseDate(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    throw new Error("请选择有效的发布日期");
  return value;
}
export const releaseRows = (db: WorkbenchDatabase) =>
  db
    .prepare(
      "SELECT * FROM versions ORDER BY release_date IS NULL,release_date,schedule_order,created_at,id",
    )
    .all() as Row[];
export function numbering(db: WorkbenchDatabase) {
  const { baseline } = db.prepare("SELECT baseline FROM release_numbering WHERE id=1").get() as {
    baseline: string;
  };
  const published = releaseRows(db).filter((v) => v.published_at);
  const latest = published.reduce((n, v) => (compare(v.name, n) > 0 ? v.name : n), baseline);
  return { baseline, latest, publishedCount: published.length };
}
export function renumber(db: WorkbenchDatabase) {
  const rows = releaseRows(db),
    changes: Array<{ id: string; from: string; to: string; releaseDate: string | null }> = [];
  let current = numbering(db).latest;
  const reserved = new Set(rows.filter((v) => v.published_at || v.archived_at).map((v) => v.name));
  for (const row of rows.filter((v) => !v.published_at && !v.archived_at)) {
    let name = `待定批次 · ${row.id}`;
    if (row.release_date) {
      current = next(current);
      while (reserved.has(current)) current = next(current);
      name = current;
    }
    if (row.name !== name)
      changes.push({
        id: row.id,
        from: row.name.startsWith("pending:") ? "新批次" : row.name,
        to: name,
        releaseDate: row.release_date,
      });
  }
  for (const c of changes)
    db.prepare("UPDATE versions SET name=? WHERE id=?").run("pending:" + randomUUID(), c.id);
  for (const c of changes)
    db.prepare("UPDATE versions SET name=?,updated_at=? WHERE id=?").run(c.to, stamp(), c.id);
  return changes;
}
function idle(db: WorkbenchDatabase) {
  if (
    db
      .prepare(
        "SELECT id FROM jobs WHERE kind='version.audit' AND state IN ('pending','running') LIMIT 1",
      )
      .get()
  )
    throw new Error("有版本正在审查，请完成后再调整发布计划");
}
function mutable(db: WorkbenchDatabase, id?: string) {
  const row = releaseRows(db).find((v) => v.id === id);
  if (!row || row.archived_at || row.published_at) throw new Error("请选择未发布、未归档的批次");
  return row;
}
function assertDateFree(db: WorkbenchDatabase, date: string | null, exceptId = "") {
  if (
    date &&
    db.prepare("SELECT id FROM versions WHERE release_date=? AND id<>? LIMIT 1").get(date, exceptId)
  )
    throw new Error("该日期已有版本，请将需求安排到已有版本，或选择其他日期");
}
function assertNotBeforePublished(db: WorkbenchDatabase, date: string | null) {
  const row = db
    .prepare("SELECT MAX(release_date) AS date FROM versions WHERE published_at IS NOT NULL")
    .get() as { date: string | null };
  if (date && row.date && date < row.date) throw new Error("发布日期不能早于最近已发布批次");
}
function appendNotes(existing: string, incoming: string) {
  const current = existing.trim(),
    next = incoming.trim();
  if (!next || current === next) return existing;
  if (!current) return incoming;
  return existing.replace(/\s+$/, "") + "\n\n" + next;
}
function mergeVersionIntoDate(db: WorkbenchDatabase, source: Row, destination: Row, notes: string) {
  const dest = mutable(db, destination.id);
  if (dest.id === source.id) throw new Error("请选择其他目标版本");
  const reqs = db
    .prepare(
      "SELECT requirement_id AS id FROM version_requirements WHERE version_id=? ORDER BY sort_order,requirement_id",
    )
    .all(source.id) as { id: string }[];
  const offset = (
    db
      .prepare(
        "SELECT COALESCE(MAX(sort_order),-1)+1 AS value FROM version_requirements WHERE version_id=?",
      )
      .get(dest.id) as { value: number }
  ).value;
  reqs.forEach((req, index) =>
    db
      .prepare(
        "UPDATE version_requirements SET version_id=?,sort_order=? WHERE version_id=? AND requirement_id=?",
      )
      .run(dest.id, offset + index, source.id, req.id),
  );
  db.prepare("UPDATE versions SET notes_md=?,updated_at=? WHERE id=?").run(
    appendNotes(dest.notes_md, notes),
    stamp(),
    dest.id,
  );
  if (db.prepare("SELECT id FROM audit_runs WHERE version_id=? LIMIT 1").get(dest.id))
    db.prepare(
      "INSERT INTO audit_runs(id,version_id,result,report_md,snapshot_json,created_at) VALUES (?,?,?,?,?,?)",
    ).run(
      randomUUID(),
      dest.id,
      "STALE",
      "需求所属版本已调整，请重新执行审查。",
      JSON.stringify({ from: source.id, to: dest.id, merged: true }),
      stamp(),
    );
  db.prepare("DELETE FROM versions WHERE id=?").run(source.id);
  return { requirementCount: reqs.length, fromId: source.id, fromName: source.name, toId: dest.id };
}
export function createBatch(
  db: WorkbenchDatabase,
  body: { releaseDate?: string | null; scheduleOrder?: number; notesMd?: string },
  id: string = randomUUID(),
) {
  const date = releaseDate(body.releaseDate);
  assertDateFree(db, date);
  assertNotBeforePublished(db, date);
  const order = 0;
  if (!Number.isSafeInteger(order) || order < 0) throw new Error("同日顺序须为非负整数");
  if (body.notesMd !== undefined && typeof body.notesMd !== "string")
    throw new Error("说明格式无效");
  const time = stamp();
  db.prepare(
    "INSERT INTO versions(id,name,notes_md,created_at,updated_at,release_date,schedule_order) VALUES (?,?,?,?,?,?,?)",
  ).run(id, "pending:" + id, body.notesMd || "", time, time, date, order);
  return id;
}
function mutate(db: WorkbenchDatabase, body: PlanInput, newId: string) {
  idle(db);
  let id = body.id;
  let merged:
    { requirementCount: number; fromId: string; fromName: string; toId: string } | undefined;
  if (body.operation === "baseline") {
    const value = "V" + versionParts(body.baseline || "").join(".");
    if (numbering(db).publishedCount)
      throw new Error("已有发布记录，基准已锁定；最近版本由发布记录自动推进");
    db.prepare("UPDATE release_numbering SET baseline=? WHERE id=1").run(value);
  } else if (body.operation === "create" || body.operation === "split") {
    if (body.operation === "split") mutable(db, id);
    const ids = body.requirementIds || [];
    if (
      !Array.isArray(ids) ||
      new Set(ids).size !== ids.length ||
      ids.some((v) => typeof v !== "string")
    )
      throw new Error("需求清单无效");
    const source =
      body.operation === "split"
        ? (db
            .prepare("SELECT requirement_id AS id FROM version_requirements WHERE version_id=?")
            .all(id) as { id: string }[])
        : [];
    if (
      body.operation === "split" &&
      (!ids.length || ids.some((v) => !source.some((r) => r.id === v)))
    )
      throw new Error("请选择当前版本内需要调整排期的需求");
    if (
      body.operation === "create" &&
      ids.some(
        (v) =>
          !db.prepare("SELECT id FROM requirements WHERE id=?").get(v) ||
          db
            .prepare("SELECT requirement_id FROM version_requirements WHERE requirement_id=?")
            .get(v),
      )
    )
      throw new Error("需求不存在或已安排，请刷新重试");
    let target: string;
    const targetDate = releaseDate(body.releaseDate);
    if (body.operation === "split" && !targetDate) throw new Error("请选择计划发布日期");
    const datedTarget =
      body.operation === "split"
        ? releaseRows(db).find((v) => v.release_date === targetDate)
        : undefined;
    if (datedTarget) {
      const destination = mutable(db, datedTarget.id);
      if (destination.id === id) throw new Error("请选择其他目标版本");
      target = destination.id;
    } else target = createBatch(db, body, newId);
    const offset = (
      db
        .prepare(
          "SELECT COALESCE(MAX(sort_order),-1)+1 AS value FROM version_requirements WHERE version_id=?",
        )
        .get(target) as { value: number }
    ).value;
    ids.forEach((req, index) => {
      if (body.operation === "split")
        db.prepare(
          "UPDATE version_requirements SET version_id=?,sort_order=? WHERE version_id=? AND requirement_id=?",
        ).run(target, offset + index, id, req);
      else
        db.prepare(
          "INSERT INTO version_requirements(version_id,requirement_id,sort_order) VALUES (?,?,?)",
        ).run(target, req, index);
    });
    db.prepare("UPDATE versions SET updated_at=? WHERE id=?").run(stamp(), target);
    if (id) db.prepare("UPDATE versions SET updated_at=? WHERE id=?").run(stamp(), id);
    id = target;
  } else if (body.operation === "schedule") {
    const requirementId = body.requirementId;
    if (
      typeof requirementId !== "string" ||
      !db.prepare("SELECT id FROM requirements WHERE id=?").get(requirementId)
    )
      throw new Error("需求不存在");
    const current = db
      .prepare("SELECT version_id AS id FROM version_requirements WHERE requirement_id=?")
      .get(requirementId) as { id: string } | undefined;
    if (body.expectedVersionId !== (current?.id || null))
      throw new Error("需求排期已变化，请刷新后重试");
    if (current) mutable(db, current.id);
    const date = releaseDate(body.releaseDate);
    if (!date) throw new Error("请选择计划发布日期");
    const existing = releaseRows(db).find((v) => v.release_date === date);
    const target = existing
      ? mutable(db, existing.id).id
      : createBatch(db, { releaseDate: date }, newId);
    if (target === current?.id) throw new Error("该日期就是当前排期，请选择其他日期");
    const offset = (
      db
        .prepare(
          "SELECT COALESCE(MAX(sort_order),-1)+1 AS value FROM version_requirements WHERE version_id=?",
        )
        .get(target) as { value: number }
    ).value;
    db.prepare("DELETE FROM version_requirements WHERE requirement_id=?").run(requirementId);
    db.prepare(
      "INSERT INTO version_requirements(version_id,requirement_id,sort_order) VALUES (?,?,?)",
    ).run(target, requirementId, offset);
    for (const changedId of [current?.id, target].filter(Boolean))
      db.prepare("UPDATE versions SET updated_at=? WHERE id=?").run(stamp(), changedId);
    id = target;
  } else if (body.operation === "edit") {
    const row = mutable(db, id),
      date = body.releaseDate === undefined ? row.release_date : releaseDate(body.releaseDate);
    assertNotBeforePublished(db, date);
    const order = 0;
    if (!Number.isSafeInteger(order) || order < 0) throw new Error("同日顺序须为非负整数");
    if (body.notesMd !== undefined && typeof body.notesMd !== "string")
      throw new Error("说明格式无效");
    const notes = body.notesMd ?? row.notes_md,
      occupant = date
        ? releaseRows(db).find((v) => v.release_date === date && v.id !== row.id)
        : undefined;
    if (occupant) {
      merged = mergeVersionIntoDate(db, row, occupant, notes);
      id = merged.toId;
    } else
      db.prepare(
        "UPDATE versions SET release_date=?,schedule_order=?,notes_md=?,updated_at=? WHERE id=?",
      ).run(date, order, notes, stamp(), id);
  } else if (body.operation === "publish") {
    const row = mutable(db, id);
    if (!row.release_date) throw new Error("请先确定发布日期");
    const first = releaseRows(db).find((v) => !v.published_at && !v.archived_at && v.release_date);
    if (first?.id !== id) throw new Error("请按排期顺序确认发布，避免跳号");
    db.prepare("UPDATE versions SET published_at=?,archived_at=?,updated_at=? WHERE id=?").run(
      stamp(),
      stamp(),
      stamp(),
      id,
    );
  } else throw new Error("未知计划操作");
  const changes = renumber(db),
    row = releaseRows(db).find((v) => v.id === id);
  return {
    id,
    name: row?.name,
    releaseDate: row?.release_date,
    changes,
    merged: merged && { ...merged, toName: row?.name || merged.toId },
    ...numbering(db),
  };
}
function fingerprint(db: WorkbenchDatabase, body: PlanInput) {
  const { token, ...input } = body;
  return createHash("sha256")
    .update(
      JSON.stringify({
        input,
        versions: releaseRows(db),
        config: numbering(db),
        bindings: db
          .prepare(
            "SELECT * FROM version_requirements ORDER BY version_id,sort_order,requirement_id",
          )
          .all(),
      }),
    )
    .digest("hex");
}
export function previewPlan(db: WorkbenchDatabase, body: PlanInput) {
  const token = fingerprint(db, body),
    id = "batch-" + token.slice(0, 24);
  let result: any;
  const rollback = {};
  try {
    db.transaction(() => {
      result = mutate(db, body, id);
      throw rollback;
    })();
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return { ...result, token };
}
export function applyPlan(db: WorkbenchDatabase, body: PlanInput) {
  return db.transaction(() => {
    if (!body.token || body.token !== fingerprint(db, body))
      throw new Error("排期已变化，请重新预览后确认");
    return mutate(db, body, "batch-" + body.token.slice(0, 24));
  })();
}
export function registerReleasePlanning(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/release-plans/date-preview", async (request, reply) => {
    try {
      const db = contexts.forWrite().db,
        query = request.query as { date?: string; sourceId?: string },
        date = releaseDate(query.date);
      if (!date) throw new Error("请选择计划发布日期");
      const existing = releaseRows(db).find((v) => v.release_date === date);
      if (existing) {
        mutable(db, existing.id);
        if (existing.id === query.sourceId) throw new Error("该日期就是当前版本，请选择其他日期");
        return { kind: "existing", id: existing.id, name: existing.name, releaseDate: date };
      }
      const draft = previewPlan(db, { operation: "create", releaseDate: date });
      return { kind: "new", name: draft.name, releaseDate: date };
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : "无法计算目标版本" });
    }
  });
  app.get("/api/settings/version-numbering", async () => numbering(contexts.current().db));
  for (const action of ["preview", "apply"] as const)
    app.post("/api/release-plans/" + action, async (request, reply) => {
      try {
        const db = contexts.forWrite().db,
          body = request.body as PlanInput;
        return action === "preview" ? previewPlan(db, body) : applyPlan(db, body);
      } catch (error) {
        return reply
          .code(409)
          .send({ error: error instanceof Error ? error.message : "排期调整失败" });
      }
    });
}
