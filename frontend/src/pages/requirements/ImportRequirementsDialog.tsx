import { ApiClientError } from "../../api/client.ts";
import {
  useImportRequirements,
  useNextDraftKey,
  useReleases,
  useRequirements,
} from "../../api/hooks.ts";
import { useState } from "react";
import { ModalPortal } from "../../components/Ui.tsx";
import {
  formatDraftKey,
  isTemporaryRequirementKey,
  nextLocalDraftNumber,
} from "../../lib/requirement-key.ts";

function parseImport(text: string, startDraftNumber: number) {
  const rows: Array<{ key: string; title: string }> = [];
  const invalid: string[] = [];
  let cursor = startDraftNumber;
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    const match = line.trim().match(/^#?(\d+)[\t ]+(.+)$/);
    if (match?.[2]?.trim()) {
      rows.push({ key: "#" + match[1], title: match[2].trim() });
      return;
    }
    const title = line
      .trim()
      .replace(/^待录入(?:[\t ]+|$)/, "")
      .trim();
    if (title) {
      rows.push({ key: formatDraftKey(cursor), title });
      cursor += 1;
    } else invalid.push(`第 ${index + 1} 行：请填写需求标题`);
  });
  return { rows, invalid };
}

export function ImportRequirementsDialog() {
  const releases = useReleases(100);
  const requirements = useRequirements(100);
  const importRequirements = useImportRequirements();
  const existing = new Set((requirements.data?.items ?? []).map((item) => item.key));
  const [open, setOpen] = useState(false);
  const nextDraft = useNextDraftKey(open);
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Array<{ key: string; title: string }>>([]);
  const [invalid, setInvalid] = useState<string[]>([]);
  const [updateExisting, setUpdateExisting] = useState(false);
  const [releaseId, setReleaseId] = useState("");
  const [notice, setNotice] = useState("");

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        批量导入
      </button>
      {open ? (
        <ModalPortal>
          <div
            className="dialog-overlay"
            onClick={() => !importRequirements.isPending && setOpen(false)}
          />
          <div
            className="dialog-content workspace-create-dialog"
            role="dialog"
            aria-label="批量导入需求"
          >
            <h2>批量导入需求</h2>
            <p>
              每行一条，支持“编号 + 标题”、“待录入 +
              标题”或纯标题；无编号时生成临时编号，可稍后补录。
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                importRequirements.mutate(
                  {
                    rows,
                    update_existing: updateExisting,
                    ...(releaseId ? { release_id: releaseId } : {}),
                  },
                  {
                    onSuccess: (result) => {
                      setNotice(
                        `导入完成：新增 ${result.created} 条，更新 ${result.updated} 条，跳过 ${result.skipped} 条。`,
                      );
                      setRows([]);
                      setText("");
                      setInvalid([]);
                      setOpen(false);
                    },
                  },
                );
              }}
            >
              <textarea
                aria-label="粘贴需求"
                rows={6}
                value={text}
                placeholder={"#31584\t交易平台-双平台合并询报价调整"}
                onChange={(event) => {
                  setText(event.target.value);
                  setRows([]);
                  setNotice("");
                }}
              />
              <button
                type="button"
                disabled={!text.trim() || importRequirements.isPending}
                onClick={() => {
                  const startNumber = Math.max(
                    nextDraft.data?.next_number ?? 1,
                    nextLocalDraftNumber(existing),
                  );
                  const parsed = parseImport(text, startNumber);
                  setRows(parsed.rows);
                  setInvalid(parsed.invalid);
                  setNotice("");
                }}
              >
                识别并预览
              </button>
              {invalid.length ? (
                <div className="error-box">
                  以下行未识别，请修改原文后重新识别；也可只导入有效行。
                  {invalid.map((line) => (
                    <div key={line}>{line}</div>
                  ))}
                </div>
              ) : null}
              {rows.length ? (
                <>
                  <p>识别 {rows.length} 条，确认前可修改内容。</p>
                  <div className="binding-options">
                    {rows.map((row, index) => (
                      <div className="import-requirement-row" key={index}>
                        <input
                          aria-label={"第 " + (index + 1) + " 条编号"}
                          value={row.key}
                          disabled={importRequirements.isPending}
                          onChange={(event) =>
                            setRows((items) =>
                              items.map((item, itemIndex) =>
                                itemIndex === index ? { ...item, key: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <input
                          aria-label={"第 " + (index + 1) + " 条标题"}
                          value={row.title}
                          disabled={importRequirements.isPending}
                          onChange={(event) =>
                            setRows((items) =>
                              items.map((item, itemIndex) =>
                                itemIndex === index ? { ...item, title: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <small>
                          {existing.has(row.key)
                            ? updateExisting
                              ? "更新标题"
                              : "已存在，跳过"
                            : isTemporaryRequirementKey(row.key)
                              ? "待补编号"
                              : "新增"}
                        </small>
                        <button
                          type="button"
                          aria-label="移除此行"
                          disabled={importRequirements.isPending}
                          onClick={() =>
                            setRows((items) => items.filter((_, itemIndex) => itemIndex !== index))
                          }
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              ) : null}
              <label>
                <input
                  type="checkbox"
                  checked={updateExisting}
                  disabled={importRequirements.isPending}
                  onChange={(event) => setUpdateExisting(event.target.checked)}
                />
                已有编号更新标题（保留内容、验收项和 Workspace）
              </label>
              <label>
                关联版本（可选）
                <select
                  aria-label="导入到版本"
                  value={releaseId}
                  onChange={(event) => setReleaseId(event.target.value)}
                >
                  <option value="">不关联版本</option>
                  {(releases.data?.items ?? [])
                    .filter((item) => !item.archived_at)
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                </select>
              </label>
              <small>每个需求只能关联一个版本；已属于其他版本时，导入会提示冲突且不保存。</small>
              {notice ? <p>{notice}</p> : null}
              {importRequirements.error instanceof ApiClientError ? (
                <p role="alert">{importRequirements.error.message}</p>
              ) : null}
              <div className="dialog-actions">
                <button
                  type="button"
                  disabled={importRequirements.isPending}
                  onClick={() => setOpen(false)}
                >
                  关闭
                </button>
                <button className="primary" disabled={!rows.length || importRequirements.isPending}>
                  {importRequirements.isPending ? "导入中" : "确认导入"}
                </button>
              </div>
            </form>
          </div>
        </ModalPortal>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
    </>
  );
}
