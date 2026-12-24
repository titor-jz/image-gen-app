"use client";

import { Clock, Moon, Settings, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfigStore, useTaskStore } from "@/lib/client/state";
import { useTheme } from "@/lib/client/theme";
import { BalanceChip } from "./BalanceChip";
import { NodeSwitcher } from "./NodeSwitcher";

export function Header() {
  const profiles = useConfigStore((s) => s.profiles);
  const activeId = useConfigStore((s) => s.activeId);
  const setHistoryOpen = useTaskStore((s) => s.setHistoryOpen);
  const setSettingsOpen = useTaskStore((s) => s.setSettingsOpen);
  const { theme, toggleTheme } = useTheme();
  const activeProfile = profiles.find((p) => p.id === activeId) ?? null;
  const hasKey = Boolean(activeProfile?.apiKey.trim());

  return (
    <header className="inst-bar sticky top-0 z-40 bg-background/85 backdrop-blur-md border-b border-border/60 pt-[env(safe-area-inset-top)] min-w-0">
      <div className="mx-auto flex h-[60px] w-full max-w-[1320px] items-center gap-0.5 px-4 sm:px-6 lg:px-10 min-w-0">
        <div className="inst-mono shrink-0 text-[12px] font-semibold tracking-[0.2em] text-foreground">
          {"AI\u00a0IMAGE\u00a0GEN"}
          <span className="ml-3 hidden font-normal tracking-[0.14em] text-muted-foreground sm:inline">
            智能生图
          </span>
        </div>
        <div className="flex-1" />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="shrink-0 gap-2"
          aria-label="历史记录"
          onClick={() => setHistoryOpen(true)}
        >
          <Clock className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">历史</span>
        </Button>
        <NodeSwitcher />
        <BalanceChip profile={activeProfile} className="shrink-0" />
        {hasKey && (
          <span
            title="API Key 已配置"
            className="inst-label hidden shrink-0 items-center gap-1.5 px-2 md:inline-flex"
          >
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-foreground" />
            KEY 就绪
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="press transition-base shrink-0"
          onClick={toggleTheme}
          aria-label="切换主题"
        >
          {theme === "dark" ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="press transition-base shrink-0"
          onClick={() => setSettingsOpen(true)}
          aria-label="设置"
        >
          <Settings className="w-4 h-4" />
        </Button>
      </div>
    </header>
  );
}
