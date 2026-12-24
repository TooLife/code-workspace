import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { ChatPage } from "./pages/chat/ChatPage.tsx";
import { InboxPage } from "./pages/inbox/InboxPage.tsx";
import { RepositoriesPage, RepositoryDetailPage } from "./pages/repositories/RepositoriesPage.tsx";
import { SettingsPage } from "./pages/settings/SettingsPage.tsx";
import { ArchiveCenterPage } from "./pages/versions/ArchiveCenterPage.tsx";
import {
  UnscheduledPage,
  VersionDetailPage,
  VersionsPage,
} from "./pages/versions/VersionsPage.tsx";
import { RequirementDetailPage, RequirementsPage } from "./pages/requirements/RequirementsPage.tsx";
import { WorkspaceDetailPage } from "./pages/workbench/WorkspaceDetailPage.tsx";
import { WorkbenchPage } from "./pages/workbench/WorkbenchPage.tsx";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Navigate to="/chat" replace />} />
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/inbox" element={<InboxPage />} />
          <Route path="/workspaces" element={<WorkbenchPage />} />
          <Route path="/workspaces/:id" element={<WorkspaceDetailPage />} />
          <Route path="/requirements/:id" element={<RequirementDetailPage />} />
          <Route path="/requirements" element={<RequirementsPage />} />
          <Route path="/repositories/:id" element={<RepositoryDetailPage />} />
          <Route path="/repositories" element={<RepositoriesPage />} />
          <Route path="/versions/archives" element={<ArchiveCenterPage />} />
          <Route path="/versions/unscheduled" element={<UnscheduledPage />} />
          <Route path="/versions/:id" element={<VersionDetailPage />} />
          <Route path="/versions" element={<VersionsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/chat" replace />} />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
