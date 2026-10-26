import type { FastifyInstance } from "fastify";
import path from "node:path";
import {
  auditLocalVersion,
  type ReviewInput,
} from "../../../packages/runtime/src/reviews/audit.ts";
import { LocalJobs } from "./jobs.ts";
import { requestGrant } from "./routes.ts";
import { StateStore, scopeKey } from "./state.ts";

export function registerReviewRoute(app: FastifyInstance, store: StateStore, jobs: LocalJobs) {
  app.post("/v1/reviews", async (request) => {
    const grant = requestGrant(request);
    const body = request.body as {
      id: string;
      snapshot: ReviewInput;
      inputHash: string;
      production?: string;
      staging?: string;
    };
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(body.id) || !body.snapshot?.mounts?.length)
      throw new Error("审查输入无效");
    const snapshot = structuredClone(body.snapshot);
    for (const mount of snapshot.mounts)
      mount.canonical_path =
        store.state.repositories[scopeKey(grant.workbenchId, grant.userId, mount.repository_id)] ||
        "";
    jobs.activity(
      {
        id: body.id,
        workbenchId: grant.workbenchId,
        userId: grant.userId,
        state: "queued",
        input: {
          versionId: snapshot.version.id,
          slug: snapshot.version.name,
          snapshot: body.snapshot,
          inputHash: body.inputHash,
        },
        logs: [],
      },
      (log) =>
        auditLocalVersion(
          snapshot,
          path.join(store.directory, "reviews", body.id),
          body.id,
          body.inputHash,
          body,
          log,
        ),
    );
    return { jobId: "local:" + body.id };
  });
}
