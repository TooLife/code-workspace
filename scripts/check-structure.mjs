import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile);
const { fileNames, options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
const graph = new Map();
const relative = (file) => path.relative(root, file).replaceAll("\\", "/");

for (const file of fileNames) {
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
    const from = relative(file);
    const to = relative(destination);
    assert.ok(
      !(from.startsWith("apps/web/src/shared/") && to.startsWith("apps/web/src/features/")),
      `${from} must not depend on feature implementation ${to}`,
    );
    assert.ok(
      !(from.startsWith("packages/") && to.startsWith("apps/")),
      `${from} must not depend on application code ${to}`,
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
  graph.set(path.resolve(file), dependencies);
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

for (const file of ["apps/web/src/App.tsx", "apps/app-server/src/server.ts"]) {
  const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n").length;
  assert.ok(lines <= 180, `${file} contains ${lines} lines; move feature logic into its module`);
}
console.log(`Structure checks passed for ${fileNames.length} TypeScript files.`);
