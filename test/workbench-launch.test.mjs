import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";
import { attachAssistant } from "./helpers/assistant.mjs";
import {
  loadWorkbenchSettings,
  saveWorkbenchSettings,
} from "../apps/app-server/src/infrastructure/config-store.ts";
import { appBundleBinary } from "../packages/runtime/src/tools/commands.ts";

test(
  "web launch opens the IDE directly and rejects removed companion behavior",
  { skip: process.platform === "win32" },
  async () => {
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cwm-web-launch-")));
    const settingsFile = path.join(parent, "settings.json");
    const directory = path.join(parent, "cw-demo");
    fs.mkdirSync(directory);
    const workspaceFile = path.join(directory, "cw-demo.code-workspace");
    fs.writeFileSync(workspaceFile, JSON.stringify({ folders: [] }));
    const command = path.join(parent, "fake-ide");
    fs.writeFileSync(command, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\n', { mode: 0o700 });
    const settings = loadWorkbenchSettings(settingsFile, parent);
    saveWorkbenchSettings(settingsFile, {
      ...settings,
      tools: {
        ...settings.tools,
        vscode: command,
        cursor: command,
        idea: command,
        cursorCli: command,
      },
    });
    const app = await buildServer({
      parent,
      projectRoot: process.cwd(),
      settingsFile,
      auth: false,
      watch: false,
    });
    const assistant = await attachAssistant(app, parent);
    assistant.store.state.tools = {
      vscode: command,
      cursor: command,
      idea: command,
      cursorCli: command,
    };
    const inject = ({ method, url, payload }) =>
      url === "/api/launches"
        ? assistant.local(method, "/tools/launch", payload)
        : app.inject({ method, url, payload });
    try {
      const workspace = app.workbench.contexts
        .current()
        .db.prepare("SELECT id FROM workspaces WHERE workspace_file = ?")
        .get(workspaceFile);
      assert.ok(workspace);
      for (const ide of ["vscode", "cursor"]) {
        const response = await inject({
          method: "POST",
          url: "/api/launches",
          payload: { workspaceId: workspace.id, ide, agent: "none" },
        });
        assert.equal(response.statusCode, 202, response.body);
        assert.deepEqual(response.json(), { opened: true, ide });
        assert.equal(
          fs.readFileSync(command + ".args", "utf8"),
          `--new-window\n${workspaceFile}\n`,
        );
      }
      const idea = await inject({
        method: "POST",
        url: "/api/launches",
        payload: { workspaceId: workspace.id, ide: "idea", agent: "none" },
      });
      assert.equal(idea.statusCode, 202, idea.body);
      assert.deepEqual(idea.json(), { opened: true, ide: "idea" });
      assert.equal(fs.readFileSync(command + ".args", "utf8"), `${directory}\n`);
      const agent = await inject({
        method: "POST",
        url: "/api/launches",
        payload: { workspaceId: workspace.id, ide: "cursor-agent", agent: "none" },
      });
      assert.equal(agent.statusCode, 202, agent.body);
      assert.deepEqual(agent.json(), { opened: true, ide: "cursor-agent" });
      assert.equal(fs.readFileSync(command + ".args", "utf8"), `${directory}\n`);
      const rejected = await inject({
        method: "POST",
        url: "/api/launches",
        payload: { workspaceId: workspace.id, ide: "vscode", agent: "claude" },
      });
      assert.equal(rejected.statusCode, 400);
      assert.equal(rejected.json().code, "AGENT_COMPANION_REMOVED");
      assert.equal(
        (
          await inject({
            method: "POST",
            url: "/api/launches/claim",
            payload: { workspaceFile },
          })
        ).statusCode,
        404,
      );
      assert.equal(
        app.workbench.contexts
          .current()
          .db.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'launch_intents'",
          )
          .get(),
        undefined,
      );
      const db = app.workbench.contexts.current().db;
      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO requirements(id, key, title, content_md, created_at, updated_at) VALUES ('req-archived', 'REQ-ARCHIVED', 'Archived', '', ?, ?)",
      ).run(now, now);
      db.prepare(
        "INSERT INTO versions(id, name, notes_md, created_at, updated_at, archived_at, published_at, schedule_order) VALUES ('ver-archived', 'V-ARCHIVED', '', ?, ?, ?, ?, 0)",
      ).run(now, now, now, now);
      db.prepare(
        "INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES ('ver-archived', 'req-archived', 0)",
      ).run();
      db.prepare("UPDATE workspaces SET requirement_id = 'req-archived' WHERE id = ?").run(
        workspace.id,
      );
      const archivedLaunch = await inject({
        method: "POST",
        url: "/api/launches",
        payload: { workspaceId: workspace.id, ide: "vscode", agent: "none" },
      });
      assert.equal(archivedLaunch.statusCode, 202, archivedLaunch.body);
      const archivedEdit = await inject({
        method: "PUT",
        url: "/api/workspaces/" + workspace.id + "/repositories",
        payload: { slug: "cw-demo", description: "", repositories: [] },
      });
      assert.equal(archivedEdit.statusCode, 409);
      assert.equal(archivedEdit.json().code, "ARCHIVED_READ_ONLY");
    } finally {
      await assistant.app.close();
      await app.close();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  },
);

test("macOS app bundle paths resolve to the CLI inside the bundle", () => {
  const bundle = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-bundle-"));
  const binary = path.join(bundle, "Contents/Resources/app/bin/code");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "#!/bin/sh\n", { mode: 0o700 });

  assert.equal(appBundleBinary(bundle, "code"), binary);
  assert.equal(appBundleBinary(bundle, "cursor"), "");
  assert.equal(appBundleBinary(path.join(bundle, "missing"), "code"), "");
  assert.equal(appBundleBinary(binary, "code"), "");

  fs.rmSync(bundle, { recursive: true, force: true });
});
