import { Navigate, Route, Routes } from "react-router-dom";
import { Shell } from "./app/Shell.tsx";
import { ArchiveCenter } from "./features/archive/ArchiveCenter.tsx";
import { UnscheduledVersion } from "./features/releases/UnscheduledVersion.tsx";
import { Versions } from "./features/releases/Versions.tsx";
import { Repositories } from "./features/repositories/Repositories.tsx";
import { Requirements } from "./features/requirements/Requirements.tsx";
import { SettingsPage } from "./features/settings/SettingsPage.tsx";
import { WorkspaceDetail } from "./features/workspaces/WorkspaceDetail.tsx";
import { WorkspaceList } from "./features/workspaces/WorkspaceList.tsx";
export function App({ username, onLogout }: { username?: string; onLogout?: () => void } = {}) {
  return (
    <Shell username={username} onLogout={onLogout}>
      <Routes>
        <Route path="/" element={<Navigate to="/versions" replace />} />
        <Route path="/workspaces" element={<WorkspaceList />} />
        <Route path="/workspaces/:id" element={<WorkspaceDetail />} />
        <Route path="/requirements" element={<Requirements />} />
        <Route path="/requirements/:id" element={<Requirements />} />
        <Route path="/versions" element={<Versions />} />
        <Route path="/versions/unscheduled" element={<UnscheduledVersion />} />
        <Route path="/versions/archives" element={<ArchiveCenter />} />
        <Route path="/versions/:id" element={<Versions />} />
        <Route path="/repositories" element={<Repositories />} />
        <Route path="/repositories/:id" element={<Repositories />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/versions" replace />} />
      </Routes>
    </Shell>
  );
}
