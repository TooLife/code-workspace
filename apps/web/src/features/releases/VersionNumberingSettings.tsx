import { useQuery } from "@tanstack/react-query";
import { api } from "../../shared/api/client";
import { PlanDialog } from "./PlanDialog.tsx";
import { message } from "./release-labels.ts";
import { type Numbering } from "./types.ts";
export function VersionNumberingSettings() {
  const config = useQuery({
    queryKey: ["version-numbering"],
    queryFn: () => api<Numbering>("/settings/version-numbering"),
  });
  return (
    <article id="settings-version-numbering" className="settings-section">
      <div className="settings-copy">
        <h2>版本编号</h2>
        <p>以发布日期组织版本，版本号自动顺延。</p>
      </div>
      <div className="settings-fields">
        {config.data ? (
          <>
            <p>
              初始基准 <strong>{config.data.baseline}</strong>
            </p>
            <p>
              最近已发布 <strong>{config.data.latest}</strong>
            </p>
            <small>末段达到 99 后进位；发布记录产生后基准锁定。</small>
            {!config.data.publishedCount && (
              <PlanDialog operation="baseline" baseline={config.data.baseline} />
            )}
          </>
        ) : (
          <p>{config.error ? message(config.error) : "加载中…"}</p>
        )}
      </div>
    </article>
  );
}
