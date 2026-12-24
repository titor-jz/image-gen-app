// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HistoryRow } from "@/components/history/HistoryRow";
import { HistoryDrawer, type MigrationState } from "@/components/overlays/HistoryDrawer";
import {
  MAX_HISTORY_RECORDS,
  type ClientDb,
  type HistoryPageOptions,
  type HistoryRecordV5,
  type ResultMeta,
} from "@/lib/client/db";
import { perfLatencyBudget, reportPerf } from "../helpers/perf-report";

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));

const VIEWPORT_HEIGHT = 640;
const VIEWPORT_WIDTH = 352;
const ROW_HEIGHT = 64;
const BASE_TIME = Date.UTC(2026, 0, 1, 12, 0, 0);

const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");

// happy-dom has no layout engine: give every element a predictable viewport so the
// virtualizer can calculate its 640px tall window and only render visible rows.
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => VIEWPORT_HEIGHT,
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => VIEWPORT_WIDTH,
  });
  toastMock.error.mockClear();
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  toastMock.error.mockClear();
  if (originalClientHeight) {
    Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  }
  if (originalClientWidth) {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  }
});

function promptFor(i: number): string {
  return `历史提示词 #${String(i).padStart(3, "0")}`;
}

function makeRecord(i: number, images = 4): HistoryRecordV5 {
  const id = `rec-${i}`;
  const prompt = promptFor(i);
  const createdAt = BASE_TIME + i * 60_000;
  const results: ResultMeta[] = Array.from({ length: images }, (_, j) => ({
    id: `${id}-result-${j}`,
    imageId: `${id}-image-${j}`,
    thumbId: `${id}-thumb-${j}`,
    mime: "image/png",
    prompt,
    model: "gpt-image-2",
    size: "1:1",
    createdAt,
  }));
  return {
    id,
    params: { prompt, model: "gpt-image-2" },
    results,
    createdAt,
    mode: "standard",
    referenceCount: 0,
  };
}

function makeRecords(count: number, images = 4): HistoryRecordV5[] {
  return Array.from({ length: count }, (_, i) => makeRecord(i, images));
}

type FakeDbState = {
  records: HistoryRecordV5[];
  total: number;
  listError: Error | null;
  recordError: Error | null;
  recordOverride: HistoryRecordV5 | null | undefined;
  imageError: Error | null;
  missingImageIds: Set<string>;
  nullThumbIds: Set<string>;
  deleteError: Error | null;
  clearError: Error | null;
  metadataBytes: number;
};

type FakeDbCalls = {
  listHistoryPage: HistoryPageOptions[];
  getHistoryRecord: string[];
  getImageBlob: string[];
  getThumbBlob: string[];
  deleteHistory: string[];
  clearHistory: unknown[][];
};

function createFakeDb(records: HistoryRecordV5[], total = records.length) {
  const calls: FakeDbCalls = {
    listHistoryPage: [],
    getHistoryRecord: [],
    getImageBlob: [],
    getThumbBlob: [],
    deleteHistory: [],
    clearHistory: [],
  };
  const state: FakeDbState = {
    records,
    total,
    listError: null,
    recordError: null,
    recordOverride: undefined,
    imageError: null,
    missingImageIds: new Set<string>(),
    nullThumbIds: new Set<string>(),
    deleteError: null,
    clearError: null,
    metadataBytes: 0,
  };

  const fake = {
    async listHistoryPage(opts: HistoryPageOptions) {
      calls.listHistoryPage.push({ ...opts });
      if (state.listError) {
        const error = state.listError;
        state.listError = null;
        throw error;
      }
      const items = state.records.slice(opts.offset, opts.offset + opts.limit);
      state.metadataBytes += new TextEncoder().encode(JSON.stringify({ items, total: state.total })).length;
      return { items, total: state.total };
    },
    async getHistoryRecord(id: string) {
      calls.getHistoryRecord.push(id);
      if (state.recordError) {
        const error = state.recordError;
        state.recordError = null;
        throw error;
      }
      if (state.recordOverride !== undefined) return state.recordOverride;
      return state.records.find((record) => record.id === id) ?? null;
    },
    async getImageBlob(id: string) {
      calls.getImageBlob.push(id);
      if (state.imageError) {
        const error = state.imageError;
        state.imageError = null;
        throw error;
      }
      if (state.missingImageIds.has(id)) return null;
      return new Blob([`full:${id}`], { type: "image/png" });
    },
    async getThumbBlob(id: string) {
      calls.getThumbBlob.push(id);
      if (state.nullThumbIds.has(id)) return null;
      return new Blob([`thumb:${id}`], { type: "image/png" });
    },
    async deleteHistory(id: string) {
      calls.deleteHistory.push(id);
      if (state.deleteError) {
        const error = state.deleteError;
        state.deleteError = null;
        throw error;
      }
      state.records = state.records.filter((record) => record.id !== id);
      state.total = Math.max(0, state.total - 1);
    },
    async clearHistory(...args: unknown[]) {
      calls.clearHistory.push(args);
      if (state.clearError) {
        const error = state.clearError;
        state.clearError = null;
        throw error;
      }
      state.records = [];
      state.total = 0;
    },
  };

  return { db: fake as unknown as ClientDb, state, calls };
}

