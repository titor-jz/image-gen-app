// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_OPTIMIZE_CONFIG, createStorage } from "@/lib/client/storage";
import { hydrateStores, resetStoresForTests, useConfigStore, useSettingsStore } from "@/lib/client/state";
import { prepareReferences } from "@/lib/client/reference-input";
import {
  addRect, beginStroke, cancelShape, clearMask, createMaskDraft, endStroke, extendStroke,
  hasMaskContent, isMaskDrawing, paintQualityFor, redoMask, renderMaskToPngBlob, undoMask,
} from "@/lib/client/mask";
import { memoryStorage } from "../helpers/memory-storage";

vi.mock("@/lib/client/reference-input", () => ({ MAX_REFERENCES: 2, prepareReferences: vi.fn() }));
const prepareMock = vi.mocked(prepareReferences);

const profile = (id: string, patch: Record<string, unknown> = {}) => ({ id, name: "P " + id, baseUrl: "https://x/v1", apiKey: "k-" + id, proxyUrl: "", ...patch });
const prepared = (n: number) => ({ blob: new Blob(["x"]), mime: "image/png", width: 4, height: 4, sha256: "s" + n, fileName: "f" + n + ".png" });

beforeEach(() => { resetStoresForTests(); prepareMock.mockReset(); });
afterEach(() => { resetStoresForTests(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("state edge branches", () => {
  it("no-storage actions are no-ops and invalid setters are ignored", async () => {
    const s = useConfigStore.getState();
    s.saveProfile(profile("a")); s.deleteProfile("a"); s.setActiveId("a"); s.saveOptimizeConfig({ ...EMPTY_OPTIMIZE_CONFIG, model: "m" });
    expect(useConfigStore.getState().profiles).toEqual([]);
    expect(useConfigStore.getState().optimizeConfig).toEqual(EMPTY_OPTIMIZE_CONFIG);
    await useConfigStore.getState().hydrate();
    expect(useConfigStore.getState().hydrated).toBe(true);

    const st = useSettingsStore.getState();
    st.setSize("bogus" as never); st.setQuality("8k" as never); st.setRefQuality("bogus" as never);
    st.setOutputFormat("bogus" as never); st.setN(9); st.setMode("bogus" as never);
    st.setSize("16:9"); st.setQuality("2k"); st.setRefQuality("hd"); st.setOutputFormat("gif"); st.setN(2); st.setMode("banana");
    expect(useSettingsStore.getState()).toMatchObject({ size: "auto", quality: "1k", refQuality: "auto", outputFormat: "static", n: 1, mode: "standard" });
  });

  it("hydrateStores repeated call with same storage updates reporter and hydrated state", async () => {
    const mem = memoryStorage(); const storage = createStorage(mem);
    const e1 = vi.fn(); const e2 = vi.fn();
    await hydrateStores(storage, { onError: e1 });
    useConfigStore.setState({ hydrated: false });
    await hydrateStores(storage, { onError: e2 });
    expect(useConfigStore.getState().hydrated).toBe(true);
    await hydrateStores(storage);
    expect(useConfigStore.getState().hydrated).toBe(true);
    resetStoresForTests();
    const st2 = createStorage(memoryStorage());
    vi.spyOn(st2, "readProfiles").mockImplementation(() => { throw new Error("boom"); });
    await hydrateStores(st2);
    expect(useConfigStore.getState().hydrated).toBe(true);
  });

  it("deleteProfile ignores missing ids, setActiveId ignores same/invalid ids", async () => {
    const mem = memoryStorage(); const storage = createStorage(mem);
    storage.writeProfiles([profile("a"), profile("b")]); storage.writeActiveId("a");
    await hydrateStores(storage);
    useConfigStore.getState().deleteProfile("ghost");
    useConfigStore.getState().setActiveId("a");
    useConfigStore.getState().setActiveId("ghost");
    expect(useConfigStore.getState().activeId).toBe("a");
    useConfigStore.getState().setActiveId("b");
    expect(useConfigStore.getState().activeId).toBe("b");
    useConfigStore.getState().deleteProfile("b");
    expect(useConfigStore.getState().activeId).toBe("a");
    useConfigStore.getState().setActiveId("");
    expect(useConfigStore.getState().activeId).toBe("");
    useConfigStore.getState().deleteProfile("a");
    expect(useConfigStore.getState().profiles).toEqual([]);
    expect(useConfigStore.getState().activeId).toBe("");
  });

  it("setMode banana clears compareMode on same-mode and persist failure leaves state", async () => {
    const mem = memoryStorage(); const storage = createStorage(mem);
    await hydrateStores(storage);
    useSettingsStore.getState().setMode("banana");
    useSettingsStore.getState().setCompareMode(true);
    useSettingsStore.getState().setMode("banana");
    expect(useSettingsStore.getState().compareMode).toBe(false);
    useSettingsStore.getState().setMode("banana");
    expect(useSettingsStore.getState().mode).toBe("banana");
    const err = vi.spyOn(storage, "writeSettings").mockImplementation(() => { throw new Error("write"); });
    useSettingsStore.getState().setQuality("2k");
    expect(useSettingsStore.getState().quality).toBe("1k");
    err.mockRestore();
    useSettingsStore.getState().setQuality("2k");
    expect(useSettingsStore.getState().quality).toBe("2k");
    useSettingsStore.getState().setQuality("2k");
    useSettingsStore.getState().setN(2);
    useSettingsStore.getState().setN(2);
    useSettingsStore.getState().setSize("16:9");
    useSettingsStore.getState().setSize("16:9");
    useSettingsStore.getState().setRefQuality("hd");
    useSettingsStore.getState().setRefQuality("hd");
    useSettingsStore.getState().setOutputFormat("gif");
    useSettingsStore.getState().setOutputFormat("gif");
  });

  it("addReferences caps capacity, handles missing URL APIs and crypto.randomUUID fallback", async () => {
    const mem = memoryStorage(); await hydrateStores(createStorage(mem));
    prepareMock.mockResolvedValueOnce({ references: [prepared(1), prepared(2), prepared(3)] as never, errors: [] });
    const first = await useSettingsStore.getState().addReferences([]);
    expect(first.errors).toContain("最多上传 2 张");
    expect(useSettingsStore.getState().references).toHaveLength(2);
    prepareMock.mockResolvedValueOnce({ references: [prepared(4)] as never, errors: [] });
    const second = await useSettingsStore.getState().addReferences([]);
    expect(second.errors).toContain("最多上传 2 张");
    expect(useSettingsStore.getState().references).toHaveLength(2);
    resetStoresForTests();
    await hydrateStores(createStorage(memoryStorage()));
    vi.stubGlobal("crypto", {});
    vi.stubGlobal("URL", undefined);
    prepareMock.mockResolvedValueOnce({ references: [prepared(5)] as never, errors: [] });
    await useSettingsStore.getState().addReferences([]);
    const ref = useSettingsStore.getState().references[0];
    expect(ref.previewUrl).toBe("");
    expect(ref.id.startsWith("ref-")).toBe(true);
    const id = ref.id;
    useSettingsStore.getState().removeReference("ghost");
    useSettingsStore.getState().removeReference(id);
    expect(useSettingsStore.getState().references).toEqual([]);
    useSettingsStore.getState().setPrimaryRef(null);
    useSettingsStore.getState().setPrimaryRef("nope");
  });

  it("applyHistorySettings defaults prompt/mode and validates record fields", async () => {
    await hydrateStores(createStorage(memoryStorage()));
    useSettingsStore.setState({ prompt: "old", mode: "banana" });
    useSettingsStore.getState().applyHistorySettings({ params: {} } as never);
    expect(useSettingsStore.getState().prompt).toBe("");
    expect(useSettingsStore.getState().mode).toBe("banana");
    useSettingsStore.setState({ prompt: "keep" });
    useSettingsStore.getState().applyHistorySettings({ params: { prompt: 42, size: "bad" }, mode: "nope" } as never);
    expect(useSettingsStore.getState().prompt).toBe("");
    expect(useSettingsStore.getState().mode).toBe("banana");
  });
});

describe("mask edge branches", () => {
  it("clamps non-finite values and handles empty active drafts", () => {
    const d0 = createMaskDraft(10, 20);
    expect(beginStroke(d0, Number.NaN, Infinity, 5).shapes[0]).toMatchObject({ points: [{ x: 0, y: 0 }] });
    expect(endStroke(d0)).toBe(d0);
    const activeEmpty = { ...d0, active: true };
    expect(endStroke(activeEmpty).active).toBeUndefined();
    expect(endStroke(activeEmpty).shapes).toEqual([]);
    expect(clearMask(d0)).toBe(d0);
    expect(clearMask(activeEmpty)).not.toBe(activeEmpty);
    expect(paintQualityFor(undefined, 3000)).toBe("1k");
    expect(paintQualityFor(Number.NaN, 100)).toBe("1k");
    expect(extendStroke(d0, 0.1, 0.1)).toBe(d0);
    expect(undoMask(d0)).toBe(d0);
    expect(redoMask(d0)).toBe(d0);
    expect(cancelShape(d0)).toBe(d0);
    expect(isMaskDrawing(d0)).toBe(false);
    expect(hasMaskContent(d0)).toBe(false);
  });

  it("renders through OffscreenCanvas covering empty brush and point branches", async () => {
    const ctx = { fillStyle: "", strokeStyle: "", lineWidth: 0, lineCap: "butt", lineJoin: "miter", fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn() };
    let size: { w: number; h: number } | null = null;
    class FakeOffscreen { constructor(w: number, h: number) { size = { w, h }; } getContext() { return ctx; } async convertToBlob() { return new Blob(["x"], { type: "image/png" }); } }
    const draft = { width: 100, height: 50, shapes: [
      { kind: "rect", x0: 0.1, y0: 0.1, x1: 0.5, y1: 0.5 },
      { kind: "brush", size: 2, points: [] },
      { kind: "brush", size: 2, points: [{ x: 0.2, y: 0.2 }] },
      { kind: "brush", size: 2, points: [{ x: 0.2, y: 0.2 }, { x: 0.7, y: 0.7 }] },
    ] } as never;
    const out = await renderMaskToPngBlob(draft, 40, { OffscreenCanvas: FakeOffscreen as never });
    expect(out.type).toBe("image/png");
    expect(size).toEqual({ w: 40, h: 20 });
    expect(ctx.stroke).toHaveBeenCalledTimes(2);
    expect(ctx.lineTo).toHaveBeenCalled();
    expect(() => addRect(draft, 0, 0, 1, 1)).not.toThrow();
  });

  it("falls back to document canvas and reports unsupported environments", async () => {
    const ctx = { fillStyle: "", strokeStyle: "", lineWidth: 0, lineCap: "butt", lineJoin: "miter", fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn() };
    const canvas = { width: 0, height: 0, getContext: () => ctx, toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(["z"], { type: "image/png" })) };
    const createElement = vi.fn(() => canvas);
    const doc = { createElement };
    const draft = { width: Number.NaN, height: 0, shapes: [{ kind: "brush", size: 2, points: [{ x: 0.5, y: 0.5 }] }] } as never;
    const out = await renderMaskToPngBlob(draft, Number.NaN, { document: doc as never, OffscreenCanvas: undefined });
    expect(out.size).toBeGreaterThan(0);
    expect(canvas.width).toBe(1);
    expect(canvas.height).toBe(1);
    const noCtxCanvas = { getContext: () => null };
    await expect(renderMaskToPngBlob(draft, 10, { document: { createElement: () => noCtxCanvas } as never, OffscreenCanvas: undefined })).rejects.toMatchObject({ code: "MASK_RENDER_FAILED" });
    class ThrowOff { constructor() { throw new Error("no"); } }
    await expect(renderMaskToPngBlob(draft, 10, { document: doc as never, OffscreenCanvas: ThrowOff as never })).resolves.toBeInstanceOf(Blob);
    vi.stubGlobal("document", undefined);
    await expect(renderMaskToPngBlob(draft, 10, { OffscreenCanvas: undefined })).rejects.toMatchObject({ code: "MASK_RENDER_FAILED" });
  });
});
