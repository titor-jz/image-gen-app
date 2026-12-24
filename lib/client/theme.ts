import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "image-gen-theme";

type ThemeSubscriber = (theme: Theme) => void;

const subscribers = new Set<ThemeSubscriber>();

function parseStoredTheme(value: string | null | undefined): Theme {
  return value === "dark" ? "dark" : "light";
}

function notifyTheme(theme: Theme): void {
  for (const subscriber of subscribers) subscriber(theme);
}

/** Reads the persisted preference. Anything unusable falls back to light. */
export function readStoredTheme(storage?: Pick<Storage, "getItem">): Theme {
  try {
    const source =
      storage ??
      (typeof window === "undefined" ? undefined : window.localStorage);
    if (!source) return "light";
    return parseStoredTheme(source.getItem(THEME_STORAGE_KEY));
  } catch {
    return "light";
  }
}

/** Applies the theme to the root element so Tailwind's dark variant matches it. */
export function applyTheme(theme: Theme, doc?: Document): void {
  const target = doc ?? (typeof document === "undefined" ? undefined : document);
  if (!target) return;
  target.documentElement.classList.toggle("dark", theme === "dark");
  target.documentElement.style.colorScheme = theme;
}

/** Sonner needs an explicit light/dark value; it cannot read CSS variables. */
export function resolveToasterTheme(theme: Theme): Theme {
  return theme === "dark" ? "dark" : "light";
}

/**
 * Runs in <head> before first paint (see ThemeScript). Keep this tiny and
 * self-contained; it intentionally duplicates the storage key literal.
 */
export const themeInitScript =
  '(function(){try{var d=localStorage.getItem("image-gen-theme")==="dark";document.documentElement.classList.toggle("dark",d);document.documentElement.style.colorScheme=d?"dark":"light";}catch(e){}})();';

const STATUS_BAR_BACKGROUND: Record<Theme, string> = {
  light: "#ffffff",
  dark: "#0b121a",
};

type CapacitorWindow = Window & {
  Capacitor?: { isNativePlatform?: () => boolean };
};

function isNativePlatform(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return (
      (window as CapacitorWindow).Capacitor?.isNativePlatform?.() === true
    );
  } catch {
    return false;
  }
}

export function useTheme(): {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
} {
  // SSR and the first client render always agree on "light". The blocking
  // themeInitScript has already put the real theme onto <html>; this effect
  // then hydrates React state to match it without a hydration mismatch.
  const [theme, setThemeState] = useState<Theme>("light");

  useEffect(() => {
    const stored = readStoredTheme();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrate from localStorage after mount; ThemeScript already applied the class pre-paint
    setThemeState(stored);
    applyTheme(stored);

    const subscriber: ThemeSubscriber = (next) => setThemeState(next);
    subscribers.add(subscriber);

    const onStorage = (event: StorageEvent): void => {
      if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
      const next =
        event.key === null ? readStoredTheme() : parseStoredTheme(event.newValue);
      setThemeState(next);
      applyTheme(next);
    };
    window.addEventListener("storage", onStorage);

    return () => {
      subscribers.delete(subscriber);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  // Capacitor-only: keep the native status bar in step with the theme.
  // Dynamic import keeps the plugin out of the Web bundle's critical path.
  useEffect(() => {
    if (!isNativePlatform()) return;

    let cancelled = false;
    void (async () => {
      try {
        const { StatusBar, Style } = await import("@capacitor/status-bar");
        if (cancelled) return;
        await StatusBar.setStyle({
          style: theme === "dark" ? Style.Dark : Style.Light,
        });
        if (cancelled) return;
        await StatusBar.setBackgroundColor({
          color: STATUS_BAR_BACKGROUND[theme],
        });
      } catch {
        // The plugin can reject (e.g. edge-to-edge cannot set a color).
        // Never let a native decoration break the web theme.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    const value: Theme = next === "dark" ? "dark" : "light";
    setThemeState(value);
    applyTheme(value);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, value);
    } catch {
      // Private mode / full quota: the in-memory theme still applies.
    }
    notifyTheme(value);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(theme === "dark" ? "light" : "dark");
  }, [theme, setTheme]);

  return { theme, setTheme, toggleTheme };
}
