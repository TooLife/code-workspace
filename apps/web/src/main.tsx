import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App";
import { AuthScreen } from "./features/accounts/AuthScreen";
import { AssistantGuide } from "./features/assistant/AssistantGuide.tsx";
import {
  assistantSnapshot,
  checkAssistant,
  clearAssistant,
  initializeAssistant,
  subscribeAssistant,
} from "./features/assistant/controller.ts";
import { AssistantRecoveryNotice } from "./features/assistant/recovery.tsx";
import { assistantTransport } from "./features/assistant/transport.ts";
import { authStatus, logout, type AuthUser } from "./shared/api/client";
import { setApiTransport } from "./shared/api/client.ts";
import { notify, ToastViewport } from "./shared/ui/notifications";
import "./styles.css";

const queryClient = new QueryClient({
  mutationCache: new MutationCache({
    onError: (error) => notify(error instanceof Error ? error.message : "操作失败", "error", error),
  }),
  defaultOptions: { queries: { staleTime: 10_000, retry: 1 } },
});

function Root() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [hasAccount, setHasAccount] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!user) {
      clearAssistant();
      setApiTransport(undefined);
      return;
    }
    initializeAssistant(user.id);
    setApiTransport(assistantTransport);
    const check = () => {
      void checkAssistant(false);
    };
    const timer = setInterval(check, 10_000);
    let previousStatus = assistantSnapshot().status;
    const unsubscribe = subscribeAssistant(() => {
      const next = assistantSnapshot().status;
      if (next === "checking") return;
      if (next !== previousStatus) void queryClient.invalidateQueries();
      previousStatus = next;
    });
    window.addEventListener("focus", check);
    return () => {
      clearInterval(timer);
      unsubscribe();
      window.removeEventListener("focus", check);
      clearAssistant();
      setApiTransport(undefined);
    };
  }, [user?.id]);
  useEffect(() => {
    const showLogin = () => setUser(null);
    window.addEventListener("cwm-login-required", showLogin);
    authStatus()
      .then((status) => {
        setHasAccount(status.hasAccount);
        setUser(status.user);
      })
      .catch((error) => notify(error instanceof Error ? error.message : "无法连接工作台", "error"))
      .finally(() => setReady(true));
    return () => window.removeEventListener("cwm-login-required", showLogin);
  }, []);
  if (!ready) return <main className="page">正在连接工作台…</main>;
  if (!user)
    return (
      <AuthScreen
        status={{ hasAccount, user: null }}
        onDone={(next) => {
          setUser(next);
          setHasAccount(true);
          queryClient.clear();
        }}
      />
    );
  return (
    <>
      <AssistantGuide />
      <AssistantRecoveryNotice />
      <App
        username={user.username}
        onLogout={() => {
          void logout().then(() => {
            setUser(null);
            queryClient.clear();
          });
        }}
      />
    </>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Root />
        <ToastViewport />
      </BrowserRouter>
    </QueryClientProvider>
  </React.StrictMode>,
);
