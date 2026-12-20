"use client";

import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { toast } from "sonner";
import { HistoryRow } from "@/components/history/HistoryRow";
import { Modal } from "@/components/overlays/Modal";
import { MAX_HISTORY_RECORDS, type ClientDb, type HistoryRecordV5 } from "@/lib/client/db";

const PAGE_SIZE = 20;
const ROW_HEIGHT = 64;
const OVERSCAN = 4;
const CLEAR_CONFIRM_MS = 3000;
const CAPACITY_WARNING_THRESHOLD = MAX_HISTORY_RECORDS * 0.8;
const INITIAL_RECT = { width: 352, height: 640 };

export type MigrationState = {
  status: "idle" | "running" | "paused" | "done";
  done: number;
  total: number;
};

export type HistoryDrawerProps = {
  open: boolean;
  onClose: () => void;
  db: ClientDb;
  onSelectRecord: (record: HistoryRecordV5, images: Record<string, Blob>) => void | Promise<void>;
  migration?: MigrationState;
  onRetryMigration?: () => void;
};

function dedupeRecords(records: HistoryRecordV5[]): HistoryRecordV5[] {
  const seen = new Set<string>();
  const unique: HistoryRecordV5[] = [];
  for (const record of records) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    unique.push(record);
  }
  return unique;
}

function estimateRowHeight(): number {
  return ROW_HEIGHT;
}

type HistoryPanelProps = {
  db: ClientDb;
  onSelectRecord: HistoryDrawerProps["onSelectRecord"];
  migration?: MigrationState;
  onRetryMigration?: () => void;
};

