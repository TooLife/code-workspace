import { type Settings } from "../types.ts";
import { useApiQuery } from "./useApiQuery.ts";
export function useWorkbenchRoot() {
  const settings = useApiQuery<Settings>(["settings"], "/settings");
  return {
    parentFolder: settings.data?.parentFolder ?? "",
    ready: Boolean(settings.data) || settings.isError,
  };
}
