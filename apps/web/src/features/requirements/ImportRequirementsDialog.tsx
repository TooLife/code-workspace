import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { uuid } from "../../shared/lib/uuid.ts";
import { type Requirement, type Version } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { notify } from "../../shared/ui/notifications";
export function ImportRequirementsDialog() {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Array<{ key: string; title: string }>>([]);
  const [invalid, setInvalid] = useState<string[]>([]);
  const [updateExisting, setUpdateExisting] = useState(false);
  const [versionId, setVersionId] = useState("");
  const requirements = useApiQuery<Requirement[]>(["requirements"], "/requirements");
  const versions = useApiQuery<Version[]>(["versions"], "/versions");
  const existing = new Set((requirements.data || []).map((r) => r.key));
  const mutation = useMutation({
    mutationFn: () =>
      api<{ created: number; updated: number; skipped: number }>("/requirements/import", {
        method: "POST",
        body: JSON.stringify({ rows, updateExisting, versionId: versionId || undefined }),
      }),
    onSuccess: async (result) => {
      await client.invalidateQueries();
      setRows([]);
      setText("");
      setInvalid([]);
      setOpen(false);
      notify(
        "导入完成：新增 " +
          result.created +
          " 条，更新 " +
          result.updated +
          " 条，跳过 " +
          result.skipped +
          " 条。",
        "success",
      );
    },
  });
  function parse() {
    const good: Array<{ key: string; title: string }> = [],
      bad: string[] = [];
    text.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      const match = line.trim().match(/^\\?#?(\d+)[\t ]+(.+)$/);
      if (match) good.push({ key: "#" + match[1], title: match[2].trim() });
      else {
        const title = line
          .trim()
          .replace(/^待录入(?:[\t ]+|$)/, "")
          .trim();
        if (title) good.push({ key: "DRAFT-" + uuid().slice(0, 12), title });
        else bad.push("第 " + (i + 1) + " 行：请填写需求标题");
      }
    });
    setRows(good);
    setInvalid(bad);
    mutation.reset();
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!mutation.isPending) setOpen(value);
      }}
    >
      <Dialog.Trigger asChild>
        <button type="button">批量导入</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content workspace-create-dialog">
          <Dialog.Title>批量导入需求</Dialog.Title>
          <Dialog.Description>
            每行一条，支持“编号 + 标题”、“待录入 + 标题”或纯标题；无编号时生成临时编号，可稍后补录。
          </Dialog.Description>
          <textarea
            aria-label="粘贴需求"
            rows={6}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setRows([]);
              mutation.reset();
            }}
            placeholder={"#31584\t交易平台-双平台合并询报价调整"}
            disabled={mutation.isPending}
          />
          <button type="button" onClick={parse} disabled={!text.trim() || mutation.isPending}>
            识别并预览
          </button>
          {invalid.length > 0 && (
            <div className="error-box">
              以下行未识别，请修改原文后重新识别；也可只导入有效行。
              {invalid.map((line, index) => (
                <div key={index}>{line}</div>
              ))}
            </div>
          )}
          {rows.length > 0 && (
            <>
              <p>识别 {rows.length} 条，确认前可修改内容。</p>
              <div className="binding-options">
                {rows.map((row, index) => (
                  <div className="import-requirement-row" key={index}>
                    <input
                      aria-label={"第 " + (index + 1) + " 条编号"}
                      value={row.key}
                      disabled={mutation.isPending}
                      onChange={(e) =>
                        setRows((items) =>
                          items.map((item, i) =>
                            i === index ? { ...item, key: e.target.value } : item,
                          ),
                        )
                      }
                    />
                    <input
                      aria-label={"第 " + (index + 1) + " 条标题"}
                      value={row.title}
                      disabled={mutation.isPending}
                      onChange={(e) =>
                        setRows((items) =>
                          items.map((item, i) =>
                            i === index ? { ...item, title: e.target.value } : item,
                          ),
                        )
                      }
                    />
                    <small>
                      {existing.has(row.key)
                        ? updateExisting
                          ? "更新标题"
                          : "已存在，跳过"
                        : row.key.startsWith("DRAFT-")
                          ? "待补编号"
                          : "新增"}
                    </small>
                    <button
                      type="button"
                      aria-label="移除此行"
                      disabled={mutation.isPending}
                      onClick={() => setRows((items) => items.filter((_, i) => i !== index))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              <label className="simple-option">
                <input
                  type="checkbox"
                  checked={updateExisting}
                  disabled={mutation.isPending}
                  onChange={(e) => setUpdateExisting(e.target.checked)}
                />
                已有编号更新标题（保留内容、验收项和 Workspace）
              </label>
              <label>
                关联版本（可选）
                <select
                  value={versionId}
                  disabled={mutation.isPending}
                  onChange={(e) => setVersionId(e.target.value)}
                >
                  <option value="">不关联版本</option>
                  {versions.data?.map((version) => (
                    <option value={version.id} key={version.id}>
                      {version.name}
                    </option>
                  ))}
                </select>
              </label>
              <small>每个需求只能关联一个版本；已属于其他版本时，导入会提示冲突且不保存。</small>
            </>
          )}
          {mutation.error && <ErrorState error={mutation.error} />}
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button disabled={mutation.isPending}>关闭</button>
            </Dialog.Close>
            <button
              className="primary"
              disabled={!rows.length || mutation.isPending}
              onClick={() => mutation.mutate()}
            >
              {mutation.isPending ? "导入中" : "确认导入"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
