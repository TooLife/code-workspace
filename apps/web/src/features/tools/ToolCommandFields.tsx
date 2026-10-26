import { useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../shared/api/client";
import { browserOs, hostOs, toolsForBrowser } from "../../shared/lib/client-platform";
import { type Settings } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export const TOOL_INPUTS = [
  ["vscode", "VS Code", "code"],
  ["cursor", "Cursor", "cursor"],
  ["idea", "IntelliJ IDEA", "idea"],
  ["claude", "Claude Code CLI", "claude"],
  ["codex", "Codex", "codex"],
  ["cursorCli", "Cursor CLI / Agent", "cursor-agent"],
  ["opencode", "OpenCode CLI", "opencode"],
] as const;

function noteFor(hostPlatform: string, browser: ReturnType<typeof browserOs>) {
  return hostOs(hostPlatform || "") === browser
    ? "可以填写命令名或绝对路径；留空时使用系统默认命令。"
    : "当前浏览器和工作台服务不在同一台电脑，已隐藏服务所在电脑上的工具路径。可以手动填写，或在同一台电脑上重置刷新。";
}

export function ToolCommandFields({
  tools,
  hostPlatform,
}: {
  tools: Settings["tools"];
  hostPlatform?: string;
}) {
  const browser = browserOs();
  // The assistant connects a moment after the page loads, so the first `tools` is the center's
  // empty placeholder. Derive the values instead of seeding state once, or the fields stay empty
  // until the component remounts.
  const incoming = useMemo(() => toolsForBrowser(tools, hostPlatform || ""), [tools, hostPlatform]);
  const signature = JSON.stringify(incoming);
  const [values, setValues] = useState(incoming);
  const [note, setNote] = useState(() => noteFor(hostPlatform || "", browser));
  const applied = useRef(signature);
  useEffect(() => {
    if (applied.current === signature) return;
    applied.current = signature;
    setValues(incoming);
    setNote(noteFor(hostPlatform || "", browser));
  }, [signature, incoming, hostPlatform, browser]);
  const refresh = useMutation({
    mutationFn: () =>
      api<{ platform: string; tools: Settings["tools"] }>("/settings/tools/detect", {
        method: "POST",
        body: "{}",
      }),
    onSuccess: async (result) => {
      if (hostOs(result.platform) !== browser) {
        setValues(toolsForBrowser(result.tools, result.platform, browser));
        setNote("当前浏览器和工作台服务不在同一台电脑，无法识别这台电脑上安装的工具。");
        return;
      }
      setValues(result.tools);
      setNote("已按当前电脑重新识别并保存。");
      // Persist immediately: detection the user has to save by hand is lost on the next refresh.
      await save(result.tools);
    },
  });
  async function save(tools: Settings["tools"]) {
    const saved = await api<Settings>("/settings", {
      method: "PATCH",
      body: JSON.stringify({ tools }),
    });
    applied.current = JSON.stringify(toolsForBrowser(saved.tools, hostPlatform || ""));
    setValues(toolsForBrowser(saved.tools, hostPlatform || ""));
  }
  return (
    <article id="settings-tools" className="settings-section">
      <div className="settings-copy">
        <h2>工具命令</h2>
        <p>{note}</p>
        <button
          className="tool-refresh"
          type="button"
          disabled={refresh.isPending}
          onClick={() => refresh.mutate()}
        >
          {refresh.isPending ? "识别中…" : "重置刷新"}
        </button>
      </div>
      <div className="settings-fields tool-fields">
        {TOOL_INPUTS.map(([name, label, placeholder]) => (
          <label key={name}>
            {label}
            <input
              name={name}
              value={values[name] || ""}
              placeholder={placeholder}
              onChange={(event) =>
                setValues((current) => ({ ...current, [name]: event.target.value }))
              }
            />
          </label>
        ))}
        {refresh.error && <ErrorState error={refresh.error} />}
      </div>
    </article>
  );
}
