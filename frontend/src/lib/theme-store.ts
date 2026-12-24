import { useSyncExternalStore } from "react";
import { darkTokens, tokens } from "../design-system/tokens.ts";

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "cwm.appearance.theme";

const LIGHT_THEME_META_COLOR = tokens.colorGlassCanvasStart;
const DARK_THEME_META_COLOR = darkTokens.colorGlassCanvasStart;

const listeners = new Set<() => void>();
let mediaBound = false;
let currentPreference: ThemePreference = readStoredPreference();

function readStoredPreference(): ThemePreference {
  if (typeof window === "undefined") return "light";
  try {
    const raw = window.localStorage?.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // ignore storage errors in restricted contexts
  }
  return "light";
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "light";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveEffectiveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === "system" ? getSystemTheme() : preference;
}

export function applyThemeToDocument(preference: ThemePreference): ResolvedTheme {
  const resolved = resolveEffectiveTheme(preference);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = resolved;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute(
        "content",
        resolved === "dark" ? DARK_THEME_META_COLOR : LIGHT_THEME_META_COLOR,
      );
    }
  }
  return resolved;
}

function ensureSystemMediaListener() {
  if (mediaBound || typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return;
  }
  mediaBound = true;
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onChange = () => {
    if (currentPreference === "system") {
      applyThemeToDocument("system");
      listeners.forEach((listener) => listener());
    }
  };
  if (typeof mq.addEventListener === "function") {
    mq.addEventListener("change", onChange);
  }
}

export function initTheme() {
  currentPreference = readStoredPreference();
  ensureSystemMediaListener();
  applyThemeToDocument(currentPreference);
}

export function getThemePreference(): ThemePreference {
  return currentPreference;
}

export function setThemePreference(next: ThemePreference) {
  currentPreference = next;
  try {
    window.localStorage?.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // ignore storage errors
  }
  ensureSystemMediaListener();
  applyThemeToDocument(next);
  listeners.forEach((listener) => listener());
}

export function toggleLightDarkTheme(): ResolvedTheme {
  const resolved = resolveEffectiveTheme(currentPreference);
  const next: ThemePreference = resolved === "dark" ? "light" : "dark";
  setThemePreference(next);
  return next;
}

export function resetThemeStoreForTests() {
  currentPreference = readStoredPreference();
  applyThemeToDocument(currentPreference);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  ensureSystemMediaListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useThemePreference() {
  const preference = useSyncExternalStore<ThemePreference>(
    subscribe,
    getThemePreference,
    () => "light",
  );
  const resolved = resolveEffectiveTheme(preference);
  return {
    preference,
    resolved,
    setPreference: setThemePreference,
    toggle: toggleLightDarkTheme,
  };
}
