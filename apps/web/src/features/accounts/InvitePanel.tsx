import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, formatTime } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function InvitePanel() {
  const client = useQueryClient();
  const invites = useQuery({
    queryKey: ["invites"],
    queryFn: () =>
      api<
        Array<{
          code: string;
          createdAt: string;
          usedAt: string | null;
          createdBy: string;
          usedBy: string | null;
        }>
      >("/auth/invites"),
  });
  const create = useMutation({
    mutationFn: () => api("/auth/invites", { method: "POST", body: "{}" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["invites"] });
    },
  });
  return (
    <article id="settings-invites" className="settings-section">
      <div className="settings-copy">
        <h2>邀请码</h2>
        <p>生成后保存在这里，注册时使用一次。</p>
      </div>
      <div className="settings-fields">
        <button type="button" disabled={create.isPending} onClick={() => create.mutate()}>
          {create.isPending ? "生成中…" : "生成邀请码"}
        </button>
        {create.error && <ErrorState error={create.error} />}
        {invites.data?.map((invite) => (
          <p key={invite.code}>
            <code>{invite.code}</code> · {formatTime(invite.createdAt)} ·{" "}
            {invite.usedAt ? "已使用" + (invite.usedBy ? " · " + invite.usedBy : "") : "未使用"}
          </p>
        ))}
        {!invites.data?.length && <p>还没有邀请码</p>}
      </div>
    </article>
  );
}
