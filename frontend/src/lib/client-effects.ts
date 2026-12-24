import type { QueryClient } from "@tanstack/react-query";
import { notify } from "../components/Ui.tsx";
import { clearLastActiveSession } from "./chat-draft-store.ts";
import { setThemePreference, type ThemePreference } from "./theme-store.ts";

export type ClientUiEffect =
  | {
      type: "set_theme";
      theme: ThemePreference;
      message?: string;
    }
  | {
      type: "navigate";
      to: string;
      message?: string;
    }
  | {
      type: "team_mode_changed";
      enabled: boolean;
      originChanged?: boolean;
      memberChanged?: boolean;
      member?: string;
      displayName?: string;
      effectiveApiOrigin?: string;
      message?: string;
    }
  | {
      type: "invalidate_queries";
      queryKeys: string[];
      message?: string;
    };

type NavigatorFn = (to: string, options?: { replace?: boolean }) => void;

let registeredNavigator: NavigatorFn | null = null;

export function registerClientNavigator(nav: NavigatorFn | null): () => void {
  registeredNavigator = nav;
  return () => {
    if (registeredNavigator === nav) {
      registeredNavigator = null;
    }
  };
}

export function isClientUiEffect(value: unknown): value is ClientUiEffect {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if (rec.type === "set_theme") {
    return rec.theme === "light" || rec.theme === "dark" || rec.theme === "system";
  }
  if (rec.type === "navigate") {
    return typeof rec.to === "string" && rec.to.startsWith("/") && !rec.to.startsWith("//");
  }
  if (rec.type === "team_mode_changed") {
    return typeof rec.enabled === "boolean";
  }
  if (rec.type === "invalidate_queries") {
    return Array.isArray(rec.queryKeys);
  }
  return false;
}

export function extractClientUiEffects(raw: unknown): ClientUiEffect[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isClientUiEffect);
}

const TEAM_ONLY_QUERY_KEYS = [
  "handoffs",
  "handoff-summary",
  "deploy-watches",
  "members",
  "pipeline-watch-config",
];

function isRemoteEntityDetailPath(pathname: string): boolean {
  return (
    /^\/chat\/.+/.test(pathname) ||
    /^\/requirements\/.+/.test(pathname) ||
    /^\/workspaces\/.+/.test(pathname)
  );
}

export function dispatchClientUiEffects(
  effects: ClientUiEffect[],
  options: {
    queryClient: QueryClient;
    navigate?: NavigatorFn;
    currentPathname?: string;
  },
): void {
  if (!effects.length) return;
  const nav = options.navigate ?? registeredNavigator;
  const pathname =
    options.currentPathname ?? (typeof window !== "undefined" ? window.location.pathname : "/chat");

  for (const effect of effects) {
    if (effect.type === "set_theme") {
      setThemePreference(effect.theme);
      if (effect.message) {
        notify(effect.message, "success", "client-effect-theme");
      }
      continue;
    }

    if (effect.type === "navigate") {
      if (nav && effect.to.startsWith("/") && !effect.to.startsWith("//")) {
        nav(effect.to);
      }
      if (effect.message) {
        notify(effect.message, "success", "client-effect-nav");
      }
      continue;
    }

    if (effect.type === "team_mode_changed") {
      options.queryClient.setQueryData<Record<string, unknown> | undefined>(
        ["local-team"],
        (prev) => {
          if (!prev || typeof prev !== "object") return prev;
          return {
            ...prev,
            enabled: effect.enabled,
            ...(effect.member !== undefined ? { member: effect.member } : {}),
            ...(effect.displayName !== undefined ? { displayName: effect.displayName } : {}),
            ...(effect.effectiveApiOrigin !== undefined
              ? { effectiveApiOrigin: effect.effectiveApiOrigin }
              : {}),
          };
        },
      );
      if (!effect.enabled) {
        for (const key of TEAM_ONLY_QUERY_KEYS) {
          options.queryClient.removeQueries({ queryKey: [key] });
        }
      }
      void options.queryClient.invalidateQueries();
      if (effect.originChanged) {
        clearLastActiveSession();
      }
      if (nav) {
        if (!effect.enabled && pathname.startsWith("/inbox")) {
          nav("/chat", { replace: true });
        } else if (effect.originChanged && isRemoteEntityDetailPath(pathname)) {
          nav("/chat", { replace: true });
        }
      }
      if (effect.message) {
        notify(effect.message, "success", "client-effect-team");
      }
      continue;
    }

    if (effect.type === "invalidate_queries") {
      for (const key of effect.queryKeys) {
        if (typeof key === "string" && key.trim()) {
          void options.queryClient.invalidateQueries({ queryKey: [key.trim()] });
        }
      }
      if (effect.message) {
        notify(effect.message, "success", "client-effect-query");
      }
    }
  }
}
