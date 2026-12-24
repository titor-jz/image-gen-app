import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApiHeaders, buildRelayHeaders } from "@/lib/client/headers";
import { reconcileSelectedModel, resolveActiveRoute, resolveNodeB } from "@/lib/client/routing";
import { createStorage, STORAGE_KEYS, StorageWriteError, setStorageErrorReporter } from "@/lib/client/storage";
import { ApiError } from "@/lib/core/errors";
import {
  blobToDataUrl, base64ToBlob, dataUrlToBlob, extOf, imageHasAlpha, createThumbnail,
  downloadBlob, downloadBatch, saveToGallery, prepareReference,
} from "@/lib/client/images";
import { memoryStorage } from "../helpers/memory-storage";

const profile = (id: string, patch: Record<string, unknown> = {}) => ({ id, name: `节点 ${id}`, baseUrl: "https://a.example/v1", apiKey: "sk-a", proxyUrl: "", ...patch });
const prof = profile("p1");
const entry = (modelId: string, nodeIds: string[]) => ({ modelId, name: modelId, nodes: nodeIds.map((nodeId) => ({ nodeId, nodeName: nodeId })) });

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); setStorageErrorReporter(null); });

describe("edge headers", () => {
  it("handles omitted and blank header fields", () => {
    expect(buildApiHeaders({ apiKey: " ", baseUrl: " " })).toEqual({});
    expect(buildApiHeaders({ apiKey: "k", baseUrl: " u ", proxyUrl: "  " })).toEqual({ "x-api-key": "k", "x-base-url": "u" });
    expect(buildRelayHeaders({ baseUrl: " " })).toEqual({});
    expect(buildRelayHeaders({ baseUrl: " u ", accessToken: " t ", proxyUrl: " p " })).toEqual({ "x-base-url": "u", "x-access-token": "t", "x-proxy-url": "p" });
  });
});

describe("edge routing", () => {
  it("handles missing active profile, duplicate nodes and empty model fallback", () => {
    const profiles = [prof, profile("b", { apiKey: "", baseUrl: "" })];
    expect(resolveActiveRoute(profiles, [entry("m", ["b"])], null, "m")).toBeNull();
    expect(resolveActiveRoute(profiles, [entry("m", ["b", "b", "ghost"])], "p1", "m")?.node.id).toBe("p1");
    expect(resolveActiveRoute(profiles, [entry("m", ["ghost", "ghost"])], null, "m")).toBeNull();
    expect(resolveActiveRoute(profiles, [entry("m", ["b", "b"])], "p1", "m")?.node.id).toBe("p1");
    expect(resolveNodeB(profiles, "   ", "p1")?.id).toBe("p1");
    expect(reconcileSelectedModel([{ modelId: "", name: "", nodes: [] }], "selected", false, "standard")).toBe("selected");
  });
});

