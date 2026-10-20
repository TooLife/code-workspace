import { useQuery } from "@tanstack/react-query";
import { api } from "../../shared/api/client";
import { type Repository } from "../../shared/types.ts";
export function RepositoryRemoteAddress({ repository }: { repository: Repository }) {
  const detail = useQuery({
    queryKey: ["repository", repository.id],
    queryFn: () => api<Repository>("/repositories/" + repository.id),
    enabled: !repository.remoteUrl && Boolean(repository.path),
  });
  const address = repository.remoteUrl || detail.data?.remoteUrl;
  return (
    <p title={address || undefined}>
      {address ||
        (detail.isFetching
          ? "正在读取远程地址…"
          : detail.error
            ? "远程地址读取失败"
            : "尚未配置远程地址")}
    </p>
  );
}
