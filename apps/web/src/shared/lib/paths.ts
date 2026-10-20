export function parentDirectory(filePath: string): string {
  const separator = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (separator < 0) return "";
  if (separator === 0 || (separator === 2 && /^[A-Za-z]:/.test(filePath)))
    return filePath.slice(0, separator + 1);
  return filePath.slice(0, separator);
}
