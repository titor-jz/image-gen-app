"use client";

import { useCallback, useMemo } from "react";
import { toast } from "sonner";
import { ResultGrid, type ResultGridActions } from "@/components/results/ResultGrid";
import {
  downloadBlob,
  downloadZip,
  extOf,
  saveToGallery,
  type GalleryMedia,
} from "@/lib/client/images";
import type { BrowserRuntime } from "@/lib/client/runtime";
import { useConfigStore, useTaskStore, type ClientResult, type GenTaskStatus } from "@/lib/client/state";
import { availableBananaEditTargets, type BananaEditTarget } from "@/lib/core/banana-edit-target";
import { hasRelayLogAccess, resultEditGate } from "@/lib/core/result-edit";
import { useIsCapacitor } from "./EngineProvider";

const TERMINAL: ReadonlySet<GenTaskStatus> = new Set([
  "success",
  "failed",
  "timeout",
  "cancelled",
]);

function errorDescription(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resultFilename(result: ClientResult): string {
  return `ai-image-${result.id}.${extOf(result.mime)}`;
}

function batchZipName(count: number): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `ai-images-${count}-${date}-${time}.zip`;
}

/** Save one image to the device gallery through the Capacitor Media adapter. Throws on failure. */
export async function saveResultToGallery(result: ClientResult): Promise<void> {
  const mod = await import("@capacitor-community/media");
  const media = (mod as unknown as { Media?: GalleryMedia }).Media;
  if (!media) throw new Error("相册插件不可用");
  const cap = (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  const isAndroid = cap?.getPlatform?.() === "android";
  await saveToGallery(result.blob, {
    filename: resultFilename(result),
    albumIdentifier: "AI Image Gen",
    isAndroid,
    media,
  });
}

export function ResultPanel({ runtime }: { runtime: BrowserRuntime }) {
  const results = useTaskStore((s) => s.results);
  const hasRunning = useTaskStore(
    (s) => s.loadingCount > 0 || s.tasks.some((t) => !TERMINAL.has(t.status)),
  );
  const appMode = useIsCapacitor();
  const profiles = useConfigStore((s) => s.profiles);
  const activeId = useConfigStore((s) => s.activeId);
  const catalog = useConfigStore((s) => s.catalog);
  const bananaTargets = useMemo(
    () => availableBananaEditTargets(catalog, profiles, activeId),
    [catalog, profiles, activeId],
  );

  const onPreview = useCallback((id: string) => {
    useTaskStore.getState().openViewer(id);
  }, []);

  const onDownload = useCallback((result: ClientResult) => {
    try {
      downloadBlob(result.blob, resultFilename(result));
    } catch (error) {
      toast.error("下载失败", { description: errorDescription(error) });
    }
  }, []);

  const onSaveToGallery = useCallback((result: ClientResult) => {
    void saveResultToGallery(result).then(
      () => toast.success("已保存到相册"),
      (error) => toast.error("保存到相册失败", { description: errorDescription(error) }),
    );
  }, []);

  const onRemove = useCallback(
    (id: string) => {
      try {
        runtime.engine!.removeResult(id);
        if (useTaskStore.getState().viewerId === id) useTaskStore.getState().closeViewer();
      } catch (error) {
        toast.error("移除失败", { description: errorDescription(error) });
      }
    },
    [runtime],
  );

  const onShowLog = useCallback((id: string) => {
    useTaskStore.getState().openRelayLog(id);
  }, []);

  const onUpscale = useCallback(
    async (id: string, target?: BananaEditTarget) => {
      try {
        await runtime.engine!.upscale(id, target);
      } catch (error) {
        toast.error("放大失败", { description: errorDescription(error) });
      }
    },
    [runtime],
  );

  const hasBananaTarget = bananaTargets.length > 0;
  const editGateFor = useCallback(
    (result: ClientResult) =>
      resultEditGate({ mime: result.mime, hasBananaTarget }),
    [hasBananaTarget],
  );

  const showLogFor = useCallback(
    (result: ClientResult) =>
      hasRelayLogAccess({
        nodeId: typeof result.nodeId === "string" ? result.nodeId : undefined,
        activeId,
        nodes: profiles.map((p) => ({ id: p.id, hasAccessToken: Boolean(p.accessToken?.trim()) })),
      }),
    [activeId, profiles],
  );

  const onRepaint = useCallback((id: string, target?: BananaEditTarget) => {
    useTaskStore.getState().openRepaint(id, target);
  }, []);

  const onRecolor = useCallback((id: string, target?: BananaEditTarget) => {
    useTaskStore.getState().openRecolor(id, target);
  }, []);

  const onLayer = useCallback(
    (id: string, count: 2 | 3 | 4 | 5, target?: BananaEditTarget) => {
      void runtime.engine!.layerResult(id, count, target).catch((error) => {
        toast.error("分层失败，原图已保留", { description: errorDescription(error) });
      });
    },
    [runtime],
  );

  const onDownloadAll = useCallback((items: ClientResult[]) => {
    void downloadZip(
      items.map((item) => ({ blob: item.blob, filename: resultFilename(item) })),
      batchZipName(items.length),
    ).then(
      (out) => toast.success(`已打包下载 ${out.count} 张`),
      (error) => toast.error("批量下载失败", { description: errorDescription(error) }),
    );
  }, []);

  const onSaveAll = useCallback((items: ClientResult[]) => {
    void (async () => {
      let succeeded = 0;
      let failed = 0;
      for (const item of items) {
        try {
          await saveResultToGallery(item);
          succeeded += 1;
        } catch {
          failed += 1;
        }
      }
      if (failed === 0) toast.success(`已保存 ${succeeded} 张到相册`);
      else toast.error(`已保存 ${succeeded} 张，${failed} 张保存失败`);
    })();
  }, []);

  const actions = useMemo<ResultGridActions>(
    () => ({
      onPreview,
      onDownload,
      onSaveToGallery,
      onRemove,
      onShowLog,
      onUpscale,
      onRepaint,
      onRecolor,
      onLayer,
      bananaTargets,
      editGateFor,
      showLogFor,
      onDownloadAll,
      onSaveAll,
    }),
    [
      onPreview,
      onDownload,
      onSaveToGallery,
      onRemove,
      onShowLog,
      onUpscale,
      onRepaint,
      onRecolor,
      onLayer,
      bananaTargets,
      editGateFor,
      showLogFor,
      onDownloadAll,
      onSaveAll,
    ],
  );

  return (
    <ResultGrid
      results={results}
      hasRunning={hasRunning}
      appMode={appMode}
      actions={actions}
    />
  );
}
