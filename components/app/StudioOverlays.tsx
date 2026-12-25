"use client";

import dynamic from "next/dynamic";
import { useMemo } from "react";
import { toast } from "sonner";
import type { HistoryRecordV5 } from "@/lib/client/db";
import { downloadBlob, extOf } from "@/lib/client/images";
import type { BrowserRuntime } from "@/lib/client/runtime";
import { bananaEditTargetLabel } from "@/lib/core/banana-edit-target";
import { hasRelayLogAccess } from "@/lib/core/result-edit";
import { useConfigStore, useSettingsStore, useTaskStore, type ClientResult } from "@/lib/client/state";
import { catalogForActiveMode, reconcileSelectedModel } from "@/lib/client/routing";
import { useIsCapacitor, useMigrationState } from "./EngineProvider";
import { saveResultToGallery } from "./ResultPanel";

const HistoryDrawer = dynamic(
  () => import("@/components/overlays/HistoryDrawer").then((m) => m.HistoryDrawer),
  { ssr: false, loading: () => null },
);
const SettingsDialog = dynamic(
  () => import("@/components/overlays/SettingsDialog").then((m) => m.SettingsDialog),
  { ssr: false, loading: () => null },
);
const ImageViewer = dynamic(
  () => import("@/components/overlays/ImageViewer").then((m) => m.ImageViewer),
  { ssr: false, loading: () => null },
);
const RegionRepaintDialog = dynamic(
  () => import("@/components/overlays/RegionRepaintDialog").then((m) => m.RegionRepaintDialog),
  { ssr: false, loading: () => null },
);
const HexRecolorDialog = dynamic(
  () => import("@/components/overlays/HexRecolorDialog").then((m) => m.HexRecolorDialog),
  { ssr: false, loading: () => null },
);
const RelayLogDialog = dynamic(
  () => import("@/components/overlays/RelayLogDialog").then((m) => m.RelayLogDialog),
  { ssr: false, loading: () => null },
);

