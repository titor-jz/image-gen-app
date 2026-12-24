import type { HistoryRecordV5 } from "@/lib/client/db";
import { useSettingsStore, useTaskStore, type ClientResult } from "@/lib/client/state";

export type RestoredHistory = {
  results: ClientResult[];
  missingImageIds: string[];
  hadReferenceImages: boolean;
};

/**
 * 把一条 v5 历史回填到界面：参数走 settings store，图片按原顺序重建，
 * 缺失图片跳过并把 imageId 交给调用方提示。参考图本身从未保存，只提示用户重传。
 */
function applyBananaParams(record: HistoryRecordV5): void {
  const params = record.params;
  const nested =
    params.banana && typeof params.banana === "object"
      ? (params.banana as Record<string, unknown>)
      : {};
  const settings = useSettingsStore.getState();
  const flag = (flat: unknown, nestedKey: string): boolean | undefined => {
    if (typeof flat === "boolean") return flat;
    return typeof nested[nestedKey] === "boolean" ? (nested[nestedKey] as boolean) : undefined;
  };
  const text = (flat: unknown, nestedKey: string): string | undefined => {
    if (typeof flat === "string") return flat;
    return typeof nested[nestedKey] === "string" ? (nested[nestedKey] as string) : undefined;
  };
  const transparent = flag(params.bananaTransparent, "transparent");
  const svgLayer = flag(params.bananaSvgLayer, "svgLayer");
  const brandColor = text(params.bananaBrandColor, "brandColor");
  const brandFont = text(params.bananaBrandFont, "brandFont");
  if (transparent !== undefined) settings.setBananaTransparent(transparent);
  if (svgLayer !== undefined) settings.setBananaSvgLayer(svgLayer);
  if (brandColor !== undefined) settings.setBananaBrandColor(brandColor);
  if (brandFont !== undefined) settings.setBananaBrandFont(brandFont);
}

export function restoreHistoryRecord(
  record: HistoryRecordV5,
  images: Record<string, Blob>,
  replaceResults: (results: ClientResult[]) => void
): RestoredHistory {
  useSettingsStore.getState().applyHistorySettings(record);
  applyBananaParams(record);

  const results: ClientResult[] = [];
  const missingImageIds: string[] = [];
  for (const meta of record.results) {
    const blob = images[meta.imageId];
    if (!blob) {
      missingImageIds.push(meta.imageId);
      continue;
    }
    results.push({ ...meta, blob });
  }
  replaceResults(results);

  useTaskStore.setState({
    viewerId: null,
    repaintResultId: null,
    relayLogResultId: null,
    historyOpen: false,
    error: undefined,
    errorCode: undefined,
  });

  return {
    results,
    missingImageIds,
    hadReferenceImages: record.referenceCount > 0,
  };
}
