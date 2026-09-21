import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("repository detail query stays disabled on the repository list route", () => {
  const source = fs.readFileSync(path.join(root, "apps", "web", "src", "App.tsx"), "utf8");
  assert.match(source, /queryKey:\s*\["repository"[^\n]+enabled:\s*Boolean\(id\)/);
  assert.doesNotMatch(source, /`\/repositories\/\$\{id \|\| "none"\}`/);
});

test("home and brand default to the versions tab", () => {
  const source = fs.readFileSync(path.join(root, "apps", "web", "src", "App.tsx"), "utf8");
  assert.match(source, /className="brand" to="\/versions"/);
  assert.match(source, /path="\/" element=\{<Navigate to="\/versions" replace\/>\}/);
  assert.match(source, /path="\*" element=\{<Navigate to="\/versions" replace\/>\}/);
  assert.doesNotMatch(source, /className="brand" to="\/workspaces"/);
  assert.doesNotMatch(source, /Navigate to="\/workspaces"/);
});

test("workspace open popover includes Cursor Agent", () => {
  const source = fs.readFileSync(path.join(root, "apps", "web", "src", "App.tsx"), "utf8");
  const runtime = fs.readFileSync(path.join(root, "packages", "runtime", "src", "index.ts"), "utf8");
  assert.match(source, /id: "cursor-agent", label: "Cursor Agent"/);
  assert.match(source, /id: "cursor", label: "Cursor"/);
  assert.match(runtime, /ide === "cursor-agent" \? \[workingDirectory\]/);
  assert.doesNotMatch(runtime, /"--chat"/);
  assert.doesNotMatch(runtime, /"cursor-agent": "cursor-agent"/);
});

test("requirement detail exposes a confirmation delete dialog", () => {
  const source = fs.readFileSync(path.join(root, "apps", "web", "src", "App.tsx"), "utf8");
  assert.match(source, /function DeleteRequirementDialog/);
  assert.match(source, /<DeleteRequirementDialog requirement=\{data\}\/>/);
  assert.match(source, /method: "DELETE", body: JSON.stringify\(\{ confirmation \}\)/);
  assert.match(source, /navigate\("\/requirements", \{ replace: true \}\)/);
  assert.match(source, /已发布批次 \{published.name\} 不能删除需求/);
});

test("repository card git address truncates inside the card", () => {
  const styles = fs.readFileSync(path.join(root, "apps", "web", "src", "styles.css"), "utf8");
  assert.match(styles, /\.repository-card \{[^}]*grid-template-columns: auto minmax\(0, 1fr\) auto/);
  assert.match(styles, /\.repository-card > div \{ min-width: 0;/);
  assert.doesNotMatch(styles, /\.repository-card p \{ max-width: 580px; \}/);
});

test("workspace create job logs stay collapsed inside the workspace card", () => {
  const source = fs.readFileSync(path.join(root, "apps", "web", "src", "App.tsx"), "utf8");
  const styles = fs.readFileSync(path.join(root, "apps", "web", "src", "styles.css"), "utf8");
  assert.match(source, /variant="card"/);
  assert.match(source, /workspace-creating-card/);
  assert.match(source, /aria-expanded=\{logsOpen\}/);
  assert.match(source, /className="job-logs"/);
  assert.match(source, /workspace-grid">\{jobId && <JobPanel variant="card"/);
  assert.match(source, /logsOpen \? <div className="job-logs"/);
  assert.match(styles, /\.workspace-creating-card \.job-logs/);
  assert.match(styles, /\.job-logs \{[^}]*max-height: 180px/);
  assert.match(styles, /\.workspace-grid \.workspace-card\.workspace-creating-card\.logs-open \{ height: auto;/);
});
