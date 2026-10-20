import fs from "node:fs";
import path from "node:path";
import { isForeignAbsolutePath } from "../platform/paths.ts";
export function localWorkspaceMounted(workspaceFile: string): boolean {
  if (
    !workspaceFile ||
    workspaceFile.startsWith("virtual:") ||
    isForeignAbsolutePath(workspaceFile)
  )
    return false;
  try {
    return fs.existsSync(workspaceFile);
  } catch {
    return false;
  }
}

export function workspaceLocalFile(root: string, storedFile: string, slug = ""): string {
  if (!root || isForeignAbsolutePath(root)) return "";
  const resolvedRoot = path.resolve(root);
  if (storedFile && !storedFile.startsWith("virtual:") && !isForeignAbsolutePath(storedFile)) {
    const resolvedFile = path.resolve(storedFile);
    const relative = path.relative(resolvedRoot, resolvedFile);
    if (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(".." + path.sep) &&
      !path.isAbsolute(relative) &&
      fs.existsSync(resolvedFile)
    )
      return resolvedFile;
  }
  const candidates: string[] = [];
  if (storedFile && !storedFile.startsWith("virtual:")) {
    const locator = path.win32.isAbsolute(storedFile) ? path.win32 : path.posix;
    const folder = locator.basename(locator.dirname(storedFile));
    const file = locator.basename(storedFile);
    if (folder && folder !== "." && file.endsWith(".code-workspace"))
      candidates.push(path.join(resolvedRoot, folder, file));
  }
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) {
    candidates.push(path.join(resolvedRoot, `cw-${slug}`, `cw-${slug}.code-workspace`));
    candidates.push(
      path.join(resolvedRoot, `requirements-${slug}`, `requirements-${slug}.code-workspace`),
    );
  }
  return candidates.find((file) => fs.existsSync(file)) || "";
}
