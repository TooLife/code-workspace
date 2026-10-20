import { useParams } from "react-router-dom";
import { RequirementDetail } from "./RequirementDetail.tsx";
import { RequirementsList } from "./RequirementsList.tsx";
export function Requirements() {
  const { id } = useParams();
  if (id) return <RequirementDetail id={id} />;
  return <RequirementsList />;
}
