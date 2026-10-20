import { useParams } from "react-router-dom";
import { VersionList } from "./ReleasePlanning";
import { VersionDetail } from "./VersionDetail.tsx";
export function Versions() {
  const { id } = useParams();
  return id ? <VersionDetail id={id} /> : <VersionList />;
}
