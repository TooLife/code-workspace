import fs from "node:fs";
import path from "node:path";
import { runGit, tryGit } from "../git/commands.ts";

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export async function cloneRepository(input: {
  parent: string;
  alias: string;
  remote: string;
}): Promise<string> {
  if (!ALIAS.test(input.alias)) throw new Error("仓库别名无效");
  const remote = input.remote.trim();
  if (!remote) throw new Error("请先登记远端地址");
  const parent = fs.realpathSync(input.parent);
  const repos = path.join(parent, "repos");
  fs.mkdirSync(repos, { recursive: true });
  const destination = path.join(repos, input.alias);
  if (fs.existsSync(destination)) {
    const marker = await tryGit(destination, ["rev-parse", "--is-inside-work-tree"]);
    const origin = await tryGit(destination, ["remote", "get-url", "origin"]);
    if (marker?.trim() === "true" && origin?.trim() === remote) return fs.realpathSync(destination);
    throw new Error("目标目录已存在");
  }
  await runGit(repos, ["clone", "--", remote, destination]);
  return fs.realpathSync(destination);
}
