export function presentedWorkspace(_workspaceFile: string): {
  kind: "local" | "virtual";
  filePath: string;
  storedPath: string;
} {
  const storedPath = "";
  return {
    kind: "virtual",
    filePath: "",
    storedPath,
  };
}