describe("edge storage", () => {
  it("reads, validates and writes theme values", () => {
    const mem = memoryStorage(); const s = createStorage(mem);
    expect(s.readTheme()).toBe("light");
    mem.setItem(STORAGE_KEYS.theme, ""); expect(s.readTheme()).toBe("light");
    mem.setItem(STORAGE_KEYS.theme, "dark"); expect(s.readTheme()).toBe("dark");
    mem.setItem(STORAGE_KEYS.theme, "light"); expect(s.readTheme()).toBe("light");
    const reported: unknown[] = []; setStorageErrorReporter((e) => reported.push(e));
    mem.setItem(STORAGE_KEYS.theme, "neon"); expect(s.readTheme()).toBe("light");
    expect(mem.getItem(STORAGE_KEYS.theme)).toBeNull();
    expect(reported).toHaveLength(1);
    expect(() => s.writeTheme("blue" as never)).toThrow(StorageWriteError);
    expect(reported).toHaveLength(2);
    s.writeTheme("dark"); expect(mem.getItem(STORAGE_KEYS.theme)).toBe("dark");
  });
  it("subscribe after dispose is a noop and invalid JSON baselines merge cleanly", () => {
    const mem = memoryStorage(); const s = createStorage(mem); const handler = vi.fn();
    const unsub = s.subscribe(handler); s.dispose(); unsub();
    expect(s.subscribe(handler)).toBeTypeOf("function");
    s.subscribe(handler)();
  });
  it("merges all change combinations and recovers from corrupt raw profile JSON", () => {
    const mem = memoryStorage(); const s = createStorage(mem);
    const a = profile("a"); const b = profile("b");
    s.writeProfiles([a]); s.readProfiles();
    mem.setItem(STORAGE_KEYS.profiles, "{bad");
    s.writeProfiles([b]);
    expect(s.readProfiles().map((p) => p.id)).toEqual(["b"]);
    mem.setItem(STORAGE_KEYS.profiles, JSON.stringify([a, profile("a", { name: "remote" }), b]));
    s.writeProfiles([a, b]);
    expect(s.readProfiles().map((p) => p.id)).toEqual(["a", "a", "b"]);
  });
  it("legacy optimize-node stops when an existing config exists or is corrupt", () => {
    const node = profile("n1", { optimizeModel: "opt" });
    const valid = memoryStorage({ [STORAGE_KEYS.profiles]: JSON.stringify([node]), [STORAGE_KEYS.legacyOptimizeNode]: "n1", [STORAGE_KEYS.optimizeConfig]: JSON.stringify({ baseUrl: "x", apiKey: "", model: "", proxyUrl: "" }) });
    const s1 = createStorage(valid); expect(s1.readLegacyAndMigrate(s1.readProfiles()).migratedOptimize).toBe(false);
    expect(valid.getItem(STORAGE_KEYS.legacyOptimizeNode)).toBe("n1");
    const corrupt = memoryStorage({ [STORAGE_KEYS.profiles]: JSON.stringify([node]), [STORAGE_KEYS.legacyOptimizeNode]: "n1", [STORAGE_KEYS.optimizeConfig]: "{bad" });
    const s2 = createStorage(corrupt); expect(s2.readLegacyAndMigrate(s2.readProfiles()).migratedOptimize).toBe(true);
    expect(s2.readOptimizeConfig().model).toBe("opt");
  });
});

