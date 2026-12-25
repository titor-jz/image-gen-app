"use client";

import { useCallback, useEffect } from "react";
import { toast } from "sonner";
import type { HistoryRecordV5 } from "@/lib/client/db";
import { restoreHistoryRecord } from "@/lib/client/history-restore";
import { catalogForActiveMode, reconcileSelectedModel } from "@/lib/client/routing";
import type { BrowserRuntime } from "@/lib/client/runtime";
import { useConfigStore, useSettingsStore } from "@/lib/client/state";
import { MAX_PROMPT_CHARS } from "@/lib/core/rules";
import { ComposerPanel } from "./ComposerPanel";
import { useRuntime } from "./EngineProvider";
import { Header } from "./Header";
import { ResultPanel } from "./ResultPanel";
import { StudioOverlays } from "./StudioOverlays";
import { StudioStatus } from "./StudioStatus";

export function StudioPage() {
  const { runtime, ready, initError } = useRuntime();

  if (initError) {
    return (
      <div
        role="alert"
        className="mx-auto flex min-h-dvh w-full max-w-[1320px] items-center justify-center px-6 text-sm text-destructive"
      >
        初始化失败：{initError}
      </div>
    );
  }
  if (!ready || !runtime?.engine || !runtime.db) {
    return (
      <div
        role="status"
        className="mx-auto flex min-h-dvh w-full max-w-[1320px] items-center justify-center px-6 text-sm text-muted-foreground"
      >
        正在加载…
      </div>
    );
  }
  return <Workspace runtime={runtime} />;
}

function Workspace({ runtime }: { runtime: BrowserRuntime }) {
  const catalog = useConfigStore((s) => s.catalog);
  const activeId = useConfigStore((s) => s.activeId);
  const profiles = useConfigStore((s) => s.profiles);
  const catalogLoading = useConfigStore((s) => s.catalogLoading);
  const selectedModel = useSettingsStore((s) => s.model);
  const mode = useSettingsStore((s) => s.mode);
  const outputFormat = useSettingsStore((s) => s.outputFormat);

  // ?prompt= 预填（分享链接 / 自测用）；已有草稿时不覆盖。
  useEffect(() => {
    const initialPrompt = new URLSearchParams(window.location.search).get("prompt");
    if (!initialPrompt) return;
    if (useSettingsStore.getState().prompt !== "") return;
    useSettingsStore.getState().setPrompt(initialPrompt.slice(0, MAX_PROMPT_CHARS));
  }, []);

  // 目录刷新 / 模式切换后把不可用的模型选择纠正回首选。
  useEffect(() => {
    const next = reconcileSelectedModel(catalogForActiveMode(catalog, profiles, activeId, mode), selectedModel, catalogLoading, mode, outputFormat);
    if (next !== selectedModel) useSettingsStore.getState().setModel(next);
  }, [catalog, profiles, activeId, catalogLoading, selectedModel, mode, outputFormat]);

  const handleSelectRecord = useCallback(
    (record: HistoryRecordV5, images: Record<string, Blob>) => {
      const out = restoreHistoryRecord(record, images, (results) => {
        runtime.engine!.replaceResults(results);
      });
      if (out.hadReferenceImages) {
        toast.info("已恢复提示词和参数", { description: "历史记录未保存参考图，请重新上传" });
      }
      if (out.missingImageIds.length > 0) {
        toast.error("部分历史图片读取失败", {
          description: `${out.missingImageIds.length} 张图片缺失，已跳过`,
        });
      }
    },
    [runtime],
  );

  return (
    <div className="ui-instrument flex flex-col h-dvh bg-background">
      <Header />
      <main className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1320px] px-6 lg:px-10 pt-7">
          <ComposerPanel runtime={runtime} />
        </div>
        <StudioStatus />
        <div className="mx-auto w-full max-w-[1320px] px-6 lg:px-10 pt-6 pb-[max(2.5rem,env(safe-area-inset-bottom))]">
          <div className="animate-fade-up [animation-delay:120ms]">
            <ResultPanel runtime={runtime} />
          </div>
        </div>
      </main>
      <StudioOverlays runtime={runtime} onSelectRecord={handleSelectRecord} />
    </div>
  );
}

