import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../shared/api/client";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
export function RestoreRequirementButton({
  requirement,
}: {
  requirement: { id: string; cancelledAt?: string | null };
}) {
  const client = useQueryClient();
  const restore = useMutation({
    mutationFn: () =>
      api<{ restored: boolean }>("/requirements/" + requirement.id + "/restore", {
        method: "POST",
        body: "{}",
      }),
    onSuccess: () => client.invalidateQueries(),
  });
  if (!requirement.cancelledAt) return null;
  return (
    <>
      <button
        type="button"
        className="archive-restore"
        disabled={restore.isPending}
        onClick={() => restore.mutate()}
      >
        {restore.isPending ? "恢复中…" : "恢复需求"}
      </button>
      {restore.error && <ErrorState error={restore.error} />}
    </>
  );
}
