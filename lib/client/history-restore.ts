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
export function restoreHistoryRecord(
  record: HistoryRecordV5,
  images: Record<string, Blob>,
  replaceResults: (results: ClientResult[]) => void
): RestoredHistory {
  useSettingsStore.getState().applyHistorySettings(record);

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
    hadReferenceImages: Array.isArray(record.params.images) && record.params.images.length > 0,
  };
}
