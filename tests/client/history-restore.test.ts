import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryRecordV5, ResultMeta } from "@/lib/client/db";
import { restoreHistoryRecord } from "@/lib/client/history-restore";
import {
  resetStoresForTests,
  useSettingsStore,
  useTaskStore,
  type ClientResult,
  type ReferenceItem,
} from "@/lib/client/state";

function meta(id: string, patch: Partial<ResultMeta> = {}): ResultMeta {
  return {
    id,
    imageId: `image-${id}`,
    mime: "image/png",
    prompt: "旧提示词",
    model: "gpt-image-2",
    size: "1:1",
    createdAt: 1_700_000_000_000,
    ...patch,
  };
}

function makeRecord(patch: Partial<HistoryRecordV5> = {}): HistoryRecordV5 {
  return {
    id: "h1",
    params: { prompt: "旧提示词", model: "gpt-image-2" },
    results: [],
    createdAt: 1_700_000_000_000,
    mode: "standard",
    referenceCount: 0,
    ...patch,
  };
}

function makeReference(): ReferenceItem {
  return {
    id: "ref-1",
    label: 1,
    blob: new Blob(["ref"]),
    mime: "image/png",
    width: 8,
    height: 8,
    sha256: "abc",
    previewUrl: "",
    fileName: "ref.png",
  };
}

beforeEach(() => {
  resetStoresForTests();
});

describe("restoreHistoryRecord", () => {
  it("[UI-09] applies full settings, clears references and keeps result order", () => {
    useSettingsStore.setState({
      prompt: "当前草稿",
      model: "gpt-image-2",
      mode: "banana",
      references: [makeReference()],
      primaryRefId: "ref-1",
    });
    const record = makeRecord({
      mode: "standard",
      referenceCount: 1,
      params: {
        prompt: "旧提示词",
        model: "gpt-image-2",
        modelB: "b-model",
        size: "16:9",
        quality: "4k",
        n: 3,
        outputFormat: "gif",
        compareMode: true,
        refQuality: "hd",
        images: ["data:image/png;base64,AA"],
      },
      results: [meta("r1"), meta("r2")],
    });
    const replace = vi.fn();
    const images = { "image-r1": new Blob(["1"]), "image-r2": new Blob(["2"]) };

    const out = restoreHistoryRecord(record, images, replace);

    expect(out.results.map((result) => result.id)).toEqual(["r1", "r2"]);
    expect(out.hadReferenceImages).toBe(true);
    expect(out.missingImageIds).toEqual([]);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(out.results);
    expect(replace.mock.calls[0][0]).toBe(out.results);
    expect(useSettingsStore.getState()).toMatchObject({
      prompt: "旧提示词",
      model: "gpt-image-2",
      modelB: "b-model",
      size: "16:9",
      quality: "4k",
      n: 3,
      outputFormat: "gif",
      compareMode: true,
      refQuality: "hd",
      mode: "standard",
      references: [],
      primaryRefId: null,
    });
  });

  it("[UI-09] restores the banana settings saved in the record", () => {
    const record = makeRecord({
      mode: "banana",
      params: {
        prompt: "香蕉提示词",
        model: "gemini-nano-banana-3",
        n: 1,
        bananaTransparent: true,
        bananaSvgLayer: true,
        bananaBrandColor: "#ff5500",
        bananaBrandFont: "Noto Sans SC",
      },
    });

    restoreHistoryRecord(record, {}, vi.fn());

    expect(useSettingsStore.getState()).toMatchObject({
      mode: "banana",
      compareMode: false,
      bananaTransparent: true,
      bananaSvgLayer: true,
      bananaBrandColor: "#ff5500",
      bananaBrandFont: "Noto Sans SC",
    });
  });

  it("[UI-09] falls back to the nested banana params object", () => {
    const record = makeRecord({
      mode: "banana",
      params: {
        prompt: "香蕉提示词",
        model: "gemini-nano-banana-3",
        banana: { transparent: true, svgLayer: true, brandColor: "#112233", brandFont: "Inter" },
      },
    });

    restoreHistoryRecord(record, {}, vi.fn());

    expect(useSettingsStore.getState()).toMatchObject({
      bananaTransparent: true,
      bananaSvgLayer: true,
      bananaBrandColor: "#112233",
      bananaBrandFont: "Inter",
    });
  });

  it("[UI-09] preserves result order and skips missing images by imageId", () => {
    const record = makeRecord({
      results: [meta("r3"), meta("r1"), meta("r2")],
    });
    const first = new Blob(["one"]);
    const third = new Blob(["three"]);
    const replace = vi.fn<(results: ClientResult[]) => void>();

    const out = restoreHistoryRecord(record, { "image-r1": first, "image-r3": third }, replace);

    expect(out.results.map((result) => result.id)).toEqual(["r3", "r1"]);
    expect(out.results[0].blob).toBe(third);
    expect(out.results[1].blob).toBe(first);
    expect(out.results[0]).toMatchObject({ id: "r3", imageId: "image-r3", blob: third });
    expect(out.missingImageIds).toEqual(["image-r2"]);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(out.results);
  });

  it("[UI-09] replaces results with an empty list when every image is missing", () => {
    const record = makeRecord({ results: [meta("r1")] });
    const replace = vi.fn();

    const out = restoreHistoryRecord(record, {}, replace);

    expect(out.results).toEqual([]);
    expect(out.missingImageIds).toEqual(["image-r1"]);
    expect(replace).toHaveBeenCalledWith([]);
  });

  it("[UI-09][DATA-23] hadReferenceImages comes from referenceCount, not stripped params.images", () => {
    const withCount = restoreHistoryRecord(
      makeRecord({ referenceCount: 2, params: { prompt: "p", model: "gpt-image-2" } }),
      {},
      vi.fn()
    );
    expect(withCount.hadReferenceImages).toBe(true);

    const legacyInline = restoreHistoryRecord(
      makeRecord({
        referenceCount: 0,
        params: { prompt: "p", model: "gpt-image-2", images: ["data:image/png;base64,AA"] },
      }),
      {},
      vi.fn()
    );
    expect(legacyInline.hadReferenceImages).toBe(false);
  });

  it("[UI-09] closes viewer / repaint / relay-log / history overlays and clears the error", () => {
    const record = makeRecord({ results: [meta("r1")] });
    useTaskStore.setState({
      viewerId: "r1",
      repaintResultId: "r1",
      relayLogResultId: "r1",
      historyOpen: true,
      settingsOpen: true,
      error: "上一次生成失败",
      errorCode: undefined,
    });

    restoreHistoryRecord(record, { "image-r1": new Blob(["1"]) }, vi.fn());

    const task = useTaskStore.getState();
    expect(task.viewerId).toBeNull();
    expect(task.repaintResultId).toBeNull();
    expect(task.relayLogResultId).toBeNull();
    expect(task.historyOpen).toBe(false);
    expect(task.error).toBeUndefined();
    expect(task.errorCode).toBeUndefined();
  });

  it("[UI-09] uses clearError-style clearing after a previous coded error", () => {
    useTaskStore.getState().setError("请求失败", "TASK_FAILED");
    expect(useTaskStore.getState().errorCode).toBe("TASK_FAILED");

    restoreHistoryRecord(makeRecord(), {}, vi.fn());

    expect(useTaskStore.getState().error).toBeUndefined();
    expect(useTaskStore.getState().errorCode).toBeUndefined();
  });
});
