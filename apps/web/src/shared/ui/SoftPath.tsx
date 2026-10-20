export function SoftPath({ text }: { text: string }) {
  const parts = text.split("/");
  return (
    <code className="soft-path" title={text}>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 ? "/" : ""}
          {part}
          <wbr />
        </span>
      ))}
    </code>
  );
}
