import { Link } from "react-router-dom";
import { formatTime } from "../../shared/api/client";
import { Icon } from "../../shared/ui/Icon.tsx";
export function ArchivedNotice({ archivedAt }: { archivedAt?: string | null }) {
  if (!archivedAt) return null;
  return (
    <div className="archive-notice">
      <span>
        <strong>已归档</strong> 当前为只读历史内容 · {formatTime(archivedAt)}
      </span>
      <Link to="/versions/archives">
        前往归档中心恢复版本 <Icon name="arrow" />
      </Link>
    </div>
  );
}
