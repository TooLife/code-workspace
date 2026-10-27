import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = (...files) =>
  files.map((file) => fs.readFileSync(path.join(root, "apps/web/src", file), "utf8")).join("\n");
// Whitespace is a formatting concern; these regression assertions describe UI wiring.
const compact = (source) => source.replace(/\s+/g, " ");
function styles(file = "styles.css") {
  const source = web(file);
  return source.replace(/@import "(\.[^"]+)";/g, (_, imported) =>
    styles(path.join(path.dirname(file), imported)),
  );
}

test("startup styles do not block module execution on external stylesheet requests", () => {
  assert.doesNotMatch(styles(), /@import\s+(?:url\(\s*)?["']?(?:https?:)?\/\//i);
});

test("repository detail query stays disabled on the repository list route", () => {
  const source = compact(web("features/repositories/Repositories.tsx"));
  assert.match(source, /queryKey:\s*\["repository".*?enabled:\s*Boolean\(id\)/);
  assert.doesNotMatch(source, /`\/repositories\/\$\{id \|\| "none"\}`/);
});

test("home and brand default to the versions tab", () => {
  const source = compact(web("App.tsx", "app/Shell.tsx"));
  assert.match(source, /className="brand" to="\/versions"/);
  assert.match(source, /path="\/" element=\{<Navigate to="\/versions" replace\s*\/>\}/);
  assert.match(source, /path="\*" element=\{<Navigate to="\/versions" replace\s*\/>\}/);
  assert.doesNotMatch(source, /className="brand" to="\/workspaces"/);
  assert.doesNotMatch(source, /Navigate to="\/workspaces"/);
});

test("workspace open popover includes Cursor Agent", () => {
  const source = compact(web("features/tools/LaunchControls.tsx"));
  const runtime = compact(
    fs.readFileSync(path.join(root, "packages/runtime/src/tools/launch.ts"), "utf8"),
  );
  assert.match(source, /id: "cursor-agent", label: "Cursor Agent"/);
  assert.match(source, /id: "cursor", label: "Cursor"/);
  assert.match(runtime, /ide === "cursor-agent" \? \[workingDirectory\]/);
  assert.doesNotMatch(runtime, /"--chat"/);
  assert.doesNotMatch(runtime, /"cursor-agent": "cursor-agent"/);
});

test("requirement detail exposes a confirmation cancel dialog", () => {
  const source = compact(
    web(
      "features/requirements/RequirementDetail.tsx",
      "features/requirements/CancelRequirementDialog.tsx",
    ),
  );
  assert.match(source, /function CancelRequirementDialog/);
  assert.match(source, /<CancelRequirementDialog requirement=\{data\}\s*\/>/);
  assert.match(source, /method: "DELETE", body: JSON.stringify\(\{ confirmation \}\)/);
  assert.match(source, /navigate\("\/requirements", \{ replace: true \}\)/);
  assert.match(source, /将需求 \{requirement.key\} 及其关联 Workspace 移入归档中心/);
  assert.match(source, /状态变为「需求取消」/);
});

test("repository card git address truncates inside the card", () => {
  const source = compact(styles());
  assert.match(
    source,
    /\.repository-card \{[^}]*grid-template-columns: auto minmax\(0, 1fr\) auto/,
  );
  assert.match(source, /\.repository-card > div \{ min-width: 0;/);
  assert.doesNotMatch(source, /\.repository-card p \{ max-width: 580px; \}/);
});

test("workspace create job logs stay collapsed inside the workspace card", () => {
  const source = compact(
    web("features/workspaces/WorkspaceList.tsx", "features/jobs/JobPanel.tsx"),
  );
  const css = compact(styles());
  assert.match(source, /variant="card"/);
  assert.match(source, /workspace-creating-card/);
  assert.match(source, /aria-expanded=\{logsOpen\}/);
  assert.match(source, /className="job-logs"/);
  assert.match(source, /workspace-grid">\s*\{jobId && \(\s*<JobPanel variant="card"/);
  assert.match(source, /logsOpen \? \(\s*<div className="job-logs"/);
  assert.match(css, /\.workspace-creating-card \.job-logs/);
  assert.match(css, /\.job-logs \{[^}]*max-height: 180px/);
  assert.match(
    css,
    /\.workspace-grid \.workspace-card\.workspace-creating-card\.logs-open \{ height: auto;/,
  );
});
