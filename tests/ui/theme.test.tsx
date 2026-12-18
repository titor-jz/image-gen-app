// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeScript } from "@/components/app/ThemeScript";
import { Toaster } from "@/components/ui/sonner";
import {
  THEME_STORAGE_KEY,
  applyTheme,
  readStoredTheme,
  resolveToasterTheme,
  themeInitScript,
  useTheme,
  type Theme,
} from "@/lib/client/theme";

const statusBarSpy = vi.hoisted(() => ({
  setStyle: vi.fn(async () => undefined),
  setBackgroundColor: vi.fn(async () => undefined),
}));

const sonnerSpy = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));

vi.mock("@capacitor/status-bar", () => ({
  StatusBar: {
    setStyle: statusBarSpy.setStyle,
    setBackgroundColor: statusBarSpy.setBackgroundColor,
  },
  Style: { Dark: "DARK", Light: "LIGHT" },
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true },
}));

vi.mock("sonner", () => ({
  Toaster: (props: Record<string, unknown>) => {
    sonnerSpy.props = props;
    return null;
  },
}));

type CapacitorTestWindow = Window & { Capacitor?: { isNativePlatform?: () => boolean } };

function setNativePlatform(native: boolean): void {
  (window as CapacitorTestWindow).Capacitor = { isNativePlatform: () => native };
}

function dispatchStorage(key: string | null, newValue: string | null): void {
  const event = new Event("storage");
  Object.defineProperty(event, "key", { value: key });
  Object.defineProperty(event, "newValue", { value: newValue });
  window.dispatchEvent(event);
}

function resetDomTheme(): void {
  document.documentElement.className = "";
  document.documentElement.style.colorScheme = "";
}

const read = (relativePath: string): string =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

beforeEach(() => {
  localStorage.clear();
  resetDomTheme();
  delete (window as CapacitorTestWindow).Capacitor;
  statusBarSpy.setStyle.mockClear();
  statusBarSpy.setBackgroundColor.mockClear();
  sonnerSpy.props = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  resetDomTheme();
  delete (window as CapacitorTestWindow).Capacitor;
});

