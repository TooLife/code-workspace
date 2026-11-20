import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, formatTime } from "../../shared/api/client";

type CommitPage = {
  commits: Array<{
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    authoredAt: string;
  }>;
  total: number;
  hasMore: boolean;
  branch: string;
  baseRef: string;
  baseUpdatedAt?: string;
  unavailable?: string;
};

export function WorkspaceCommits({
  workspaceId,
  mountIndex,
  mountKey,
  compareBranch,
  remote = false,
}: {
  workspaceId: string;
  mountIndex: number;
  mountKey: string;
  compareBranch: string;
  remote?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const client = useQueryClient();
  const queryKey = ["workspace-commits", workspaceId, mountIndex, mountKey];
  const result = useInfiniteQuery({
    queryKey,
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api<CommitPage>(
        `/workspaces/${workspaceId}/repositories/${mountIndex}/commits?offset=${pageParam}`,
      ),
    getNextPageParam: (last, pages) =>
      last.hasMore ? pages.reduce((sum, page) => sum + page.commits.length, 0) : undefined,
    refetchInterval: 10_000,
  });
  const first = result.data?.pages[0];
  const commits = result.data?.pages.flatMap((page) => page.commits) ?? [];
  const shown = expanded ? commits : commits.slice(0, 3);
  async function refresh() {
    setRefreshing(true);
    setRefreshError(false);
    try {
      await client.cancelQueries({ queryKey });
      const page = await api<CommitPage>(
        `/workspaces/${workspaceId}/repositories/${mountIndex}/commits?offset=0&refresh=true`,
      );
      client.setQueryData(queryKey, { pages: [page], pageParams: [0] });
    } catch {
      setRefreshError(true);
    } finally {
      setRefreshing(false);
    }
  }
  return (
    <section className="mount-commits" aria-label="提交记录">
      <div className="mount-commits-heading">
        <strong>提交记录{first && !first.unavailable && <small>{first.total}</small>}</strong>
        <span
          title={
            first?.baseUpdatedAt ? `对比分支同步于 ${formatTime(first.baseUpdatedAt)}` : undefined
          }
        >
          {remote ? "远端分支相对 " : "相对 "}
          <code>{first?.baseRef || "origin/" + compareBranch}</code>
        </span>
        <button
          type="button"
          className="commit-refresh"
          disabled={refreshing || result.isFetching}
          onClick={refresh}
        >
          {refreshing ? "正在同步…" : "刷新"}
        </button>
      </div>
      {refreshError && <p>刷新失败，请稍后重试。</p>}
      {result.isPending ? (
        <p>正在读取提交…</p>
      ) : result.error ? (
        <p>读取提交失败，请稍后重试。</p>
      ) : first?.unavailable ? (
        <p>{first.unavailable}</p>
      ) : !commits.length ? (
        <p>暂无相对基线新增的提交</p>
      ) : (
        <>
          <ul>
            {shown.map((commit) => (
              <li key={commit.hash}>
                <code title={commit.hash}>{commit.shortHash}</code>
                <span className="commit-subject" title={commit.subject}>
                  {commit.subject}
                </span>
                <span className="commit-author" title={commit.author}>
                  {commit.author}
                </span>
                <time dateTime={commit.authoredAt}>{formatTime(commit.authoredAt)}</time>
              </li>
            ))}
          </ul>
          <div className="mount-commits-actions">
            {first && first.total > 3 && (
              <button type="button" onClick={() => setExpanded((value) => !value)}>
                {expanded ? "收起" : `查看全部 ${first.total} 条提交`}
              </button>
            )}
            {expanded && result.hasNextPage && (
              <button
                type="button"
                disabled={result.isFetchingNextPage}
                onClick={() => result.fetchNextPage()}
              >
                {result.isFetchingNextPage ? "正在加载…" : "加载更多提交"}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
