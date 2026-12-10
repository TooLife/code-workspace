import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(frontendRoot, "..");
const relative = (file) => path.relative(repoRoot, file).replaceAll("\\", "/");

function parseProject(configName) {
  const configPath = path.join(frontendRoot, configName);
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  }
  return ts.parseJsonConfigFileContent(config.config, ts.sys, frontendRoot);
}

const projects = [parseProject("tsconfig.json"), parseProject("tsconfig.client.json")];
const graph = new Map();
const seenFiles = new Set();

for (const { fileNames, options } of projects) {
  for (const file of fileNames) {
    const resolved = path.resolve(file);
    if (seenFiles.has(resolved)) continue;
    seenFiles.add(resolved);

    const source = ts.createSourceFile(
      file,
      fs.readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const dependencies = [];
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      const target = ts.resolveModuleName(specifier.text, file, options, ts.sys).resolvedModule;
      if (!target || target.resolvedFileName.includes("node_modules")) continue;
      const destination = path.resolve(target.resolvedFileName);
      const from = relative(resolved);
      const to = relative(destination);

      assert.ok(
        !(from.startsWith("frontend/src/") && to.startsWith("frontend/client/")),
        `${from} must not depend on Node local client module ${to}`,
      );
      assert.ok(
        !(from.startsWith("frontend/client/") && to.startsWith("frontend/src/")),
        `${from} must not depend on browser UI module ${to}`,
      );
      assert.ok(
        !(
          from.startsWith("frontend/client/runtime/") &&
          to.startsWith("frontend/client/") &&
          !to.startsWith("frontend/client/runtime/")
        ),
        `${from} must not depend on client skills or route/server layer ${to}`,
      );

      const typeOnly =
        statement.isTypeOnly ||
        statement.importClause?.isTypeOnly ||
        (statement.importClause?.namedBindings &&
          ts.isNamedImports(statement.importClause.namedBindings) &&
          !statement.importClause.name &&
          statement.importClause.namedBindings.elements.every((item) => item.isTypeOnly));
      if (!typeOnly) dependencies.push(destination);
    }
    graph.set(resolved, dependencies);
  }
}

const visited = new Set();
const stack = [];
function visit(file) {
  assert.ok(
    !stack.includes(file),
    `Circular dependency: ${[...stack, file].map(relative).join(" -> ")}`,
  );
  if (visited.has(file)) return;
  stack.push(file);
  for (const dependency of graph.get(file) || []) visit(dependency);
  stack.pop();
  visited.add(file);
}
for (const file of graph.keys()) visit(file);

for (const file of ["frontend/src/App.tsx", "frontend/client/server.ts"]) {
  const lines = fs.readFileSync(path.join(repoRoot, file), "utf8").split("\n").length;
  assert.ok(lines <= 180, `${file} contains ${lines} lines; move feature logic into its module`);
}

console.log(`Structure checks passed for ${seenFiles.size} TypeScript files.`);
