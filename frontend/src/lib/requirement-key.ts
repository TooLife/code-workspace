const SHORT_DRAFT_PATTERN = /^D-(\d+)$/i;

export function isTemporaryRequirementKey(key: string): boolean {
  const trimmed = key.trim();
  return SHORT_DRAFT_PATTERN.test(trimmed) || trimmed.toUpperCase().startsWith("DRAFT-");
}

export function formatDraftKey(number: number): string {
  return `D-${String(Math.max(1, Math.floor(number))).padStart(3, "0")}`;
}

export function nextLocalDraftNumber(keys: Iterable<string>): number {
  let highest = 0;
  for (const key of keys) {
    const match = SHORT_DRAFT_PATTERN.exec(key.trim());
    if (match) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && value > highest) highest = value;
    }
  }
  return highest + 1;
}