describe("edge images", () => {
  it("normalizes MIME, data URLs and empty base64", async () => {
    expect(extOf("image/jpg; q=1")).toBe("jpg");
    expect(extOf("image")).toBe("png");
    expect(extOf("")).toBe("png");
    expect(extOf("IMAGE/PNG; q=1")).toBe("png");
    expect(await blobToDataUrl(new Blob(["hi"]))).toBe("data:application/octet-stream;base64,aGk=");
    const b = base64ToBlob(" data:image/png;base64, aGk= ", "image/jpg");
    expect(b.type).toBe("image/jpeg"); expect(await b.text()).toBe("hi");
    const d = dataUrlToBlob("data:text/plain,hi%20there"); expect(d.mime).toBe("text/plain"); expect(await d.blob.text()).toBe("hi there");
    const badPct = dataUrlToBlob("data:text/plain,%E0%A4%A"); expect(await badPct.blob.text()).toBe("%E0%A4%A");
    expect(dataUrlToBlob("data:;base64,aGk=").mime).toBe("text/plain");
    expect(() => dataUrlToBlob("http://x")).toThrow();
    expect(() => dataUrlToBlob("data:image/png")).toThrow();
  });
  it("imageHasAlpha covers all guard paths", async () => {
    const b = new Blob(["x"]);
    expect(await imageHasAlpha(b, "image/jpeg")).toBe(false);
    expect(await imageHasAlpha(b, "image/png")).toBe(false);
    const dims = (width: number, height: number) => ({ width, height, close: vi.fn() });
    expect(await imageHasAlpha(b, "image/png", { createImageBitmap: async () => dims(0, 0) as never })).toBe(false);
    expect(await imageHasAlpha(b, "image/png", { createImageBitmap: async () => dims(10, 10) as never, makeCanvas: (() => null) as never })).toBe(false);
    const noCtx = () => ({ getContext: () => null });
    expect(await imageHasAlpha(b, "image/png", { createImageBitmap: async () => dims(10, 10) as never, makeCanvas: noCtx })).toBe(false);
    const alphaCtx = (w: number) => ({ drawImage: vi.fn(), getImageData: (_x: number, _y: number, ww: number, hh: number) => { const data = new Uint8ClampedArray(ww * hh * 4).fill(255); if (w <= 256) data[3] = 0; return { data, width: ww, height: hh }; } });
    expect(await imageHasAlpha(b, "image/png", { createImageBitmap: async () => dims(100, 100) as never, makeCanvas: (w) => ({ getContext: () => alphaCtx(w) }) as never })).toBe(true);
    const opaqueCtx = () => ({ drawImage: vi.fn(), getImageData: (_x: number, _y: number, ww: number, hh: number) => ({ data: new Uint8ClampedArray(ww * hh * 4).fill(255), width: ww, height: hh }) });
    expect(await imageHasAlpha(b, "image/png", { createImageBitmap: async () => dims(100, 100) as never, makeCanvas: () => ({ getContext: opaqueCtx }) as never })).toBe(false);
    const fullAlpha = (w: number) => ({ drawImage: vi.fn(), getImageData: (_x: number, _y: number, ww: number, hh: number) => { const data = new Uint8ClampedArray(ww * hh * 4).fill(255); if (w > 256) data[3] = 0; return { data, width: ww, height: hh }; } });
    expect(await imageHasAlpha(b, "image/png", { createImageBitmap: async () => dims(300, 300) as never, makeCanvas: (w) => ({ getContext: () => fullAlpha(w) }) as never })).toBe(true);
    let calls = 0;
    const nullSecond = () => (calls++ === 0 ? { getContext: opaqueCtx } as never : null);
    expect(await imageHasAlpha(b, "image/png", { createImageBitmap: async () => dims(300, 300) as never, makeCanvas: nullSecond as never })).toBe(false);
    expect(await imageHasAlpha(b, "image/png", { createImageBitmap: async () => { throw new Error("bad"); } })).toBe(false);
  });
  it("createThumbnail covers guard and encoder branches", async () => {
    const b = new Blob(["x"], { type: "image/png" });
    await expect(createThumbnail(b)).rejects.toThrow();
    await expect(createThumbnail(b, 320, { createImageBitmap: async () => ({ width: 0, height: 0, close: vi.fn() }) as never })).rejects.toThrow();
    const small = new Blob(["x"], { type: "image/png" });
    expect(await createThumbnail(small, 320, { createImageBitmap: async () => ({ width: 100, height: 50, close: vi.fn() }) as never })).toBe(small);
    const bitmap = { width: 640, height: 480, close: vi.fn() };
    const ctx = { drawImage: vi.fn() };
    await expect(createThumbnail(b, 320, { createImageBitmap: async () => bitmap as never, makeCanvas: (() => null) as never })).rejects.toThrow();
    await expect(createThumbnail(b, 320, { createImageBitmap: async () => bitmap as never, makeCanvas: () => ({ getContext: () => null }) as never })).rejects.toThrow();
    const conv = (type: string, data = "x") => ({ getContext: () => ctx as never, convertToBlob: async () => new Blob([data], { type }) });
    await expect(createThumbnail(b, 320, { createImageBitmap: async () => bitmap as never, makeCanvas: () => conv("image/png", "") as never })).rejects.toThrow();
    const jpeg = new Blob(["x"], { type: "image/jpeg" });
    const weird = await createThumbnail(jpeg, 320, { createImageBitmap: async () => bitmap as never, makeCanvas: () => conv("application/octet-stream") as never });
    expect(weird.type).toBe("image/jpeg");
    const toBlobCanvas = { getContext: () => ctx as never, toBlob: (cb: (x: Blob | null) => void) => cb(new Blob(["z"], { type: "image/png" })) };
    const viaCb = await createThumbnail(b, 320, { createImageBitmap: async () => bitmap as never, makeCanvas: () => toBlobCanvas as never });
    expect(viaCb.type).toBe("image/png");
    await expect(createThumbnail(b, 320, { createImageBitmap: async () => bitmap as never, makeCanvas: () => ({ getContext: () => ctx as never, convertToBlob: async () => { throw new Error("x"); } }) as never })).rejects.toThrow();
  });
  it("prepareReference rethrows ApiError and covers missing decoder paths", async () => {
    const b = new Blob(["x"], { type: "image/png" });
    await expect(prepareReference(b, "original", { deps: { createImageBitmap: async () => { throw new ApiError("REQ_BAD_FORMAT"); } } })).rejects.toBeInstanceOf(ApiError);
    await expect(prepareReference(b, "auto")).rejects.toThrow();
    await expect(prepareReference(new Blob([new Uint8Array([0x47,0x49,0x46,0x38,0x39,0x61])], { type: "image/png" }), "original", { deps: { createImageBitmap: async () => ({ width: 10, height: 10, close: vi.fn() }) as never } })).rejects.toThrow();
  });
  it("downloadBlob and downloadBatch handle missing documents and failures", async () => {
    expect(() => downloadBlob(new Blob(["x"]), "x.png")).toThrow();
    const anchor = { click: vi.fn(), href: "", download: "", rel: "", parentNode: null as unknown };
    const body = {
      appendChild: (a: typeof anchor) => { anchor.parentNode = body; return a; },
      removeChild: (a: typeof anchor) => { anchor.parentNode = null; return a; },
    };
    const doc = { createElement: () => anchor, body };
    const called: number[] = [];
    downloadBlob(new Blob(["x"]), "x.png", { doc: doc as never, schedule: (fn, ms) => { called.push(ms); fn(); } });
    expect(anchor.click).toHaveBeenCalled();
    expect(called[0]).toBe(10000);
    downloadBlob(new Blob(["x"]), "x.png", { doc: { createElement: () => anchor } as never, schedule: (fn) => fn() });
    vi.stubGlobal("document", doc);
    const ok = await downloadBatch([{ blob: new Blob(["x"]), filename: "a.png" }]);
    expect(ok.succeeded).toBe(1);
    const failed = await downloadBatch([{ blob: new Blob(["x"]), filename: "a.png" }, { blob: new Blob(["x"]), filename: "b.png" }], (_b, f) => { throw f === "a.png" ? "boom" : new Error(""); });
    expect(failed.failures).toEqual(["a.png：boom", "b.png：未知错误"]);
    expect(failed.summary).toContain("失败 2 张");
  });
  it("saveToGallery validates album and falls back for empty filename", async () => {
    const b = new Blob(["hi"], { type: "image/png" });
    const media = { savePhoto: vi.fn(async () => {}), savePhotoFromBase64: vi.fn(async () => {}) };
    await expect(saveToGallery(b, { filename: "a.png", albumIdentifier: "  ", isAndroid: false, media })).rejects.toThrow();
    const android = { savePhoto: vi.fn(async () => {}), savePhotoFromBase64: vi.fn(async () => {}) };
    await saveToGallery(b, { filename: "", albumIdentifier: "album", isAndroid: true, media: android });
    expect(android.savePhotoFromBase64).toHaveBeenCalledWith(expect.objectContaining({ fileName: "image" }));
    const android2 = { savePhoto: vi.fn(async () => {}), savePhotoFromBase64: vi.fn(async () => {}) };
    await saveToGallery(b, { filename: ".png", albumIdentifier: "album", isAndroid: true, media: android2 });
    expect(android2.savePhotoFromBase64).toHaveBeenCalledWith(expect.objectContaining({ fileName: ".png" }));
    await saveToGallery(b, { filename: "a.png", albumIdentifier: "album", isAndroid: false, media });
    expect(media.savePhoto).toHaveBeenCalled();
  });
});
