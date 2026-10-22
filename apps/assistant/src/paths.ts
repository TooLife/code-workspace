import fs from "node:fs";
import path from "node:path";

export function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

export function checkedPath(root: string, target: string, mustExist = true): string {
  if (!path.isAbsolute(root) || !path.isAbsolute(target)) throw new Error("必须使用本机绝对路径");
  const base = fs.realpathSync(root);
  const lexical = path.resolve(target);
  const resolved = inside(path.resolve(root), lexical)
    ? path.resolve(base, path.relative(path.resolve(root), lexical))
    : lexical;
  if (!inside(base, resolved)) throw new Error("目录超出授权范围");
  let ancestor = resolved;
  while (!fs.existsSync(ancestor)) {
    if (mustExist) throw new Error("本地目录不存在");
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error("目录无效");
    ancestor = parent;
  }
  if (!inside(base, fs.realpathSync(ancestor))) throw new Error("符号链接超出授权范围");
  return resolved;
}
