"use client";

import * as React from "react";
import { ImageIcon, Trash2 } from "lucide-react";
import { useObjectUrl } from "@/lib/client/use-object-url";
import type { ClientDb, HistoryRecordV5 } from "@/lib/client/db";

export type HistoryRowProps = {
  record: HistoryRecordV5;
  db: ClientDb;
  onSelect: (record: HistoryRecordV5) => void;
  onDelete: (record: HistoryRecordV5) => void;
};

/** Loads one small thumbnail blob only; the full image is never read here. */
function Thumbnail({ db, thumbId }: { db: ClientDb; thumbId?: string }) {
  const [loaded, setLoaded] = React.useState<{ thumbId: string; blob: Blob | null } | null>(null);

  React.useEffect(() => {
    if (!thumbId) return;
    let cancelled = false;
    void (async () => {
      let blob: Blob | null = null;
      try {
        blob = await db.getThumbBlob(thumbId);
      } catch {
        blob = null;
      }
      if (!cancelled) setLoaded({ thumbId, blob });
    })();
    return () => {
      cancelled = true;
    };
  }, [db, thumbId]);

  const blob = loaded && loaded.thumbId === thumbId ? loaded.blob : null;
  const url = useObjectUrl(blob);

  if (url) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- object URLs cannot use next/image
      <img
        src={url}
        alt=""
        draggable={false}
        className="size-12 shrink-0 rounded-md border border-border object-cover"
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className="flex size-12 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground"
    >
      <ImageIcon className="size-5" aria-hidden="true" />
    </span>
  );
}

export const HistoryRow = React.memo(function HistoryRow({
  record,
  db,
  onSelect,
  onDelete,
}: HistoryRowProps) {
  const prompt = record.params.prompt ?? "";
  const dateText = React.useMemo(
    () => new Date(record.createdAt).toLocaleString(),
    [record.createdAt]
  );
  const firstResult = record.results[0];
  const thumbId = firstResult ? (firstResult.thumbId ?? firstResult.imageId) : undefined;

  return (
    <div className="flex h-full w-full items-center gap-1 rounded-md pr-1">
      <button
        type="button"
        aria-label={`回填历史：${prompt.slice(0, 12)}`}
        onClick={() => onSelect(record)}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Thumbnail db={db} thumbId={thumbId} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm leading-5 text-foreground">
            {prompt || "（无提示词）"}
          </span>
          <span className="block text-xs leading-4 text-muted-foreground">{dateText}</span>
        </span>
      </button>
      <button
        type="button"
        aria-label={`删除 ${prompt.slice(0, 10)} 的记录`}
        onClick={(event) => {
          event.stopPropagation();
          onDelete(record);
        }}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Trash2 className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
});
