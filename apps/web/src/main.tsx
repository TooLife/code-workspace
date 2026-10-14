import { notify, ToastViewport } from "./notifications";
import React from "react";
import ReactDOM from "react-dom/client";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { SharedGate } from "./SharedMode";
import { App } from "./App";
import { bootstrapSession } from "./api";
import "./styles.css";

const queryClient = new QueryClient({ mutationCache: new MutationCache({ onError: (error) => notify(error instanceof Error ? error.message : "操作失败", "error", error) }), defaultOptions: { queries: { staleTime: 10_000, retry: 1 } } });

bootstrapSession().catch(console.error).finally(() => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode><QueryClientProvider client={queryClient}><BrowserRouter><SharedGate><App /></SharedGate><ToastViewport /></BrowserRouter></QueryClientProvider></React.StrictMode>,
  );
});
