import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";
import { emptyState, writeState } from "../../client/state.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function commit(cwd: string, file: string, text: string, message: string) {
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@localhost");
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", message);
}

test("版本审查在客户端执行，并把结论写入持久化接口", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-audit-route-"));
  const bare = path.join(parent, "origin.git");
  const seed = path.join(parent, "seed");
  const local = path.join(parent, "local");
  git(parent, "init", "--bare", "-b", "production", bare);
  git(parent, "clone", bare, seed);
  commit(seed, "README.md", "base\n", "base");
  git(seed, "branch", "staging");
  git(seed, "checkout", "-b", "feature");
  commit(seed, "feature.txt", "feature\n", "feature");
  git(seed, "push", "origin", "production", "staging", "feature");
  git(parent, "clone", bare, local);
  const home = path.join(parent, "home");
  const state = emptyState();
  state.repositoryPaths["repo-1"] = local;
  writeState(state, home);
  const saved: Array<{ result?: string; release_id?: string; summary?: string }> = [];
  const api = http.createServer((request, response) => {
    const url = request.url || "";
    if (request.method === "POST" && url === "/api/reviews") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          result?: string;
          release_id?: string;
          summary?: string;
        };
        saved.push(body);
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "review-1", ...body }));
      });
      return;
    }
    const payload = url.startsWith("/api/releases/")
      ? {
          id: "rel-1",
          name: "V1",
          archived_at: null,
          requirement_ids: ["req"],
        }
      : url.startsWith("/api/requirements")
        ? { items: [{ id: "req", key: "R1" }] }
        : url.startsWith("/api/workspaces")
          ? {
              items: [
                {
                  id: "ws-1",
                  requirement_id: "req",
                  archived_at: null,
                  repositories: [{ repository_id: "repo-1", branch: "feature" }],
                },
              ],
            }
          : url.startsWith("/api/repositories")
            ? {
                items: [
                  {
                    id: "repo-1",
                    alias: "demo",
                    remote_url: bare,
                    review_enabled: true,
                    commit_compare_branch: "production",
                  },
                ],
              }
            : { items: [] };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("测试接口没有监听端口");
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:" + address.port,
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const response = await fetch(origin + "/local/releases/rel-1/audit", { method: "POST" });
    const body = (await response.json()) as { result?: string; message?: string };
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(["PASS", "WARN", "BLOCKED"].includes(body.result || ""), body.result);
    assert.equal(saved[0]?.release_id, "rel-1");
    assert.equal(saved[0]?.result, body.result);
    assert.match(String(saved[0]?.summary), /【版本审查】V1/);
    assert.match(String(saved[0]?.summary), /demo：/);
  } finally {
    await client.close();
    api.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
