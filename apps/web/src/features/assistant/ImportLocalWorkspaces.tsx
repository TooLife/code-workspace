import type { WorkspaceDefinition } from "@code-workspace/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { centralApi } from "../../shared/api/client.ts";
import { assistantAccount, localApi } from "./controller.ts";

type Candidate = {
  file: string;
  slug: string;
  description: string;
  repositories: Array<{
    alias: string;
    branch: string;
    remoteUrl: string;
    mode: string;
    fromRef: string;
  }>;
};
export function ImportLocalWorkspaces() {
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [definitions, setDefinitions] = useState<Array<{ id: string; slug: string }>>([]);
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const client = useQueryClient();
  async function scan() {
    try {
      setCandidates(await localApi<Candidate[]>("/imports"));
      setDefinitions(await centralApi<Array<{ id: string; slug: string }>>("/workspaces"));
      setMessage("请选择要关联的共享定义；只有仓库身份和实际分支匹配才会导入。");
    } catch (error) {
      setMessage((error as Error).message);
    }
  }
  return (
    <section>
      <h3>导入已有本机 Workspace</h3>
      <p>
        扫描工作台根目录下的 Workspace
        文件，可关联已有共享定义，或登记后导入。原有项目文件保持不变。
      </p>
      <button type="button" onClick={scan}>
        扫描本机文件
      </button>
      {message && <p role="status">{message}</p>}
      {candidates.map((item) => (
        <div key={item.file}>
          <p>{item.file}</p>
          <select
            aria-label={"关联 " + item.slug}
            value={selection[item.file] || ""}
            onChange={(event) => setSelection({ ...selection, [item.file]: event.target.value })}
          >
            <option value="">选择共享 Workspace</option>
            {definitions.map((definition) => (
              <option key={definition.id} value={definition.id}>
                {definition.slug}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!item.repositories.length || item.repositories.some((repo) => !repo.branch)}
            onClick={async () => {
              try {
                const known =
                  await centralApi<Array<{ id: string; alias: string; remoteUrl?: string }>>(
                    "/repositories",
                  );
                const repositories = [];
                for (const repo of item.repositories) {
                  let registered = known.find((candidate) => candidate.alias === repo.alias);
                  if (registered && (registered.remoteUrl || "") !== repo.remoteUrl)
                    throw new Error(repo.alias + " 已有不同远程地址，请先核对仓库配置");
                  if (!registered) {
                    registered = await centralApi<{ id: string; alias: string }>("/repositories", {
                      method: "POST",
                      body: JSON.stringify({ alias: repo.alias, remoteUrl: repo.remoteUrl }),
                    });
                    known.push(registered);
                  }
                  repositories.push({
                    repositoryId: registered.id,
                    branch: repo.branch,
                    mode: repo.mode,
                    fromRef: repo.fromRef,
                  });
                }
                const key = "cwm.import." + assistantAccount() + "." + item.file;
                const requestId = sessionStorage.getItem(key) || crypto.randomUUID();
                sessionStorage.setItem(key, requestId);
                const created = await centralApi<{ definition: WorkspaceDefinition }>(
                  "/workspaces",
                  {
                    method: "POST",
                    headers: { "Idempotency-Key": requestId },
                    body: JSON.stringify({
                      slug: item.slug,
                      description: item.description,
                      repositories,
                    }),
                  },
                );
                await localApi("/imports/adopt", {
                  method: "POST",
                  body: JSON.stringify({ file: item.file, definition: created.definition }),
                });
                sessionStorage.removeItem(key);
                setMessage("已登记共享定义并核验本机副本，原文件已保留");
                void client.invalidateQueries();
              } catch (error) {
                setMessage((error as Error).message);
              }
            }}
          >
            登记并导入
          </button>
          <button
            type="button"
            disabled={!selection[item.file]}
            onClick={async () => {
              try {
                const definition = await centralApi<WorkspaceDefinition>(
                  `/workspaces/${selection[item.file]}/definition`,
                );
                await localApi("/imports/adopt", {
                  method: "POST",
                  body: JSON.stringify({ file: item.file, definition }),
                });
                setMessage("已核验并关联，原文件已保留");
                void client.invalidateQueries();
              } catch (error) {
                setMessage((error as Error).message);
              }
            }}
          >
            核验并关联
          </button>
        </div>
      ))}
    </section>
  );
}