function HistoryPanel({ db, onSelectRecord, migration, onRetryMigration }: HistoryPanelProps) {
  const [items, setItems] = React.useState<HistoryRecordV5[]>([]);
  const [total, setTotal] = React.useState(0);
  const [loaded, setLoaded] = React.useState(false);
  const [confirmingClear, setConfirmingClear] = React.useState(false);
  const [initialError, setInitialError] = React.useState(false);
  const [nextError, setNextError] = React.useState(false);
  const [retryToken, setRetryToken] = React.useState(0);

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const aliveRef = React.useRef(true);
  const loadingRef = React.useRef(false);
  const exhaustedRef = React.useRef(false);
  const clearingRef = React.useRef(false);
  const selectingRef = React.useRef(false);
  const deletingRef = React.useRef(new Set<string>());
  const clearTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const epochRef = React.useRef(0);
  const dbRef = React.useRef(db);

  React.useEffect(() => {
    dbRef.current = db;
  }, [db]);

  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // The panel is mounted only while the drawer is open, so opening always starts
  // from a pristine first page; closing unmounts it and discards the paging state.
  React.useEffect(() => {
    let cancelled = false;
    const epoch = epochRef.current + 1;
    epochRef.current = epoch;
    loadingRef.current = true;
    exhaustedRef.current = false;
    setLoaded(false);
    setInitialError(false);
    setNextError(false);
    setItems([]);
    setTotal(0);
    void (async () => {
      try {
        const page = await db.listHistoryPage({ offset: 0, limit: PAGE_SIZE });
        if (cancelled || epochRef.current !== epoch) return;
        setItems(dedupeRecords(page.items));
        setTotal(page.total);
      } catch {
        if (cancelled || epochRef.current !== epoch) return;
        setInitialError(true);
        toast.error("加载历史记录失败");
      } finally {
        if (!cancelled && epochRef.current === epoch) {
          loadingRef.current = false;
          setLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [db, retryToken]);

  const loadNextPage = React.useCallback(async () => {
    if (loadingRef.current || exhaustedRef.current) return;
    if (items.length >= total) return;
    const epoch = epochRef.current;
    loadingRef.current = true;
    try {
      const page = await db.listHistoryPage({ offset: items.length, limit: PAGE_SIZE });
      if (!aliveRef.current || epochRef.current !== epoch) return;
      const known = new Set(items.map((item) => item.id));
      const fresh = page.items.filter((item) => !known.has(item.id));
      if (fresh.length === 0) exhaustedRef.current = true;
      setItems((prev) => dedupeRecords([...prev, ...page.items]));
      setTotal(page.total);
      setNextError(false);
    } catch {
      if (!aliveRef.current || epochRef.current !== epoch) return;
      setNextError(true);
      toast.error("加载历史记录失败");
    } finally {
      if (aliveRef.current && epochRef.current === epoch) {
        loadingRef.current = false;
      }
    }
  }, [db, items, total]);

  const getScrollElement = React.useCallback(() => scrollRef.current, []);
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual is required for the virtualized list
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement,
    estimateSize: estimateRowHeight,
    overscan: OVERSCAN,
    initialRect: INITIAL_RECT,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const lastVirtualIndex = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : -1;
  const scrollTop = virtualizer.scrollOffset ?? 0;
  const viewportHeight = virtualizer.scrollRect?.height ?? INITIAL_RECT.height;

  React.useEffect(() => {
    if (!loaded || loadingRef.current || exhaustedRef.current) return;
    if (items.length === 0 || items.length >= total) return;
    if (lastVirtualIndex < items.length - 3) return;
    void loadNextPage();
    // loading is deliberately not a dependency: a failed load must not immediately
    // re-trigger itself; the next scroll range change retries it instead.
  }, [loaded, items.length, total, lastVirtualIndex, loadNextPage]);

  const handleSelect = React.useCallback(
    async (record: HistoryRecordV5) => {
      if (selectingRef.current) return;
      selectingRef.current = true;
      try {
        const full = await db.getHistoryRecord(record.id);
        if (!aliveRef.current) return;
        if (!full) {
          toast.error("这条历史记录已不存在");
          return;
        }
        const entries = await Promise.all(
          full.results.map(async (result) => {
            const blob = await db.getImageBlob(result.imageId);
            return [result.imageId, blob] as const;
          })
        );
        if (!aliveRef.current) return;
        const images: Record<string, Blob> = {};
        for (const [imageId, blob] of entries) {
          if (!blob) {
            toast.error("读取历史图片失败，请重试");
            return;
          }
          images[imageId] = blob;
        }
        await onSelectRecord(full, images);
      } catch {
        if (aliveRef.current) toast.error("回填历史记录失败");
      } finally {
        selectingRef.current = false;
      }
    },
    [db, onSelectRecord]
  );

  const handleDelete = React.useCallback(
    (record: HistoryRecordV5) => {
      if (deletingRef.current.has(record.id)) return;
      deletingRef.current.add(record.id);
      void (async () => {
        try {
          await db.deleteHistory(record.id);
          if (!aliveRef.current || dbRef.current !== db) return;
          epochRef.current += 1;
          loadingRef.current = false;
          setNextError(false);
          setItems((prev) => prev.filter((item) => item.id !== record.id));
          setTotal((prev) => Math.max(0, prev - 1));
        } catch {
          if (aliveRef.current && dbRef.current === db) toast.error("删除历史记录失败");
        } finally {
          deletingRef.current.delete(record.id);
        }
      })();
    },
    [db]
  );

  const clearConfirmTimer = React.useCallback(() => {
    if (clearTimerRef.current !== null) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => clearConfirmTimer, [clearConfirmTimer]);

  const handleClearClick = React.useCallback(() => {
    if (clearingRef.current) return;
    if (!confirmingClear) {
      setConfirmingClear(true);
      clearConfirmTimer();
      clearTimerRef.current = setTimeout(() => {
        clearTimerRef.current = null;
        if (aliveRef.current) setConfirmingClear(false);
      }, CLEAR_CONFIRM_MS);
      return;
    }
    clearConfirmTimer();
    setConfirmingClear(false);
    clearingRef.current = true;
    void (async () => {
      try {
        await db.clearHistory();
        if (!aliveRef.current || dbRef.current !== db) return;
        epochRef.current += 1;
        exhaustedRef.current = true;
        loadingRef.current = false;
        setNextError(false);
        setItems([]);
        setTotal(0);
        setLoaded(true);
      } catch {
        if (aliveRef.current) toast.error("清空历史记录失败");
      } finally {
        clearingRef.current = false;
      }
    })();
  }, [db, confirmingClear, clearConfirmTimer]);

  const showCapacityWarning = total >= CAPACITY_WARNING_THRESHOLD;
  const isRunning = migration?.status === "running";
  const isPaused = migration?.status === "paused";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {loaded ? `共 ${total} 条` : "加载中…"}
        </span>
        <button
          type="button"
          onClick={handleClearClick}
          className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {confirmingClear ? "再点一次确认" : "清除历史"}
        </button>
      </div>

      {isRunning && migration ? (
        <p className="rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground">
          {`正在迁移旧历史（${migration.done}/${migration.total}）`}
        </p>
      ) : null}
      {isPaused && migration ? (
        <div className="flex items-center justify-between gap-2 rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground">
          <p>{`存储空间不足，旧历史迁移暂停（${migration.done}/${migration.total}）`}</p>
          {onRetryMigration ? (
            <button
              type="button"
              onClick={onRetryMigration}
              className="shrink-0 rounded-md border border-border px-2 py-0.5 text-foreground hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              重试迁移
            </button>
          ) : null}
        </div>
      ) : null}
      {showCapacityWarning ? (
        <p className="px-1 text-xs text-amber-600 dark:text-amber-400">
          {`已存 ${total} 条，上限 ${MAX_HISTORY_RECORDS} 条，超出后自动删最旧的`}
        </p>
      ) : null}

      <div
        ref={scrollRef}
        data-slot="history-scroll"
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        {!loaded ? (
          <p className="px-2 py-6 text-center text-sm text-muted-foreground">加载中…</p>
        ) : null}
        {loaded && initialError ? (
          <div className="flex flex-col items-center gap-2 px-2 py-6 text-sm text-muted-foreground">
            <p>加载历史记录失败</p>
            <button
              type="button"
              onClick={() => setRetryToken((token) => token + 1)}
              className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              重试
            </button>
          </div>
        ) : null}
        {loaded && !initialError && items.length === 0 ? (
          <p className="px-2 py-6 text-center text-sm text-muted-foreground">暂无历史记录</p>
        ) : null}
        {items.length > 0 ? (
          <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
            {virtualItems.map((virtualItem) => {
              const record = items[virtualItem.index];
              if (!record) return null;
              // Only hydrate rows that can actually be seen; the surrounding
              // overscan slots stay as cheap empty spacers until they scroll in.
              const visible =
                virtualItem.start < scrollTop + viewportHeight && virtualItem.end > scrollTop;
              return (
                <div
                  key={record.id}
                  data-index={virtualItem.index}
                  className="absolute left-0 top-0 w-full"
                  style={{
                    height: virtualItem.size,
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                >
                  {visible ? (
                    <HistoryRow
                      record={record}
                      db={db}
                      onSelect={handleSelect}
                      onDelete={handleDelete}
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {nextError ? (
          <div className="flex items-center justify-center gap-2 px-2 py-2 text-xs text-muted-foreground">
            <span>加载更多失败</span>
            <button
              type="button"
              onClick={() => void loadNextPage()}
              className="rounded-md border border-border px-2 py-0.5 text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              重试
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function HistoryDrawer({
  open,
  onClose,
  db,
  onSelectRecord,
  migration,
  onRetryMigration,
}: HistoryDrawerProps) {
  return (
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      placement="left"
      title="对话列表"
      ariaLabel="历史记录"
      contentClassName="flex min-h-0 flex-1 flex-col"
    >
      {open ? (
        <HistoryPanel
          db={db}
          onSelectRecord={onSelectRecord}
          migration={migration}
          onRetryMigration={onRetryMigration}
        />
      ) : null}
    </Modal>
  );
}