function errorDescription(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function StudioOverlays({
  runtime,
  onSelectRecord,
}: {
  runtime: BrowserRuntime;
  onSelectRecord: (record: HistoryRecordV5, images: Record<string, Blob>) => void;
}) {
  const historyOpen = useTaskStore((s) => s.historyOpen);
  const settingsOpen = useTaskStore((s) => s.settingsOpen);
  const viewerId = useTaskStore((s) => s.viewerId);
  const repaintResultId = useTaskStore((s) => s.repaintResultId);
  const repaintTarget = useTaskStore((s) => s.repaintTarget);
  const repaintReferenceId = useTaskStore((s) => s.repaintReferenceId);
  const recolorResultId = useTaskStore((s) => s.recolorResultId);
  const recolorTarget = useTaskStore((s) => s.recolorTarget);
  const relayLogResultId = useTaskStore((s) => s.relayLogResultId);
  const results = useTaskStore((s) => s.results);
  const profiles = useConfigStore((s) => s.profiles);
  const activeId = useConfigStore((s) => s.activeId);
  const catalog = useConfigStore((s) => s.catalog);
  const catalogLoading = useConfigStore((s) => s.catalogLoading);
  const references = useSettingsStore((s) => s.references);
  const settingsModel = useSettingsStore((s) => s.model);
  const settingsMode = useSettingsStore((s) => s.mode);
  const settingsOutputFormat = useSettingsStore((s) => s.outputFormat);

  const appMode = useIsCapacitor();
  const migration = useMigrationState();

  const repaintResult = useMemo(
    () => results.find((r) => r.id === repaintResultId) ?? null,
    [results, repaintResultId],
  );
  const relayLogResult = useMemo(
    () => results.find((r) => r.id === relayLogResultId) ?? null,
    [results, relayLogResultId],
  );
  const repaintReference = useMemo(
    () => references.find((r) => r.id === repaintReferenceId) ?? null,
    [references, repaintReferenceId],
  );
  const recolorResult = useMemo(
    () => results.find((r) => r.id === recolorResultId) ?? null,
    [results, recolorResultId],
  );
  const effectiveModel = useMemo(
    () => reconcileSelectedModel(catalogForActiveMode(catalog, profiles, activeId, settingsMode), settingsModel, catalogLoading, settingsMode, settingsOutputFormat),
    [catalog, profiles, activeId, settingsModel, catalogLoading, settingsMode, settingsOutputFormat],
  );
  const viewerResult = useMemo(
    () => (viewerId ? results.find((r) => r.id === viewerId) ?? null : null),
    [results, viewerId],
  );
  const viewerCanShowLog = viewerResult
    ? hasRelayLogAccess({
        nodeId: typeof viewerResult.nodeId === "string" ? viewerResult.nodeId : undefined,
        activeId,
        nodes: profiles.map((p) => ({ id: p.id, hasAccessToken: Boolean(p.accessToken?.trim()) })),
      })
    : false;

  const relayProfile = relayLogResult
    ? relayLogResult.nodeId
      ? profiles.find((p) => p.id === relayLogResult.nodeId) ?? null
      : profiles.find((p) => p.id === activeId) ?? null
    : null;
  const relayTarget = relayProfile
    ? {
        baseUrl: relayProfile.baseUrl,
        accessToken: relayProfile.accessToken ?? "",
        proxyUrl: relayProfile.proxyUrl,
      }
    : null;

  function handleDownload(result: ClientResult) {
    try {
      downloadBlob(result.blob, `ai-image-${result.id}.${extOf(result.mime)}`);
    } catch (error) {
      toast.error("下载失败", { description: errorDescription(error) });
    }
  }

  function handleSaveToGallery(result: ClientResult) {
    void saveResultToGallery(result).then(
      () => toast.success("已保存到相册"),
      (error) => toast.error("保存到相册失败", { description: errorDescription(error) }),
    );
  }

  return (
    <>
      {historyOpen && (
        <HistoryDrawer
          open={historyOpen}
          onClose={() => useTaskStore.getState().setHistoryOpen(false)}
          db={runtime.db!}
          onSelectRecord={onSelectRecord}
          migration={migration}
          onRetryMigration={() => {
            void runtime.migration.retry();
          }}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          open={settingsOpen}
          onOpenChange={(open) => useTaskStore.getState().setSettingsOpen(open)}
        />
      )}

      {viewerId && (
        <ImageViewer
          results={results}
          currentId={viewerId}
          appMode={appMode}
          nestedDialogOpen={relayLogResultId !== null}
          onClose={() => useTaskStore.getState().closeViewer()}
          onNavigate={(id) => useTaskStore.getState().openViewer(id)}
          onShowLog={viewerCanShowLog ? (id) => useTaskStore.getState().openRelayLog(id) : undefined}
          onDownload={handleDownload}
          onSaveToGallery={handleSaveToGallery}
        />
      )}

      {repaintResult && (
        <RegionRepaintDialog
          result={repaintResult}
          editTarget={repaintTarget ? bananaEditTargetLabel(repaintTarget) : undefined}
          onClose={() => useTaskStore.getState().closeRepaint()}
          onSubmit={async (mask, instruction, note) => {
            await runtime.engine!.repaint(repaintResult.id, mask, instruction, note, repaintTarget ?? undefined);
          }}
        />
      )}

      {repaintReference && (
        <RegionRepaintDialog
          reference={repaintReference}
          onClose={() => useTaskStore.getState().closeReferenceRepaint()}
          onSubmit={async (mask, instruction, note) => {
            await runtime.engine!.repaintReference({
              reference: repaintReference, model: effectiveModel, mask, instruction, note,
            });
          }}
        />
      )}

      {recolorResult && (
        <HexRecolorDialog
          result={recolorResult}
          editTarget={recolorTarget ? bananaEditTargetLabel(recolorTarget) : undefined}
          onClose={() => useTaskStore.getState().closeRecolor()}
          onSubmit={async (mask, instruction, note) => {
            await runtime.engine!.repaint(recolorResult.id, mask, instruction, note, recolorTarget ?? undefined);
          }}
        />
      )}

      {relayLogResult && (
        <RelayLogDialog
          result={relayLogResult}
          target={relayTarget}
          onClose={() => useTaskStore.getState().closeRelayLog()}
        />
      )}
    </>
  );
}