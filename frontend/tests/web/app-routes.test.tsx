import fs from "node:fs";
import path from "node:path";

test("unknown paths in the workbench route fallback to chat", () => {
  const appPath = path.resolve(import.meta.dirname, "../../src/App.tsx");
  const source = fs.readFileSync(appPath, "utf8").replace(/\s+/g, " ");
  expect(source).toMatch(/path="\/chat" element=\{<ChatPage \/>\}/);
  expect(source).toMatch(/path="\/workspaces" element=\{<WorkbenchPage \/>\}/);
  expect(source).toMatch(/path="\*" element=\{<Navigate to="\/chat" replace \/>\}/);
});
