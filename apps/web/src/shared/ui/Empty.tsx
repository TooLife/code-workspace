export function Empty({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="empty">
      <span>+</span>
      <h3>{title}</h3>
      <p>{detail}</p>
    </div>
  );
}
