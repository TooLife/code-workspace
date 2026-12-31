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

test("客户端把远端仓库克隆到本机，后端不执行克隆", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-clone-"));
  const source = path.join(root, "source");
  const parent = path.join(root, "parent");
  const home = path.join(root, "home");
  fs.mkdirSync(source);
  fs.mkdirSync(parent);
  await exec("git", ["init", "-b", "main", source]);
  await exec("git", ["-C", source, "config", "user.email", "t@example.com"]);
  await exec("git", ["-C", source, "config", "user.name", "t"]);
  // 明确样例仓库的换行约定，克隆结果不依赖系统 core.autocrlf 配置。
  fs.writeFileSync(path.join(source, ".gitattributes"), "README text eol=lf\n");
  fs.writeFileSync(path.join(source, "README"), "hi\n");
  await exec("git", ["-C", source, "add", ".gitattributes", "README"]);
  await exec("git", ["-C", source, "commit", "-m", "init"]);
  const requests: string[] = [];
  const api = http.createServer((request, response) => {
    requests.push((request.method || "") + " " + (request.url || ""));
    if (request.method === "GET" && request.url === "/api/repositories/repo-1") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ alias: "api", remote_url: source }));
      return;
    }
    response.writeHead(500);
    response.end("unexpected");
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
    const cloned = await fetch(origin + "/local/repositories/repo-1/clone", { method: "POST" });
    const payload = await cloned.json();
    assert.equal(cloned.status, 200, JSON.stringify(payload));
    const body = payload as { path: string };
    assert.equal(fs.readFileSync(path.join(body.path, "README"), "utf8"), "hi\n");
    assert.equal(body.path, fs.realpathSync(path.join(parent, "repos", "api")));
    const again = await fetch(origin + "/local/repositories/repo-1/clone", { method: "POST" });
    assert.equal(again.status, 200);
    assert.equal(
      requests.every((item) => item.startsWith("GET /api/repositories/repo-1")),
      true,
    );
  } finally {
    await client.close();
    api.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
