import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildClient } from "../../client/server.ts";

const exec = promisify(execFile);

test("客户端在本机创建 worktree，后端只收下不含用户的回执", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-materialize-"));
  const source = path.join(root, "source");
  const parent = path.join(root, "parent");
  const home = path.join(root, "home");
  fs.mkdirSync(source);
  fs.mkdirSync(parent);
  const repositoryId = "repo1";
  const workspaceId = "ws1";
  const receipts: Array<{ state?: string; directory?: string; user?: string }> = [];
  await exec("git", ["init", "-b", "main", source]);
  await exec("git", ["-C", source, "config", "user.email", "t@example.com"]);
  await exec("git", ["-C", source, "config", "user.name", "t"]);
  fs.writeFileSync(path.join(source, "README"), "hi\n");
  await exec("git", ["-C", source, "add", "README"]);
  await exec("git", ["-C", source, "commit", "-m", "init"]);

  const api = http.createServer((request, response) => {
    const url = request.url || "";
    if (request.method === "GET" && url === "/api/workspaces/" + workspaceId) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          slug: "goalwt",
          description: "d",
          repositories: [
            {
              repository_id: repositoryId,
              branch: "feature-goal",
              from_ref: "main",
              mode: "worktree",
            },
          ],
        }),
      );
      return;
    }
    if (request.method === "POST" && url.endsWith("/mount-receipts")) {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          state?: string;
          directory?: string;
          user?: string;
        };
        receipts.push(body);
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ state: body.state, directory: body.directory }));
      });
      return;
    }
    response.writeHead(500);
    response.end("unexpected " + request.method + " " + url);
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("测试端口无效");
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:" + address.port,
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const settings = await fetch(origin + "/local/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root: parent }),
    });
    assert.equal(settings.status, 200);
    const linked = await fetch(origin + "/local/repositories/" + repositoryId + "/path", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: source }),
    });
    assert.equal(linked.status, 200);
    const created = await fetch(origin + "/local/workspaces/" + workspaceId + "/materialize", {
      method: "POST",
    });
    const payload = await created.json();
    assert.equal(created.status, 200, JSON.stringify(payload));
    const body = payload as { path: string };
    const checkout = path.join(body.path, repositoryId);
    const branch = await exec("git", ["-C", checkout, "branch", "--show-current"]);
    assert.equal(branch.stdout.trim(), "feature-goal");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].state, "ready");
    assert.equal(receipts[0].directory, body.path);
    assert.equal(receipts[0].user, undefined);
    const held = await fetch(origin + "/local/workspaces/" + workspaceId + "/remove", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ discardChanges: false }),
    });
    const heldBody = (await held.json()) as { requiresConfirmation?: boolean };
    assert.equal(held.status, 200, JSON.stringify(heldBody));
    assert.equal(heldBody.requiresConfirmation, true);
    assert.equal(fs.existsSync(body.path), true);
    assert.equal(receipts.length, 1);
    const removed = await fetch(origin + "/local/workspaces/" + workspaceId + "/remove", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ discardChanges: true }),
    });
    const removedBody = await removed.json();
    assert.equal(removed.status, 200, JSON.stringify(removedBody));
    assert.equal(fs.existsSync(body.path), false);
    assert.equal(receipts.length, 2);
    assert.equal(receipts[1].state, "removed");
    assert.equal(receipts[1].directory, body.path);
    assert.equal(receipts[1].user, undefined);
  } finally {
    await client.close();
    api.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("没有本机目录时按远程地址克隆，挂载目录使用仓库别名", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-materialize-remote-"));
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const parent = path.join(root, "parent");
  const home = path.join(root, "home");
  fs.mkdirSync(parent);
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await exec("git", ["-C", seed, "config", "user.email", "t@example.com"]);
  await exec("git", ["-C", seed, "config", "user.name", "t"]);
  fs.writeFileSync(path.join(seed, "README"), "hi\n");
  await exec("git", ["-C", seed, "add", "README"]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "main"]);
  const repositoryId = "11111111-1111-1111-1111-111111111111";
  const workspaceId = "ws-remote";
  const api = http.createServer((request, response) => {
    const url = request.url || "";
    if (request.method === "GET" && url === "/api/workspaces/" + workspaceId) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          slug: "goalremote",
          description: "",
          repositories: [
            {
              repository_id: repositoryId,
              branch: "feature-remote",
              from_ref: "main",
              mode: "worktree",
            },
          ],
        }),
      );
      return;
    }
    if (request.method === "GET" && url === "/api/repositories/" + repositoryId) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ alias: "billing", remote_url: bare, subpath: "" }));
      return;
    }
    if (request.method === "POST" && url.endsWith("/mount-receipts")) {
      response.writeHead(201, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(500);
    response.end("unexpected " + url);
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("测试端口无效");
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:" + address.port,
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const settings = await fetch(origin + "/local/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root: parent }),
    });
    assert.equal(settings.status, 200);
    const created = await fetch(origin + "/local/workspaces/" + workspaceId + "/materialize", {
      method: "POST",
    });
    const payload = (await created.json()) as { path?: string; message?: string };
    assert.equal(created.status, 200, JSON.stringify(payload));
    assert.equal(fs.existsSync(path.join(payload.path || "", "billing")), true);
    assert.equal(fs.existsSync(path.join(payload.path || "", repositoryId)), false);
    const branch = await exec("git", [
      "-C",
      path.join(payload.path || "", "billing"),
      "branch",
      "--show-current",
    ]);
    assert.equal(branch.stdout.trim(), "feature-remote");
  } finally {
    await client.close();
    api.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("仓库修改别名后不影响已挂载的 Workspace 目录、同步状态与提交读取", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-alias-rename-"));
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const parent = path.join(root, "parent");
  const home = path.join(root, "home");
  fs.mkdirSync(parent);
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await exec("git", ["-C", seed, "config", "user.email", "t@example.com"]);
  await exec("git", ["-C", seed, "config", "user.name", "t"]);
  fs.writeFileSync(path.join(seed, "README"), "hi\n");
  await exec("git", ["-C", seed, "add", "README"]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "main"]);

  const repositoryId = "22222222-2222-2222-2222-222222222222";
  const workspaceId = "ws-alias-rename";
  let currentAlias = "billing-old";

  const api = http.createServer((request, response) => {
    const url = request.url || "";
    if (request.method === "GET" && url === "/api/workspaces/" + workspaceId) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: workspaceId,
          slug: "renamecheck",
          description: "alias rename",
          repositories: [
            {
              repository_id: repositoryId,
              branch: "feature-rename",
              from_ref: "main",
              mode: "worktree",
            },
          ],
        }),
      );
      return;
    }
    if (request.method === "GET" && url === "/api/repositories/" + repositoryId) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: repositoryId,
          alias: currentAlias,
          remote_url: bare,
          subpath: "",
          commit_compare_branch: "main",
        }),
      );
      return;
    }
    if (request.method === "POST" && url.endsWith("/mount-receipts")) {
      response.writeHead(201, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(500);
    response.end("unexpected " + url);
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("测试端口无效");
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:" + address.port,
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    assert.equal(
      (
        await fetch(origin + "/local/settings", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ root: parent }),
        })
      ).status,
      200,
    );
    const created = await fetch(origin + "/local/workspaces/" + workspaceId + "/materialize", {
      method: "POST",
    });
    const createdBody = (await created.json()) as { path: string };
    assert.equal(created.status, 200);
    assert.equal(fs.existsSync(path.join(createdBody.path, "billing-old")), true);

    // 模拟重命名仓库别名，并且清掉 state.json 中新加的 repositoryFolders 以验证历史老挂载也能无损识别
    currentAlias = "billing-renamed";
    const stateFile = path.join(home, "state.json");
    const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      mounts: Record<
        string,
        { directory: string; workspaceFile: string; repositoryFolders?: unknown }
      >;
    };
    delete savedState.mounts[workspaceId].repositoryFolders;
    fs.writeFileSync(stateFile, JSON.stringify(savedState, null, 2));

    const foldersRes = await fetch(origin + "/local/workspaces/" + workspaceId + "/folders");
    const foldersBody = (await foldersRes.json()) as {
      needsSync?: boolean;
      folders: Array<{ repositoryId: string; exists: boolean }>;
    };
    assert.equal(foldersRes.status, 200);
    assert.equal(foldersBody.needsSync, false);
    assert.deepEqual(foldersBody.folders, [{ repositoryId, exists: true }]);

    const commitsRes = await fetch(
      origin + `/local/workspaces/${workspaceId}/repositories/${repositoryId}/commits?compare=main`,
    );
    const commitsBody = (await commitsRes.json()) as { unavailable?: string; branch?: string };
    assert.equal(commitsRes.status, 200);
    assert.equal(commitsBody.unavailable, undefined);
    assert.equal(commitsBody.branch, "feature-rename");
  } finally {
    await client.close();
    api.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
