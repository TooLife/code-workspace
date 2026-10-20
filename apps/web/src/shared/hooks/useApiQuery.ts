import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";

export function useApiQuery<T>(key: string[], url: string, enabled = true) {
  return useQuery({ queryKey: key, queryFn: () => api<T>(url), enabled });
}
