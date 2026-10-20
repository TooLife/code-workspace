import { Icon } from "./Icon.tsx";
export function Search({
  value,
  onChange,
  placeholder,
  showShortcut = true,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  showShortcut?: boolean;
}) {
  return (
    <label className="search">
      <Icon name="search" />
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
      {showShortcut && <kbd>⌘ K</kbd>}
    </label>
  );
}
