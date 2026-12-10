import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildClient } from "../../client/server.ts";

test("客户端保存密钥并转发数据接口，不把本机执行交给后端", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-home-"));
  const api = http.createServer((_request, response) => {
    response.writeHead(409, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ code: "LOCAL_EXECUTION_REQUIRED", message: "请在当前电脑的客户端执行" }),
    );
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
    const saved = await fetch(origin + "/local/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ai: { baseUrl: "https://example.test", model: "demo", apiKey: "secret-key" },
      }),
    });
    assert.equal(saved.status, 200);
    const visible = (await saved.json()) as { ai?: { apiKey?: string; apiKeySet?: boolean } };
    assert.equal(visible.ai?.apiKeySet, true);
    assert.equal(visible.ai?.apiKey, undefined);
    const root = await fetch(origin + "/local/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root: home }),
    });
    assert.equal(root.status, 200);
    assert.equal(((await root.json()) as { root: string }).root, fs.realpathSync(home));
    const moved = await fetch(origin + "/local/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ai: { baseUrl: "https://other.test", model: "demo" } }),
    });
    assert.equal(moved.status, 400);
    assert.match((await moved.json()).message, /重新填写密钥/);
    const insecure = await fetch(origin + "/local/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ai: { baseUrl: "http://example.test", model: "demo", apiKey: "new-key" },
      }),
    });
    assert.equal(insecure.status, 400);
    assert.match((await insecure.json()).message, /HTTPS/);
    fs.writeFileSync(
      path.join(home, "state.json"),
      JSON.stringify({
        root: "",
        git: "git",
        tools: {},
        repositoryPaths: {},
        mounts: {
          "ws-1": {
            directory: "/tmp/billing",
            workspaceFile: "/tmp/billing/billing.code-workspace",
          },
        },
      }),
    );
    const mounts = await fetch(origin + "/local/mounts");
    assert.equal(mounts.status, 200);
    const listed = (await mounts.json()) as {
      items: Array<{ workspaceId: string; workspaceFile: string }>;
    };
    assert.equal(listed.items[0]?.workspaceId, "ws-1");
    assert.equal(listed.items[0]?.workspaceFile, "/tmp/billing/billing.code-workspace");
    const refused = await fetch(origin + "/api/dialogs/select-directory", { method: "POST" });
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).code, "LOCAL_EXECUTION_REQUIRED");
  } finally {
    await client.close();
    api.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Workspace 名称和本机文件不一致时需要同步", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-sync-"));
  const directory = path.join(home, "billing");
  fs.mkdirSync(directory);
  const workspaceFile = path.join(directory, "billing.code-workspace");
  fs.writeFileSync(
    workspaceFile,
    JSON.stringify({
      folders: [],
      settings: { "codeWorkspace.name": "billing", "codeWorkspace.description": "" },
    }),
  );
  fs.writeFileSync(
    path.join(home, "state.json"),
    JSON.stringify({
      root: home,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: { "ws-1": { directory, workspaceFile } },
    }),
  );
  let slug = "renamed";
  const api = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ slug, description: "", repositories: [] }));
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
    const changed = await fetch(origin + "/local/workspaces/ws-1/folders");
    assert.equal(changed.status, 200);
    assert.equal(((await changed.json()) as { needsSync: boolean }).needsSync, true);
    slug = "billing";
    const same = await fetch(origin + "/local/workspaces/ws-1/folders");
    assert.equal(((await same.json()) as { needsSync: boolean }).needsSync, false);
  } finally {
    await client.close();
    api.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("已有本机副本时不能更换工作目录", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-root-"));
  const directory = path.join(home, "billing");
  fs.mkdirSync(directory);
  fs.writeFileSync(
    path.join(home, "state.json"),
    JSON.stringify({
      root: directory,
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {
        "ws-1": { directory, workspaceFile: path.join(directory, "billing.code-workspace") },
      },
    }),
  );
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:9",
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const moved = await fetch(origin + "/local/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root: home }),
    });
    assert.equal(moved.status, 400);
    assert.match((await moved.json()).message, /本机副本/);
    const fallback = await fetch(origin + "/local/directories/default", { method: "POST" });
    assert.equal(fallback.status, 400);
  } finally {
    await client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("本机测试已保存的 AI 模型连接", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-ai-"));
  const gateway = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("测试端口无效");
  fs.writeFileSync(
    path.join(home, "state.json"),
    JSON.stringify({
      root: "",
      git: "git",
      tools: {},
      repositoryPaths: {},
      mounts: {},
      ai: {
        baseUrl: "http://127.0.0.1:" + address.port + "/v1",
        model: "demo",
        apiKey: "secret-key",
      },
    }),
  );
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:9",
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const missing = await fetch(origin + "/local/ai/test", { method: "POST" });
    assert.equal(missing.status, 200);
    assert.equal(((await missing.json()) as { success: boolean }).success, true);
    fs.writeFileSync(
      path.join(home, "state.json"),
      JSON.stringify({ root: "", git: "git", tools: {}, repositoryPaths: {}, mounts: {} }),
    );
    const rejected = await fetch(origin + "/local/ai/test", { method: "POST" });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).message, /连接测试失败/);
  } finally {
    await client.close();
    gateway.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("发现本机目录自动排除系统中已归档的 Workspace，并仅列出未纳入系统的目录", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-disc-home-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-client-disc-root-"));
  const archivedDir = path.join(root, "cw-archived-one");
  const brandNewDir = path.join(root, "cw-brand-new");
  fs.mkdirSync(archivedDir, { recursive: true });
  fs.mkdirSync(brandNewDir, { recursive: true });
  fs.writeFileSync(
    path.join(archivedDir, "cw-archived-one.code-workspace"),
    JSON.stringify({ folders: [], settings: { "codeWorkspace.name": "archived-one" } }),
  );
  fs.writeFileSync(
    path.join(brandNewDir, "cw-brand-new.code-workspace"),
    JSON.stringify({ folders: [], settings: { "codeWorkspace.name": "brand-new" } }),
  );
  fs.writeFileSync(
    path.join(home, "state.json"),
    JSON.stringify({ root, git: "git", tools: {}, repositoryPaths: {}, mounts: {} }),
  );

  let postWorkspaceCount = 0;
  const api = http.createServer((request, response) => {
    const url = request.url || "";
    response.writeHead(200, { "content-type": "application/json" });
    if (request.method === "GET" && url.startsWith("/api/workspaces")) {
      response.end(
        JSON.stringify({
          items: [
            {
              id: "ws-arch-1",
              slug: "archived-one",
              archived_at: "2026-10-13T01:48:47.106Z",
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        }),
      );
      return;
    }
    if (request.method === "POST" && url === "/api/workspaces") {
      postWorkspaceCount += 1;
      response.end(JSON.stringify({ id: "ws-created" }));
      return;
    }
    response.end(JSON.stringify({ items: [], total: 0, page: 1, page_size: 100 }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const addr = api.address();
  if (!addr || typeof addr === "string") throw new Error("测试端口无效");
  const client = await buildClient({
    apiOrigin: "http://127.0.0.1:" + addr.port,
    home,
    staticDir: path.join(home, "missing-dist"),
  });
  const port = await client.listen({ host: "127.0.0.1", port: 0 });
  const origin = typeof port === "string" ? port : "http://127.0.0.1:" + port;
  try {
    const discovered = await fetch(origin + "/local/discovered-workspaces");
    assert.equal(discovered.status, 200);
    const body = (await discovered.json()) as { items: Array<{ slug: string }> };
    assert.deepEqual(
      body.items.map((item) => item.slug),
      ["brand-new"],
    );

    // 若对系统中已存在的目录直接调用 recognize，应认领绑定原 ID 而非重复 POST 创建
    const adopted = await fetch(origin + "/local/discovered-workspaces/recognize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory: archivedDir }),
    });
    assert.equal(adopted.status, 200);
    const adoptedBody = (await adopted.json()) as { id: string; adopted?: boolean };
    assert.equal(adoptedBody.id, "ws-arch-1");
    assert.equal(adoptedBody.adopted, true);
    assert.equal(postWorkspaceCount, 0);
  } finally {
    await client.close();
    api.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
