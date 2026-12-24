import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useSystemUpdateStatus } from "../api/local.ts";
import { registerClientNavigator } from "../lib/client-effects.ts";
import { FloatingCommandDock } from "./FloatingCommandDock.tsx";
import { ShellActionsContext } from "./ShellContext.tsx";
import { SystemUpdateDialog } from "./SystemUpdateDialog.tsx";
import { ToastViewport } from "./Ui.tsx";

export function AppShell({
  children,
  hideGlobalDock = false,
}: {
  children: ReactNode;
  hideGlobalDock?: boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const updateStatus = useSystemUpdateStatus();
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);

  useEffect(() => registerClientNavigator(navigate), [navigate]);

  const onChat = location.pathname === "/" || location.pathname.startsWith("/chat");
  const updateData = updateStatus.data;

  const shellActions = useMemo(
    () => ({
      openUpdateDialog: () => setUpdateDialogOpen(true),
    }),
    [],
  );

  return (
    <ShellActionsContext.Provider value={shellActions}>
      <div className="app-shell glass-shell">
        <main className={"app-main" + (onChat ? " is-chat-view" : "")}>{children}</main>
        {!hideGlobalDock ? <FloatingCommandDock placement="floating" /> : null}
        {updateData ? (
          <SystemUpdateDialog
            open={updateDialogOpen}
            status={updateData}
            onClose={() => setUpdateDialogOpen(false)}
          />
        ) : null}
        <ToastViewport />
      </div>
    </ShellActionsContext.Provider>
  );
}
