import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureAntigravityProject } from "../../client/runtime/tools/antigravity-agent.ts";

test("antigravity agent creates one project for a new folder", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-agy-"));
  const folderUri = pathToFileURL(directory).href;
  const name = path.basename(directory);
  let created = false;
  const createdCalls = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      assert.equal(request.headers["x-codeium-csrf-token"], "test-token");
      const method = request.url.split("/").pop();
      const payload = body ? JSON.parse(body) : {};
      let json = {};
      if (method === "ListProjects") json = { projectIds: created ? ["p1"] : [] };
      else if (method === "ReadProjects") {
        json = {
          projects: [
            {
              id: "p1",
              name,
              projectResources: { resources: [{ gitFolder: { folderUri } }] },
            },
          ],
        };
      } else if (method === "ResolveFolder") json = { resourceType: "FOLDER_TYPE_GIT_FOLDER" };
      else if (method === "CreateProject") {
        created = true;
        createdCalls.push(payload);
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(json));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const hubDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-hub-"));
  fs.writeFileSync(
    path.join(hubDirectory, "hub_1.json"),
    JSON.stringify({ httpPort: server.address().port, csrfToken: "test-token" }),
  );
  try {
    const options = { hubDirectory, deadlineMs: Date.now() + 3000 };
    await ensureAntigravityProject(directory, options);
    await ensureAntigravityProject(directory, options);
    assert.equal(createdCalls.length, 1);
    const project = createdCalls[0].project;
    assert.equal(project.name, name);
    assert.equal(project.isWorkspaceOnly, false);
    assert.equal(project.projectResources.resources[0].gitFolder.folderUri, folderUri);
  } finally {
    server.close();
  }
});
