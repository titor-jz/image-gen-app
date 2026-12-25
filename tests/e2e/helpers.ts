import { expect, type Page } from "@playwright/test";
import { deflateSync } from "node:zlib";
import type { MockUpstream } from "../helpers/mockUpstream";

export type SeedProfile = {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  proxyUrl?: string;
  accessToken?: string;
  customModels?: string[];
  optimizeModel?: string;
  kind?: "gpt" | "banana";
};

export type SeedSettings = {
  defaultModel?: string;
  defaultSize?: string;
  defaultQuality?: string;
  defaultN?: number;
  refQuality?: string;
  defaultOutputFormat?: string;
  mode?: string;
};

const KEYS = {
  profiles: "image-gen-api-profiles",
  activeId: "image-gen-api-active",
  settings: "image-gen-settings",
  theme: "image-gen-theme",
} as const;

export async function seedApp(
  page: Page,
  options: {
    profile?: Partial<SeedProfile> & { baseUrl: string };
    profiles?: SeedProfile[];
    activeId?: string;
    settings?: SeedSettings;
    theme?: "light" | "dark";
    path?: string;
  }
): Promise<void> {
  const base = options.profile ?? (options.profiles?.[0] as SeedProfile | undefined);
  if (!base) throw new Error("seedApp requires a profile");
  const profiles: Array<Partial<SeedProfile> & { id: string; baseUrl: string }> = options.profiles ?? [
    { id: "p1", name: "测试节点", apiKey: "sk-e2e", proxyUrl: "", ...base },
  ];
  const normalized = profiles.map((profile) => ({ proxyUrl: "", apiKey: "sk-e2e", name: "测试节点", ...profile }));
  const activeId = options.activeId ?? normalized[0].id;
  const settings = {
    defaultModel: "gpt-image-2",
    defaultSize: "auto",
    defaultQuality: "1k",
    defaultN: 1,
    refQuality: "auto",
    defaultOutputFormat: "static",
    mode: "standard",
    ...(options.settings ?? {}),
  };
  const theme = options.theme ?? "light";
  await page.addInitScript(
    (payload) => {
      if (sessionStorage.getItem("__e2e_seeded") === "1") return;
      sessionStorage.setItem("__e2e_seeded", "1");
      localStorage.setItem(payload.keys.profiles, JSON.stringify(payload.profiles));
      localStorage.setItem(payload.keys.activeId, payload.activeId);
      localStorage.setItem(payload.keys.settings, JSON.stringify(payload.settings));
      localStorage.setItem(payload.keys.theme, payload.theme);
    },
    { keys: KEYS, profiles: normalized, activeId, settings, theme }
  );
  await page.goto(options.path ?? "/");
  await waitForAppReady(page);
}

export async function waitForAppReady(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "生成", exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("正在加载…")).toHaveCount(0);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Build a real PNG image of the given size and RGB color. */
export function pngBytes(width = 64, height = 64, rgb: [number, number, number] = [238, 59, 48]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = y * stride + 1 + x * 3;
      raw[offset] = rgb[0];
      raw[offset + 1] = rgb[1];
      raw[offset + 2] = rgb[2];
    }
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

/** Build a PNG with an alpha channel (color type 6): opaque center, transparent corners. */
export function pngRgbaBytes(width = 64, height = 64): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = y * stride + 1 + x * 4;
      const corner = x < 8 || y < 8;
      raw[offset] = 238;
      raw[offset + 1] = 59;
      raw[offset + 2] = 48;
      raw[offset + 3] = corner ? 0 : 255;
    }
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

export function imageDataUrl(bytes: Buffer, mime = "image/png"): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function gifBytes(): Buffer {
  // Minimal valid 1x1 GIF89a.
  return Buffer.from(
    "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    "base64"
  );
}

export function svgText(color = "#ff0000"): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><defs><linearGradient id="g"><stop offset="0" stop-color="${color}"/><stop offset="1" stop-color="#0000ff"/></linearGradient></defs><g id="bg"><rect width="64" height="64" fill="url(#g)"/></g><g id="dot"><circle cx="32" cy="32" r="16" fill="#ffffff"/></g></svg>`;
}

export function captureRequests(upstream: MockUpstream) {
  return {
    all: () => upstream.requests.slice(),
    count: (pathname: string) => upstream.requests.filter((request) => new URL(request.url).pathname === pathname).length,
    forPath: (pathname: string) => upstream.requests.filter((request) => new URL(request.url).pathname === pathname),
  };
}

export async function openHistory(page: Page): Promise<void> {
  await page.getByRole("button", { name: "历史记录" }).click();
  await expect(page.getByText(/共 \d+ 条/)).toBeVisible();
}

export async function generateAndWait(page: Page, prompt: string, expectedCount: number): Promise<void> {
  const editor = page.getByLabel("提示词");
  await editor.fill(prompt);
  await page.getByRole("button", { name: "生成", exact: true }).click();
  await expect(page.locator("[data-result-id]")).toHaveCount(expectedCount, { timeout: 30_000 });
}

/** Open the v4 database in the page and seed legacy history records. */
export async function seedLegacyV4(
  page: Page,
  records: Array<Record<string, unknown>>
): Promise<void> {
  await page.evaluate(async (items) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("image-gen-db", 4);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains("history")) {
          const history = database.createObjectStore("history", { keyPath: "id" });
          history.createIndex("createdAt", "createdAt");
          history.createIndex("byModeCreated", ["mode", "createdAt"]);
        }
        if (!database.objectStoreNames.contains("prompt_cache")) {
          database.createObjectStore("prompt_cache", { keyPath: "hash" });
        }
        if (!database.objectStoreNames.contains("in_flight")) {
          const inFlight = database.createObjectStore("in_flight", { keyPath: "id" });
          inFlight.createIndex("promptHash", "promptHash");
          inFlight.createIndex("status", "status");
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction(["history"], "readwrite");
      for (const item of items) tx.objectStore("history").put(item);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, records);
}

export async function readIndexedDb(page: Page, dbName: string, store: string): Promise<unknown[]> {
  return page.evaluate(
    async ({ dbName: name, store: storeName }) => {
      const databases = await indexedDB.databases();
      if (!databases.some((info) => info.name === name)) return [];
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        if (!db.objectStoreNames.contains(storeName)) return [];
        const tx = db.transaction([storeName], "readonly");
        return await new Promise<unknown[]>((resolve, reject) => {
          const request = tx.objectStore(storeName).getAll();
          request.onsuccess = () => resolve(request.result as unknown[]);
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
    },
    { dbName, store }
  );
}

export async function legacyHistoryCount(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases();
    if (!databases.some((info) => info.name === "image-gen-db")) return 0;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("image-gen-db");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains("history")) return 0;
      const tx = db.transaction(["history"], "readonly");
      return await new Promise<number>((resolve, reject) => {
        const request = tx.objectStore("history").count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

export async function collectPageErrors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  return errors;
}
