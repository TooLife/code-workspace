const SHORT_DRAFT_PATTERN = /^D-(\d+)$/i;

export function isTemporaryRequirementKey(key: string): boolean {
  const trimmed = key.trim();
  return SHORT_DRAFT_PATTERN.test(trimmed) || trimmed.toUpperCase().startsWith("DRAFT-");
}