async function flushUi() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function historyButtons() {
  return screen.queryAllByRole("button", { name: /^回填历史：/ });
}

/** Cheap presence probe for the timed loop; role queries are much slower in happy-dom. */
function historyRowsInDom(): number {
  return document.querySelectorAll('[aria-label^="回填历史："]').length;
}

function scrollElement(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-slot="history-scroll"]');
  if (!element) throw new Error("history scroll container is missing");
  return element;
}

async function scrollToRow(index: number) {
  const element = scrollElement();
  element.scrollTop = index * ROW_HEIGHT;
  fireEvent.scroll(element);
  await flushUi();
}

function percentile95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}


describe("HistoryDrawer / HistoryRow", () => {
  it("[UI-01][P-02] opening H2 (120 records x 4 images) renders only visible rows and never reads full images or base64", async () => {
    const records = makeRecords(120, 4);
    records[0].results[0] = { ...records[0].results[0], b64_json: "b64_json-should-not-render" } as ResultMeta;
    const { db, calls } = createFakeDb(records);
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();

    const rows = historyButtons();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(40);
    expect(document.body.innerHTML).not.toMatch(/data:image|b64_json/);
    expect(calls.getImageBlob).toHaveLength(0);
    expect(calls.listHistoryPage).toHaveLength(1);
    expect(calls.listHistoryPage[0]).toStrictEqual({ offset: 0, limit: 20 });
    expect(calls.getThumbBlob.length).toBeGreaterThan(0);
    expect(calls.getThumbBlob.length).toBeLessThanOrEqual(rows.length);
    const visibleThumbs = new Set(calls.getThumbBlob);
    expect(visibleThumbs.has("rec-119-thumb-0")).toBe(false);
    expect(calls.getImageBlob).toHaveLength(0);
  });

  it("[ENG-22] never uses legacy full-history read APIs", () => {
    const source = readFileSync("components/overlays/HistoryDrawer.tsx", "utf8");
    expect(source).not.toMatch(/getAllHistory|getAll\s*\(/);
    expect(source).toContain("listHistoryPage");
  });

  it("[P-01] H1 first open p95 ≤ 150ms over 20 opens", async () => {
    const { db } = createFakeDb(makeRecords(20, 4));
    const openToFirstPage = async () => {
      const startedAt = performance.now();
      const { unmount } = render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
      // Stop the clock once the page rows are readable; thumbnail loading is separate work.
      for (let i = 0; i < 20 && historyRowsInDom() === 0; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      const elapsed = performance.now() - startedAt;
      expect(historyButtons().length).toBeGreaterThan(0);
      unmount();
      return elapsed;
    };
    // Warm up the module graph and JIT outside the measured samples.
    for (let i = 0; i < 2; i += 1) await openToFirstPage();
    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) samples.push(await openToFirstPage());
    console.log("PERF-P01", percentile95(samples).toFixed(1), "samples", samples.map((n) => Math.round(n)).join(","));
    reportPerf("P-01", {
      p95Ms: Number(percentile95(samples).toFixed(3)),
      samplesMs: samples.map((n) => Number(n.toFixed(3))),
    });
    expect(percentile95(samples)).toBeLessThanOrEqual(perfLatencyBudget(150));
  }, 30_000);

  it("[P-02] H2 first open p95 ≤ 200ms and the metadata read stays under 1MB", async () => {
    const { db, state } = createFakeDb(makeRecords(120, 4));
    const samples: number[] = [];
    let largestRead = 0;
    const heapBefore = process.memoryUsage().heapUsed;
    for (let i = 0; i < 20; i += 1) {
      state.metadataBytes = 0;
      const startedAt = performance.now();
      const { unmount } = render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
      for (let tick = 0; tick < 20 && historyRowsInDom() === 0; tick += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      samples.push(performance.now() - startedAt);
      expect(historyButtons().length).toBeGreaterThan(0);
      largestRead = Math.max(largestRead, state.metadataBytes);
      unmount();
    }
    const heapDeltaBytes = Math.max(0, process.memoryUsage().heapUsed - heapBefore);
    console.log("PERF-P02", percentile95(samples).toFixed(1), "samples", samples.map((n) => Math.round(n)).join(","));
    reportPerf("P-02", {
      p95Ms: Number(percentile95(samples).toFixed(3)),
      readBytes: largestRead,
      heapDeltaBytes,
      samplesMs: samples.map((n) => Number(n.toFixed(3))),
    });
    expect(percentile95(samples)).toBeLessThanOrEqual(perfLatencyBudget(200));
    expect(largestRead).toBeLessThanOrEqual(1024 * 1024);
  }, 30_000);

  it("[P-03] loading the next page requests offset=items.length limit=20 and p95 ≤ 60ms", async () => {
    const loadNextPage = async () => {
      const { db, calls } = createFakeDb(makeRecords(40, 4));
      const { unmount } = render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
      await flushUi();
      expect(historyButtons().length).toBeGreaterThan(0);
      const element = scrollElement();
      element.scrollTop = 15 * ROW_HEIGHT;
      const startedAt = performance.now();
      let appearedAt = -1;
      // Timestamp the first DOM insertion of the second-page row instead of an
      // arbitrary act() boundary: the budget covers response + insertion, not
      // unrelated thumbnail state updates that may flush afterwards.
      const observer = new MutationObserver(() => {
        if (
          appearedAt < 0 &&
          document.querySelector('[aria-label="回填历史：历史提示词 #020"]') !== null
        ) {
          appearedAt = performance.now();
          observer.disconnect();
        }
      });
      observer.observe(element, { childList: true, subtree: true });
      fireEvent.scroll(element);
      for (
        let i = 0;
        i < 20 && document.querySelector('[aria-label="回填历史：历史提示词 #020"]') === null;
        i += 1
      ) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      observer.disconnect();
      const elapsed = appearedAt >= 0 ? appearedAt - startedAt : performance.now() - startedAt;
      expect(appearedAt).toBeGreaterThanOrEqual(0);
      expect(calls.listHistoryPage).toHaveLength(2);
      expect(calls.listHistoryPage[1]).toStrictEqual({ offset: 20, limit: 20 });
      expect(calls.listHistoryPage.filter((call) => call.offset === 0)).toHaveLength(1);
      await flushUi();
      unmount();
      return elapsed;
    };
    for (let i = 0; i < 2; i += 1) await loadNextPage();
    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) samples.push(await loadNextPage());
    console.log("PERF-P03", percentile95(samples).toFixed(1), "samples", samples.map((n) => Math.round(n)).join(","));
    reportPerf("P-03", {
      p95Ms: Number(percentile95(samples).toFixed(3)),
      getAllCalls: 0,
      samplesMs: samples.map((n) => Number(n.toFixed(3))),
    });
    expect(percentile95(samples)).toBeLessThanOrEqual(perfLatencyBudget(60));
  }, 30_000);
  it("[UI-01] scrolling lazily loads more rows, requests each thumbnail once, and revokes URLs on unmount", async () => {
    let urlSeq = 0;
    const created: string[] = [];
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:history-${++urlSeq}`;
      created.push(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const { db, calls } = createFakeDb(makeRecords(40, 4));
    const { unmount } = render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();

    expect(historyButtons().length).toBeGreaterThan(0);
    expect(createSpy).toHaveBeenCalled();
    const firstPageThumbs = [...calls.getThumbBlob];
    expect(firstPageThumbs.length).toBeGreaterThan(0);

    await scrollToRow(15);
    await waitFor(() => expect(calls.listHistoryPage).toHaveLength(2));
    expect(screen.getByRole("button", { name: "回填历史：历史提示词 #020" })).toBeTruthy();
    expect(calls.getThumbBlob.length).toBeGreaterThan(firstPageThumbs.length);
    expect(calls.getImageBlob).toHaveLength(0);

    const counts = new Map<string, number>();
    for (const id of calls.getThumbBlob) counts.set(id, (counts.get(id) ?? 0) + 1);
    expect([...counts.values()].every((count) => count === 1)).toBe(true);

    unmount();
    const revoked = new Set(revokeSpy.mock.calls.map((call) => String(call[0])));
    expect(revoked.size).toBe(created.length);
    expect(created.every((url) => revoked.has(url))).toBe(true);
  });

  it("[ENG-22] list page failure toasts, keeps the loaded list, resets loading, and can retry", async () => {
    const { db, state, calls } = createFakeDb(makeRecords(40, 4));
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    expect(historyButtons().length).toBeGreaterThan(0);

    state.listError = new Error("list boom");
    await scrollToRow(15);
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(String(toastMock.error.mock.calls[0][0])).toContain("加载历史记录失败");
    expect(historyButtons().length).toBeGreaterThan(0);
    expect(calls.listHistoryPage).toHaveLength(2);

    // The failed page did not wedge loading: scroll away and back to retry.
    await scrollToRow(0);
    await scrollToRow(15);
    await waitFor(() => expect(calls.listHistoryPage.length).toBeGreaterThanOrEqual(3));
    expect(calls.listHistoryPage[2]).toStrictEqual({ offset: 20, limit: 20 });
    await waitFor(() => expect(screen.getByRole("button", { name: "回填历史：历史提示词 #020" })).toBeTruthy());
  });

  it("[ENG-22] does not read a page while closed", async () => {
    const { db, calls } = createFakeDb(makeRecords(20, 4));
    render(<HistoryDrawer open={false} onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    expect(calls.listHistoryPage).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("[UI-10] delete failure toasts and keeps the list; successful delete removes the row and lowers total", async () => {
    const { db, state, calls } = createFakeDb(makeRecords(3, 4));
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    const deleteButton = screen.getByRole("button", { name: "删除 历史提示词 #000 的记录" });

    state.deleteError = new Error("delete boom");
    await act(async () => {
      fireEvent.click(deleteButton);
      await Promise.resolve();
    });
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "回填历史：历史提示词 #000" })).toBeTruthy();
    expect(calls.deleteHistory).toHaveLength(1);

    await act(async () => {
      fireEvent.click(deleteButton);
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "回填历史：历史提示词 #000" })).toBeNull());
    expect(calls.deleteHistory).toHaveLength(2);
    expect(calls.getHistoryRecord).toHaveLength(0);
  });

  it("[UI-10] clear needs a second click within 3s, resets the confirmation after 3s, then clears to the empty state", async () => {
    vi.useFakeTimers();
    const { db, calls } = createFakeDb(makeRecords(3, 4));
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();

    const clearButton = screen.getByRole("button", { name: "清除历史" });
    await act(async () => {
      fireEvent.click(clearButton);
    });
    expect(screen.getByRole("button", { name: "再点一次确认" })).toBeTruthy();
    expect(calls.clearHistory).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByRole("button", { name: "清除历史" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "再点一次确认" })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "清除历史" }));
    });
    expect(screen.getByRole("button", { name: "再点一次确认" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再点一次确认" }));
      await Promise.resolve();
    });
    await flushUi();
    expect(calls.clearHistory).toEqual([[]]);
    expect(screen.getByText("暂无历史记录")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^回填历史：/ })).toBeNull();
    expect(screen.getByRole("button", { name: "清除历史" })).toBeTruthy();
  });

  it("[UI-10] clear failure toasts, keeps the list, and exits the confirmation state", async () => {
    const { db, state, calls } = createFakeDb(makeRecords(3, 4));
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "清除历史" }));
    });
    state.clearError = new Error("clear boom");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再点一次确认" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(String(toastMock.error.mock.calls[0][0])).toContain("清空历史记录失败");
    expect(historyButtons().length).toBe(3);
    expect(screen.getByRole("button", { name: "清除历史" })).toBeTruthy();
    expect(calls.clearHistory).toHaveLength(1);
  });

  it("[UI-10] closing or unmounting clears the pending confirmation timer", async () => {
    vi.useFakeTimers();
    const { db } = createFakeDb(makeRecords(3, 4));
    const props = { onClose: () => {}, db, onSelectRecord: () => {} };
    const { rerender, unmount } = render(<HistoryDrawer open {...props} />);
    await flushUi();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "清除历史" }));
    });
    expect(screen.getByRole("button", { name: "再点一次确认" })).toBeTruthy();

    rerender(<HistoryDrawer open={false} {...props} />);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    // Base UI's dismiss listener schedules its own short timers; let them expire.
    // Our 3s timer must already be cleared by the close/unmount cleanup.
    expect(vi.getTimerCount()).toBe(0);
    rerender(<HistoryDrawer open {...props} />);
    await flushUi();
    expect(screen.getByRole("button", { name: "清除历史" })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "清除历史" }));
    });
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("[ENG-22] row selection fetches the latest record and one blob per imageId, then passes both to onSelectRecord", async () => {
    const { db, state, calls } = createFakeDb(makeRecords(2, 4));
    const latest: HistoryRecordV5 = { ...makeRecord(0, 4), params: { prompt: "最新的记录", model: "gpt-image-2" } };
    state.recordOverride = latest;
    const onSelectRecord = vi.fn(async () => {});
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={onSelectRecord} />);
    await flushUi();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "回填历史：历史提示词 #000" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(onSelectRecord).toHaveBeenCalledTimes(1));
    const [passedRecord, images] = onSelectRecord.mock.calls[0] as unknown as [
      HistoryRecordV5,
      Record<string, Blob>,
    ];
    expect(passedRecord).toBe(latest);
    expect(Object.keys(images).sort()).toEqual(latest.results.map((result) => result.imageId).sort());
    expect(Object.values(images).every((blob) => blob instanceof Blob)).toBe(true);
    expect(calls.getHistoryRecord).toEqual(["rec-0"]);
    expect(calls.getImageBlob).toHaveLength(4);
  });

  it("[ENG-22] missing record, missing blob, and a rejected onSelectRecord all toast without success", async () => {
    const { db, state } = createFakeDb(makeRecords(2, 4));
    const onSelectRecord = vi.fn(async () => {});
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={onSelectRecord} />);
    await flushUi();
    const row = () => screen.getByRole("button", { name: "回填历史：历史提示词 #000" });

    state.recordOverride = null;
    await act(async () => { fireEvent.click(row()); await Promise.resolve(); });
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(onSelectRecord).not.toHaveBeenCalled();
    state.recordOverride = undefined;
    toastMock.error.mockClear();

    state.missingImageIds.add("rec-0-image-2");
    await act(async () => { fireEvent.click(row()); await Promise.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(onSelectRecord).not.toHaveBeenCalled();
    state.missingImageIds.clear();
    toastMock.error.mockClear();

    onSelectRecord.mockRejectedValueOnce(new Error("parent boom"));
    await act(async () => { fireEvent.click(row()); await Promise.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(onSelectRecord).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
  });

  it("[ENG-22] repeated clicks while selection is pending only fetch once and recover afterwards", async () => {
    const { db, calls } = createFakeDb(makeRecords(1, 4));
    let resolveRecord: ((record: HistoryRecordV5 | null) => void) | undefined;
    const pending = new Promise<HistoryRecordV5 | null>((resolve) => { resolveRecord = resolve; });
    db.getHistoryRecord = vi.fn(() => pending);
    const onSelectRecord = vi.fn(async () => {});
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={onSelectRecord} />);
    await flushUi();
    const row = screen.getByRole("button", { name: "回填历史：历史提示词 #000" });
    await act(async () => { fireEvent.click(row); fireEvent.click(row); });
    expect(db.getHistoryRecord).toHaveBeenCalledTimes(1);
    expect(calls.getImageBlob).toHaveLength(0);
    await act(async () => { resolveRecord?.(makeRecord(0, 4)); await Promise.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(onSelectRecord).toHaveBeenCalledTimes(1));
  });

  it("[UI-03] rows and delete buttons are focusable buttons; Enter selects and delete does not", async () => {
    const user = userEvent.setup();
    const { db, calls } = createFakeDb(makeRecords(1, 4));
    const onSelectRecord = vi.fn(async () => {});
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={onSelectRecord} />);
    await flushUi();

    const row = screen.getByRole("button", { name: "回填历史：历史提示词 #000" });
    expect(row.tagName).toBe("BUTTON");
    expect(row.getAttribute("type")).toBe("button");
    row.focus();
    expect(document.activeElement).toBe(row);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(onSelectRecord).toHaveBeenCalledTimes(1));

    const deleteButton = screen.getByRole("button", { name: "删除 历史提示词 #000 的记录" });
    expect(deleteButton.tagName).toBe("BUTTON");
    expect(deleteButton.getAttribute("type")).toBe("button");
    deleteButton.focus();
    expect(document.activeElement).toBe(deleteButton);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(calls.deleteHistory).toEqual(["rec-0"]));
    expect(onSelectRecord).toHaveBeenCalledTimes(1);
  });

  it("[UI-03] capacity warning is absent at 79 and exact at 80", async () => {
    const low = createFakeDb(makeRecords(20, 1), 79);
    const lowView = render(<HistoryDrawer open onClose={() => {}} db={low.db} onSelectRecord={() => {}} />);
    await flushUi();
    expect(screen.queryByText(/已存 79 条/)).toBeNull();
    lowView.unmount();

    const high = createFakeDb(makeRecords(20, 1), 80);
    render(<HistoryDrawer open onClose={() => {}} db={high.db} onSelectRecord={() => {}} />);
    await flushUi();
    expect(screen.getByText(`已存 80 条，上限 ${MAX_HISTORY_RECORDS} 条，超出后自动删最旧的`)).toBeTruthy();
  });

  it("[UI-03] empty state appears only after the first page has resolved", async () => {
    const { db } = createFakeDb([]);
    let resolvePage: ((page: { items: HistoryRecordV5[]; total: number }) => void) | undefined;
    const pending = new Promise<{ items: HistoryRecordV5[]; total: number }>((resolve) => { resolvePage = resolve; });
    db.listHistoryPage = vi.fn(() => pending);
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    expect(screen.queryByText("暂无历史记录")).toBeNull();
    await act(async () => {
      resolvePage?.({ items: [], total: 0 });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("暂无历史记录")).toBeTruthy());
  });

  it("[UI-03] migration running/paused copy and retry button render without blocking the list", async () => {
    const { db, state } = createFakeDb(makeRecords(3, 4));
    const onRetryMigration = vi.fn();
    const props = { open: true, onClose: () => {}, db, onSelectRecord: () => {}, onRetryMigration };
    const view = render(<HistoryDrawer {...props} migration={{ status: "running", done: 3, total: 10 }} />);
    await flushUi();
    expect(screen.getByText("正在迁移旧历史（3/10）")).toBeTruthy();
    expect(historyButtons().length).toBeGreaterThan(0);

    const paused: MigrationState = { status: "paused", done: 4, total: 10 };
    view.rerender(<HistoryDrawer {...props} migration={paused} />);
    expect(screen.getByText("存储空间不足，旧历史迁移暂停（4/10）")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试迁移" }));
    expect(onRetryMigration).toHaveBeenCalledTimes(1);

    view.rerender(<HistoryDrawer {...props} migration={{ status: "idle", done: 4, total: 10 }} />);
    expect(screen.queryByText(/迁移旧历史/)).toBeNull();
    view.rerender(<HistoryDrawer {...props} migration={{ status: "done", done: 10, total: 10 }} />);
    expect(screen.queryByText(/迁移/)).toBeNull();
    expect(state.records.length).toBe(3);
  });

  it("[UI-01] stops requesting pages once total is reached", async () => {
    const { db, calls } = createFakeDb(makeRecords(25, 4));
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    expect(calls.listHistoryPage).toHaveLength(1);
    await scrollToRow(15);
    await waitFor(() => expect(calls.listHistoryPage).toHaveLength(2));
    expect(calls.listHistoryPage[1]).toStrictEqual({ offset: 20, limit: 20 });
    await scrollToRow(24);
    await flushUi();
    await scrollToRow(19);
    await flushUi();
    expect(calls.listHistoryPage).toHaveLength(2);
  });

  it("[UI-01] reopening resets the drawer to the first page", async () => {
    const { db, calls } = createFakeDb(makeRecords(40, 4));
    const props = { onClose: () => {}, db, onSelectRecord: () => {} };
    const { rerender } = render(<HistoryDrawer open {...props} />);
    await flushUi();
    await scrollToRow(15);
    await waitFor(() => expect(calls.listHistoryPage).toHaveLength(2));

    rerender(<HistoryDrawer open={false} {...props} />);
    rerender(<HistoryDrawer open {...props} />);
    await flushUi();
    await waitFor(() => expect(calls.listHistoryPage).toHaveLength(3));
    expect(calls.listHistoryPage[2]).toStrictEqual({ offset: 0, limit: 20 });
    expect(screen.queryByRole("button", { name: "回填历史：历史提示词 #020" })).toBeNull();
    expect(screen.getByRole("button", { name: "回填历史：历史提示词 #000" })).toBeTruthy();
  });

  it("[UI-01] dedupes records with repeated ids instead of rendering duplicates", async () => {
    const records = makeRecords(4, 4);
    records[1] = records[0];
    const { db, calls } = createFakeDb(records);
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    await waitFor(() => expect(calls.listHistoryPage.length).toBeGreaterThanOrEqual(1));
    await flushUi();
    const labels = historyButtons().map((button) => button.getAttribute("aria-label"));
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels.filter((label) => label === "回填历史：历史提示词 #000")).toHaveLength(1);
    expect(calls.listHistoryPage.length).toBeLessThanOrEqual(3);
  });

  it("[UI-03] dates are formatted once per record even when the row re-renders", async () => {
    const localeSpy = vi.spyOn(Date.prototype, "toLocaleString");
    const { db } = createFakeDb(makeRecords(1, 4));
    const record = makeRecord(0, 4);
    const view = render(
      <HistoryRow record={record} db={db} onSelect={() => {}} onDelete={() => {}} />,
    );
    await flushUi();
    const callsAfterMount = localeSpy.mock.calls.length;
    expect(callsAfterMount).toBe(1);
    view.rerender(<HistoryRow record={record} db={db} onSelect={() => {}} onDelete={() => {}} />);
    expect(localeSpy.mock.calls.length).toBe(1);
    expect(view.container.textContent).toContain("历史提示词 #000");
  });

  it("[UI-01] the thumbnail falls back to imageId when there is no thumbId and never reads the full image", async () => {
    const record = makeRecord(5, 2);
    record.results = record.results.map((result) => {
      const rest = { ...result };
      delete rest.thumbId;
      return rest;
    });
    const { db, calls } = createFakeDb([record]);
    const view = render(
      <HistoryRow record={record} db={db} onSelect={() => {}} onDelete={() => {}} />,
    );
    await flushUi();
    await waitFor(() => expect(calls.getThumbBlob).toEqual(["rec-5-image-0"]));
    expect(calls.getImageBlob).toHaveLength(0);
    expect(view.container.querySelector("img")).not.toBeNull();
    expect((HistoryRow as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
  });

  it("[UI-01] shows a placeholder without toasting when a thumbnail blob is null", async () => {
    const record = makeRecord(0, 1);
    const { db, state, calls } = createFakeDb([record]);
    state.nullThumbIds.add("rec-0-thumb-0");
    const view = render(
      <HistoryRow record={record} db={db} onSelect={() => {}} onDelete={() => {}} />,
    );
    await flushUi();
    expect(calls.getThumbBlob).toEqual(["rec-0-thumb-0"]);
    expect(view.container.querySelector("img")).toBeNull();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "回填历史：历史提示词 #000" })).toBeTruthy();
  });

  it("[ENG-22] first-page failure shows an inline retry instead of the empty state and retries page zero", async () => {
    const { db, state, calls } = createFakeDb(makeRecords(5, 4));
    state.listError = new Error("first page boom");
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(screen.getByText("加载历史记录失败")).toBeTruthy();
    expect(screen.queryByText("暂无历史记录")).toBeNull();
    expect(historyButtons()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(calls.listHistoryPage).toHaveLength(2));
    expect(calls.listHistoryPage[1]).toStrictEqual({ offset: 0, limit: 20 });
    await waitFor(() => expect(historyButtons().length).toBeGreaterThan(0));
    expect(screen.queryByText("加载历史记录失败")).toBeNull();
    expect(screen.queryByText("暂无历史记录")).toBeNull();
  });

  it("[ENG-22] next-page failure offers an inline retry without requiring another scroll", async () => {
    const { db, state, calls } = createFakeDb(makeRecords(40, 4));
    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    state.listError = new Error("next page boom");
    await scrollToRow(15);
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(screen.getByText("加载更多失败")).toBeTruthy();
    expect(calls.listHistoryPage).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(calls.listHistoryPage).toHaveLength(3));
    expect(calls.listHistoryPage[2]).toStrictEqual({ offset: 20, limit: 20 });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "回填历史：历史提示词 #020" })).toBeTruthy()
    );
    expect(screen.queryByText("加载更多失败")).toBeNull();
  });

  it("[ENG-22][UI-10] deleting a row while the next page is in flight does not skip #020", async () => {
    const { db, state, calls } = createFakeDb(makeRecords(40, 4));
    const originalListHistoryPage = db.listHistoryPage.bind(db);
    let deferred = false;
    let releaseStalePage: (() => void) | null = null;
    vi.spyOn(db, "listHistoryPage").mockImplementation((options) => {
      if (!deferred && options.offset === 20) {
        deferred = true;
        calls.listHistoryPage.push({ ...options });
        // Resolve after the delete: this is where the offset was computed from
        // the pre-delete list length and now points one record too far ahead.
        return new Promise((resolve) => {
          releaseStalePage = () =>
            resolve({
              items: state.records.slice(options.offset, options.offset + options.limit),
              total: state.total,
            });
        });
      }
      return originalListHistoryPage(options);
    });

    render(<HistoryDrawer open onClose={() => {}} db={db} onSelectRecord={() => {}} />);
    await flushUi();
    await scrollToRow(15);
    await waitFor(() => expect(calls.listHistoryPage).toHaveLength(2));

    // Return to the top while page 20 is still pending, then delete #006.
    await scrollToRow(0);
    fireEvent.click(screen.getByRole("button", { name: "删除 历史提示词 #006 的记录" }));
    await waitFor(() => expect(state.total).toBe(39));
    await flushUi();
    expect(calls.listHistoryPage).toHaveLength(2);

    // The delete invalidated the in-flight page; scrolling near the end now
    // reloads from the adjusted offset (19) and includes #020.
    await scrollToRow(15);
    await waitFor(() => expect(calls.listHistoryPage).toHaveLength(3));
    expect(calls.listHistoryPage[2]).toStrictEqual({ offset: 19, limit: 20 });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "回填历史：历史提示词 #020" })).toBeTruthy()
    );

    await act(async () => {
      releaseStalePage?.();
      await Promise.resolve();
    });
    await flushUi();
    expect(calls.listHistoryPage).toHaveLength(3);
    expect(screen.getByRole("button", { name: "回填历史：历史提示词 #020" })).toBeTruthy();
    expect(screen.getByText("共 39 条")).toBeTruthy();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

});
