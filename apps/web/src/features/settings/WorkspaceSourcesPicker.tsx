import { useState } from "react";
import { Icon } from "../../shared/ui/Icon.tsx";
import { PathPicker } from "../../shared/ui/PathPicker.tsx";
export function WorkspaceSourcesPicker({ sources }: { sources: string[] }) {
  const [items, setItems] = useState(() =>
    (sources.length ? sources : [""]).map((value, index) => ({ id: `${index}-${value}`, value })),
  );
  return (
    <div className="path-picker-list">
      {items.map((item) => (
        <PathPicker
          key={item.id}
          name="workspaceSources"
          defaultValue={item.value}
          placeholder="选择目录或输入 .code-workspace 文件路径"
          removable={items.length > 1 || Boolean(item.value)}
          onRemove={() => setItems((current) => current.filter((entry) => entry.id !== item.id))}
        />
      ))}
      <button
        className="add-path"
        type="button"
        onClick={() =>
          setItems((current) => [...current, { id: `${Date.now()}-${current.length}`, value: "" }])
        }
      >
        <Icon name="plus" /> 添加路径
      </button>
    </div>
  );
}