describe("themeInitScript", () => {
  it("[UI-14] blocking theme script reads image-gen-theme and restores dark before paint", () => {
    expect(themeInitScript).toContain(THEME_STORAGE_KEY);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    new Function(themeInitScript)();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("[UI-14] themeInitScript falls back to light and clears .dark for missing or invalid storage", () => {
    document.documentElement.classList.add("dark");
    localStorage.setItem(THEME_STORAGE_KEY, "neon");
    new Function(themeInitScript)();
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  it("[UI-14] themeInitScript ignores a throwing localStorage", () => {
    // happy-dom's localStorage proxy survives vi.restoreAllMocks(), so swap
    // the property descriptor and put it back manually in finally.
    const descriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    let reads = 0;
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        reads += 1;
        throw new Error("blocked");
      },
    });
    try {
      expect(() => new Function(themeInitScript)()).not.toThrow();
    } finally {
      if (descriptor) Object.defineProperty(window, "localStorage", descriptor);
    }
    expect(reads).toBe(1);
  });
});

describe("theme utilities", () => {
  it("readStoredTheme 读取合法值，缺失/非法/异常都回落 light", () => {
    expect(readStoredTheme({ getItem: () => "dark" })).toBe("dark");
    expect(readStoredTheme({ getItem: () => "light" })).toBe("light");
    expect(readStoredTheme({ getItem: () => null })).toBe("light");
    expect(readStoredTheme({ getItem: () => "system" })).toBe("light");
    expect(readStoredTheme({ getItem: () => { throw new Error("denied"); } })).toBe("light");
    expect(readStoredTheme()).toBe("light");
  });

  it("applyTheme 在 documentElement 切换 dark 类与 colorScheme", () => {
    applyTheme("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");

    applyTheme("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  it("applyTheme 接受目标 document", () => {
    const other = document.implementation.createHTMLDocument("other");
    applyTheme("dark", other);
    expect(other.documentElement.classList.contains("dark")).toBe(true);
    applyTheme("light", other);
    expect(other.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("resolveToasterTheme 返回明确 light/dark", () => {
    expect(resolveToasterTheme("light")).toBe("light");
    expect(resolveToasterTheme("dark")).toBe("dark");
  });
});

describe("useTheme", () => {
  it("[UI-14] useTheme starts at light for SSR and syncs stored dark after mount", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    function Probe() {
      const { theme } = useTheme();
      return <span>{theme}</span>;
    }
    expect(renderToStaticMarkup(<Probe />)).toContain(">light<");

    const seen: Theme[] = [];
    const { result } = renderHook(() => {
      const value = useTheme();
      seen.push(value.theme);
      return value;
    });
    expect(seen[0]).toBe("light");
    await waitFor(() => expect(result.current.theme).toBe("dark"));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("toggleTheme 切换主题、写入 localStorage 并更新 html.dark", () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("light");

    act(() => result.current.toggleTheme());
    expect(result.current.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");

    act(() => result.current.toggleTheme());
    expect(result.current.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  it("setTheme 持久化后重新挂载可以恢复", async () => {
    const first = renderHook(() => useTheme());
    act(() => first.result.current.setTheme("dark"));
    first.unmount();

    const second = renderHook(() => useTheme());
    await waitFor(() => expect(second.result.current.theme).toBe("dark"));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("挂载时忽略非法存储值", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "neon");
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("同一页面内多个 useTheme 实例共享显式切换", () => {
    const a = renderHook(() => useTheme());
    const b = renderHook(() => useTheme());
    act(() => a.result.current.setTheme("dark"));
    expect(a.result.current.theme).toBe("dark");
    expect(b.result.current.theme).toBe("dark");
  });

  it("[ENG-25] storage event syncs theme across tabs and ignores other keys", () => {
    const { result } = renderHook(() => useTheme());
    act(() => dispatchStorage(THEME_STORAGE_KEY, "dark"));
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    act(() => dispatchStorage("other-key", "light"));
    expect(result.current.theme).toBe("dark");

    act(() => dispatchStorage(THEME_STORAGE_KEY, "light"));
    expect(result.current.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});

describe("Capacitor status bar", () => {
  it("[UI-14] native Capacitor syncs the status bar and stops after unmount", async () => {
    setNativePlatform(true);
    const { result, unmount } = renderHook(() => useTheme());
    await waitFor(() =>
      expect(statusBarSpy.setStyle).toHaveBeenCalledWith({ style: "LIGHT" }),
    );
    expect(statusBarSpy.setBackgroundColor).toHaveBeenCalledWith({ color: "#ffffff" });

    act(() => result.current.setTheme("dark"));
    await waitFor(() =>
      expect(statusBarSpy.setStyle).toHaveBeenLastCalledWith({ style: "DARK" }),
    );
    expect(statusBarSpy.setBackgroundColor).toHaveBeenLastCalledWith({ color: "#0b121a" });

    const callsBeforeUnmount = statusBarSpy.setStyle.mock.calls.length;
    unmount();
    act(() => dispatchStorage(THEME_STORAGE_KEY, "light"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statusBarSpy.setStyle.mock.calls.length).toBe(callsBeforeUnmount);
  });

  it("[UI-14] Web never calls StatusBar", async () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme("dark"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(statusBarSpy.setStyle).not.toHaveBeenCalled();
    expect(statusBarSpy.setBackgroundColor).not.toHaveBeenCalled();
  });
});

describe("Toaster theme", () => {
  it("[ENG-25] Toaster passes the current useTheme theme explicitly", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const { result } = renderHook(() => useTheme());
    const view = render(<Toaster />);
    await waitFor(() => expect(sonnerSpy.props?.theme).toBe("dark"));

    act(() => result.current.setTheme("light"));
    await waitFor(() => expect(sonnerSpy.props?.theme).toBe("light"));
    view.unmount();
  });
});

describe("layout and CSS wiring", () => {
  it("[UI-14] ThemeScript sits in layout head before ApiConfigProvider and children", () => {
    const layout = read("app/layout.tsx");
    expect(layout).toContain("<ThemeScript />");
    expect(layout).toMatch(/<head>\s*<ThemeScript \/>\s*<\/head>/);
    expect(layout.indexOf("<ThemeScript />")).toBeLessThan(layout.indexOf("<ApiConfigProvider"));
    expect(layout.indexOf("<ThemeScript />")).toBeLessThan(layout.indexOf("{children}"));
  });

  it("layout 保留 Geist 字体、metadata 与 viewport", () => {
    const layout = read("app/layout.tsx");
    expect(layout).toContain("Geist_Mono");
    expect(layout).toContain("AI Image Gen");
    expect(layout).toContain("AI 生图");
    expect(layout).toContain("viewportFit");
    expect(layout).toContain('lang="zh-CN"');
  });

  it("[UI-14] ThemeScript renders the inline init script", () => {
    const html = renderToStaticMarkup(<ThemeScript />);
    expect(html).toContain("<script");
    expect(html).toContain("image-gen-theme");
    expect(html).toContain("document.documentElement");
  });

  it("[UI-14][ENG-25] sonner drops next-themes and uses shared useTheme", () => {
    const sonner = read("components/ui/sonner.tsx");
    expect(sonner).not.toContain("next-themes");
    expect(sonner).toContain("@/lib/client/theme");
  });

  it("[UI-27] dark custom variant matches html.dark itself", () => {
    const css = read("app/globals.css");
    expect(css).toContain("@custom-variant dark (&:where(.dark, .dark *));");
    expect(css).not.toContain("@custom-variant dark (&:is(.dark *));");
  });

  it("glass / input-card 不再使用重型 backdrop-blur", () => {
    const css = read("app/globals.css");
    expect(css).not.toContain("backdrop-blur-xl");
    expect(css).not.toContain("backdrop-blur");
  });
});
