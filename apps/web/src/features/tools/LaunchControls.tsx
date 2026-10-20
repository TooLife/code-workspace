import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/client";
import { type Workspace } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export const OPEN_TOOLS = [
  { id: "vscode", label: "VS Code", mark: "V" },
  { id: "cursor", label: "Cursor", mark: "C" },
  { id: "cursor-agent", label: "Cursor Agent", mark: "A" },
  { id: "idea", label: "IntelliJ IDEA", mark: "IJ" },
  { id: "codex", label: "Codex", mark: "CX" },
  { id: "claude", label: "Claude Code App", mark: "CL" },
  { id: "opencode", label: "OpenCode App", mark: "OC" },
  { id: "codex-cli", label: "Codex CLI", mark: ">_" },
  { id: "cursor-cli", label: "Cursor CLI", mark: ">_" },
  { id: "opencode-cli", label: "OpenCode CLI", mark: ">_" },
  { id: "claudecode-cli", label: "Claude Code CLI", mark: ">_" },
];

export function LaunchControls({
  workspace,
  mountIndex,
  compact = false,
}: {
  workspace: Workspace;
  mountIndex?: number;
  compact?: boolean;
}) {
  const [toolId, setToolId] = useState("vscode");
  const [expanded, setExpanded] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const target =
    mountIndex === undefined ? workspace.slug : workspace.repositories[mountIndex]?.alias || "仓库";
  const choices = OPEN_TOOLS;
  const selected = choices.find((tool) => tool.id === toolId) || choices[0];
  const mutation = useMutation({
    mutationFn: (ide: string) =>
      api("/launches", {
        method: "POST",
        body: JSON.stringify({ workspaceId: workspace.id, mountIndex, ide, agent: "none" }),
      }),
  });
  useEffect(() => {
    if (!expanded) return;
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setExpanded(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setExpanded(false);
        toggle.current?.focus();
      }
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [expanded]);
  function launch(id: string) {
    setToolId(id);
    setExpanded(false);
    toggle.current?.focus();
    mutation.mutate(id);
  }
  if (!selected) return null;
  return (
    <div className={"open-control" + (compact ? " compact" : "")} ref={root}>
      <div className="open-split">
        <button
          type="button"
          className="open-main"
          disabled={mutation.isPending}
          title={"使用 " + selected.label + " 打开 " + target}
          onClick={() => launch(selected.id)}
        >
          <span className={"tool-mark tool-" + selected.id}>{selected.mark}</span>
          <span>{mutation.isPending ? "打开中" : "打开"}</span>
        </button>
        <button
          type="button"
          ref={toggle}
          className="open-toggle"
          disabled={mutation.isPending}
          aria-label={"选择 " + target + " 的打开方式"}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          >
            <path d="m4 6 4 4 4-4" />
          </svg>
        </button>
      </div>
      {expanded && (
        <div className="open-popover" aria-label="打开方式">
          <div className="open-popover-heading">打开方式</div>
          {choices.map((tool) => (
            <button
              type="button"
              key={tool.id}
              className={toolId === tool.id ? "chosen" : ""}
              aria-pressed={toolId === tool.id}
              onClick={() => launch(tool.id)}
            >
              <span className={"tool-mark tool-" + tool.id}>{tool.mark}</span>
              <span>{tool.label}</span>
              {toolId === tool.id && (
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                >
                  <path d="m3 8 3 3 7-7" />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
      {mutation.error && <ErrorState error={mutation.error} />}
    </div>
  );
}
