import { useEffect } from "react";
import { notify } from "./notifications";

export function ErrorState({ error }: { error: unknown }) {
  useEffect(() => {
    notify(error instanceof Error ? error.message : "加载失败", "error", error);
  }, [error]);
  return null;
}
