import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client";

export function PathPicker({
  name,
  defaultValue = "",
  placeholder,
  removable = false,
  onRemove,
}: {
  name: string;
  defaultValue?: string;
  placeholder?: string;
  removable?: boolean;
  onRemove?: () => void;
}) {
  const [value, setValue] = useState(defaultValue);
  const picker = useMutation({
    mutationFn: () =>
      api<{ path: string } | undefined>("/dialogs/select-directory", {
        method: "POST",
        body: JSON.stringify({ initialPath: value || undefined }),
      }),
    onSuccess: (selection) => {
      if (selection?.path) setValue(selection.path);
    },
  });
  return (
    <div className="path-picker-wrap">
      <div className="path-picker">
        <input
          name={name}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={placeholder}
        />
        {removable && (
          <button className="path-remove" type="button" onClick={onRemove} aria-label="移除路径">
            ×
          </button>
        )}
        <button
          className="path-select"
          type="button"
          onClick={() => picker.mutate()}
          disabled={picker.isPending}
        >
          {picker.isPending ? "选择中" : "选择目录"}
        </button>
      </div>
      {picker.error && (
        <small className="path-picker-error">{picker.error.message}，也可以直接输入路径</small>
      )}
    </div>
  );
}
