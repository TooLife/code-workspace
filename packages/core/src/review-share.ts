/** Remove device-only paths before an explicitly requested report upload. */
export function sharedReviewRecord(value: Record<string, any>): Record<string, any> {
  const paths = new Set<string>();
  function collect(item: unknown) {
    if (!item || typeof item !== "object") return;
    for (const [key, child] of Object.entries(item)) {
      if (typeof child === "string" && child) {
        if (key === "canonical_path") paths.add(child);
        if (key === "workspaceFile") paths.add(child.replace(/[/\\][^/\\]+$/, ""));
      }
      collect(child);
    }
  }
  collect(value);
  const ordered = [...paths].sort((a, b) => b.length - a.length);
  function sanitize(item: any): any {
    if (typeof item === "string")
      return ordered.reduce((text, local) => text.replaceAll(local, "[本机目录]"), item);
    if (Array.isArray(item)) return item.map(sanitize);
    if (!item || typeof item !== "object") return item;
    return Object.fromEntries(
      Object.entries(item)
        .filter(([key]) => key !== "workspaceFile")
        .map(([key, child]) => [key, key === "canonical_path" ? "" : sanitize(child)]),
    );
  }
  const shared = sanitize({
    runId: value.runId,
    result: value.result,
    snapshot: value.snapshot,
    createdAt: value.createdAt,
  });
  // Input originates in the shared database. Preserve its text and hash; only
  // remove historical device paths. Git error strings elsewhere are redacted.
  if (value.snapshot?.input)
    shared.snapshot.input = {
      ...value.snapshot.input,
      mounts: value.snapshot.input.mounts.map((mount: Record<string, unknown>) => ({
        ...mount,
        canonical_path: "",
      })),
    };
  return shared;
}
