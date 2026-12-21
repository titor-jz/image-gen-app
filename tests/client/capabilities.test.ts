import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiProfile, ClientStorage } from "@/lib/client/storage";
import { createStorage } from "@/lib/client/storage";
import {
  PROBE_MAX_RESPONSE_BYTES,
  PROBE_PROMPT,
  PROBE_SUPPORT_RATIO,
  PROBE_TIMEOUT_MS,
  capabilitySummary,
  observeSizeOutcome,
  probeMaxTier,
  readAsyncCapability,
  readSizeCapabilities,
  recordSizeCapability,
  rememberAsyncCapability,
  shouldSkipAsync,
  sizeCapabilityStorageKey,
  type ProbeDeps,
  type ProbeStep,
  type SizeTier,
} from "@/lib/client/capabilities";
import { memoryStorage } from "../helpers/memory-storage";

const NOW = 1_800_000_000_000;
const BASE_KEY = "p1:0123456789abcdef";
const TTL = 7 * 24 * 60 * 60 * 1000;
const profile: ApiProfile = {
  id: "p1",
  name: "主节点",
  baseUrl: "https://relay.example/v1",
  apiKey: "sk-probe-secret",
  proxyUrl: "http://127.0.0.1:7897",
  accessToken: "access-token-must-not-leak",
};

let storage: ClientStorage;

function makeStorage(): ClientStorage {
  return createStorage(memoryStorage());
}

function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function pngB64(width: number, height: number): string {
  let binary = "";
  for (const byte of pngBytes(width, height)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function imageAt(width: number, height: number): { b64_json: string; mime: string } {
  return { b64_json: pngB64(width, height), mime: "image/png" };
}

function stubImageDecoder(): void {
  vi.stubGlobal("createImageBitmap", vi.fn(async (blob: Blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length < 24) throw new Error("bad image");
    const view = new DataView(bytes.buffer);
    return { width: view.getUint32(16), height: view.getUint32(20), close: vi.fn() };
  }));
}

function jsonImageResponse(width: number, height: number): Response {
  return new Response(JSON.stringify({ images: [imageAt(width, height)] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function httpErrorResponse(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: { code, message: "failed", status } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function probeDeps(fetchImpl: typeof fetch, patch: Partial<ProbeDeps> = {}): ProbeDeps {
  return {
    fetch: fetchImpl,
    storage,
    profile,
    baseKey: BASE_KEY,
    model: "gpt-image-2",
    now: () => NOW,
    ...patch,
  };
}

function formField(init: RequestInit | undefined, name: string): string | null {
  return (init?.body as FormData).get(name) as string | null;
}

beforeEach(() => {
  storage = makeStorage();
  stubImageDecoder();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("capability memory", () => {
  it("[DATA-03] async capability TTL is inclusive at 7 days and expired reads never write", async () => {
    await rememberAsyncCapability(storage, BASE_KEY, false, NOW);
    expect(storage.readNodeCapabilities()[BASE_KEY]).toEqual({ async: false, testedAt: NOW });
    expect(readAsyncCapability(storage, BASE_KEY, NOW + TTL)).toBe(false);
    expect(shouldSkipAsync(storage, BASE_KEY, NOW + TTL)).toBe(true);
    expect(readAsyncCapability(storage, BASE_KEY, NOW + TTL + 1)).toBeNull();
    expect(shouldSkipAsync(storage, BASE_KEY, NOW + TTL + 1)).toBe(false);
    expect(storage.readNodeCapabilities()[BASE_KEY]).toEqual({ async: false, testedAt: NOW });
  });

  it("[DATA-03] rememberAsyncCapability merges maps and shouldSkipAsync only trusts fresh async:false", async () => {
    storage.writeNodeCapabilities({ other: { async: true, testedAt: NOW } });
    await rememberAsyncCapability(storage, BASE_KEY, true, NOW);
    expect(readAsyncCapability(storage, BASE_KEY, NOW)).toBe(true);
    expect(shouldSkipAsync(storage, BASE_KEY, NOW)).toBe(false);
    expect(storage.readNodeCapabilities().other).toEqual({ async: true, testedAt: NOW });
    await rememberAsyncCapability(storage, BASE_KEY, false, NOW + 1);
    expect(shouldSkipAsync(storage, BASE_KEY, NOW + 1)).toBe(true);
    expect(shouldSkipAsync(storage, BASE_KEY, NOW + 1 + TTL + 1)).toBe(false);
    expect(shouldSkipAsync(storage, "missing", NOW)).toBe(false);
  });

  it("[DATA-03] readSizeCapabilities filters expired entries without rewriting storage", async () => {
    await recordSizeCapability(storage, BASE_KEY, "4k", "degraded", NOW);
    expect(readSizeCapabilities(storage, BASE_KEY, NOW + TTL)).toEqual({
      "4k": { tier: "4k", status: "degraded", inferred: false, testedAt: NOW },
    });
    expect(readSizeCapabilities(storage, BASE_KEY, NOW + TTL + 1)).toEqual({});
    expect(readSizeCapabilities(storage, "other-key", NOW)).toEqual({});
  });

  it("[DATA-03] recordSizeCapability infers lower tiers as supported from a 4k success", async () => {
    storage.writeNodeSizeCapabilities({ "other:1k": { tier: "1k", status: "degraded", testedAt: 5 } });
    await recordSizeCapability(storage, BASE_KEY, "4k", "supported", NOW);
    const caps = readSizeCapabilities(storage, BASE_KEY, NOW);
    expect(caps["4k"]).toEqual({ tier: "4k", status: "supported", inferred: false, testedAt: NOW });
    expect(caps["2k"]).toEqual({ tier: "2k", status: "supported", inferred: true, testedAt: NOW });
    expect(caps["1k"]).toEqual({ tier: "1k", status: "supported", inferred: true, testedAt: NOW });
    expect(storage.readNodeSizeCapabilities()["other:1k"]).toEqual({ tier: "1k", status: "degraded", testedAt: 5 });
  });

  it("[DATA-03] degraded and unsupported infer upward without overwriting fresh measured tiers", async () => {
    await recordSizeCapability(storage, BASE_KEY, "1k", "degraded", NOW);
    let caps = readSizeCapabilities(storage, BASE_KEY, NOW);
    expect(caps["1k"]).toMatchObject({ status: "degraded", inferred: false });
    expect(caps["2k"]).toMatchObject({ status: "degraded", inferred: true, testedAt: NOW });
    expect(caps["4k"]).toMatchObject({ status: "degraded", inferred: true, testedAt: NOW });

    storage = makeStorage();
    await recordSizeCapability(storage, BASE_KEY, "2k", "supported", NOW);
    await recordSizeCapability(storage, BASE_KEY, "1k", "unsupported", NOW + 1);
    caps = readSizeCapabilities(storage, BASE_KEY, NOW + 1);
    expect(caps["1k"]).toMatchObject({ status: "unsupported", inferred: false, testedAt: NOW + 1 });
    expect(caps["2k"]).toMatchObject({ status: "supported", inferred: false, testedAt: NOW });
    expect(caps["4k"]).toMatchObject({ status: "unsupported", inferred: true, testedAt: NOW + 1 });

    await recordSizeCapability(storage, BASE_KEY, "4k", "supported", NOW + 2);
    caps = readSizeCapabilities(storage, BASE_KEY, NOW + 2);
    expect(caps["4k"]).toMatchObject({ status: "supported", inferred: false });
    // A non-contradictory fresh measurement stays measured; only contradictions are replaced.
    expect(caps["2k"]).toMatchObject({ status: "supported", inferred: false, testedAt: NOW });
    expect(caps["1k"]).toMatchObject({ status: "supported", inferred: true, testedAt: NOW + 2 });

    await recordSizeCapability(storage, BASE_KEY, "2k", "degraded", NOW + 3);
    caps = readSizeCapabilities(storage, BASE_KEY, NOW + 3);
    expect(caps["2k"]).toMatchObject({ status: "degraded", inferred: false, testedAt: NOW + 3 });
    expect(caps["4k"]).toMatchObject({ status: "supported", inferred: false, testedAt: NOW + 2 });
  });

  it("[DATA-03] capabilitySummary uses the four exact texts and distinguishes inferred from measured", async () => {
    expect(capabilitySummary(storage, BASE_KEY, NOW)).toBe("实测各档均被拒");
    await recordSizeCapability(storage, BASE_KEY, "2k", "supported", NOW);
    expect(capabilitySummary(storage, BASE_KEY, NOW)).toBe("实测可用至 2K");
    await recordSizeCapability(storage, BASE_KEY, "4k", "supported", NOW);
    expect(capabilitySummary(storage, BASE_KEY, NOW)).toBe("实测可用至 4K");
    storage = makeStorage();
    storage.writeNodeSizeCapabilities({
      [sizeCapabilityStorageKey(BASE_KEY, "2k")]: { tier: "2k", status: "supported", inferred: true, testedAt: NOW },
    });
    expect(capabilitySummary(storage, BASE_KEY, NOW)).toBe("推断可用至 2K");
    storage = makeStorage();
    await recordSizeCapability(storage, BASE_KEY, "1k", "degraded", NOW);
    expect(capabilitySummary(storage, BASE_KEY, NOW)).toBe("实测出图偏小");
    storage = makeStorage();
    await recordSizeCapability(storage, BASE_KEY, "1k", "unsupported", NOW);
    expect(capabilitySummary(storage, BASE_KEY, NOW)).toBe("实测各档均被拒");
  });

  it("[DATA-03] observeSizeOutcome records static outcomes at 0.9 and ignores gif, svg, auto and zero dims", async () => {
    const input = { tier: "1k" as SizeTier, format: "static" as const, size: "1:1" as const };
    await observeSizeOutcome(storage, BASE_KEY, { ...input, actualWidth: 922, actualHeight: 922 }, NOW);
    expect(readSizeCapabilities(storage, BASE_KEY, NOW)["1k"]).toMatchObject({
      status: "supported", inferred: false, testedAt: NOW,
    });
    expect(PROBE_SUPPORT_RATIO).toBe(0.9);
    storage = makeStorage();
    await observeSizeOutcome(storage, BASE_KEY, { ...input, actualWidth: 921, actualHeight: 921 }, NOW);
    expect(readSizeCapabilities(storage, BASE_KEY, NOW)["1k"]).toMatchObject({ status: "degraded", inferred: false });
    for (const ignored of [
      { ...input, format: "gif" as const, actualWidth: 1024, actualHeight: 1024 },
      { ...input, format: "svg" as const, actualWidth: 1024, actualHeight: 1024 },
      { ...input, size: "auto" as const, actualWidth: 1024, actualHeight: 1024 },
      { ...input, actualWidth: 0, actualHeight: 1024 },
      { ...input, actualWidth: 1024, actualHeight: 0 },
    ]) {
      storage = makeStorage();
      await observeSizeOutcome(storage, BASE_KEY, ignored, NOW);
      expect(await storage.readNodeSizeCapabilities()).toEqual({});
    }
  });
});

describe("probeMaxTier", () => {
  it("[DATA-14] a 4k success stops immediately, reports the step, and records the measurement", async () => {
    const fetchMock = vi.fn(async () => jsonImageResponse(3072, 3072));
    const steps: ProbeStep[] = [];
    const deps = probeDeps(fetchMock as unknown as typeof fetch, { onStep: (step) => steps.push(step) });
    await expect(probeMaxTier(deps)).resolves.toEqual({ tier: "4k", status: "supported" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([{ tier: "4k", status: "supported" }]);
    const caps = readSizeCapabilities(storage, BASE_KEY, NOW);
    expect(caps["4k"]).toEqual({ tier: "4k", status: "supported", inferred: false, testedAt: NOW });
    expect(caps["2k"]).toMatchObject({ status: "supported", inferred: true, testedAt: NOW });
  });

  it("[DATA-03] tiers are probed serially 4k then 2k, and a failure is never recorded", async () => {
    const tiers: string[] = [];
    let active = 0;
    let maxActive = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const tier = String(formField(init, "quality"));
      tiers.push(tier);
      await Promise.resolve();
      active -= 1;
      if (tier === "4k") return httpErrorResponse(500, "GEN_UPSTREAM_FAILED");
      return jsonImageResponse(2048, 2048);
    });
    const steps: ProbeStep[] = [];
    const result = await probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch, { onStep: (step) => steps.push(step) }));
    expect(tiers).toEqual(["4k", "2k"]);
    expect(maxActive).toBe(1);
    expect(steps).toEqual([
      { tier: "4k", status: "failed", errorCode: "GEN_UPSTREAM_FAILED" },
      { tier: "2k", status: "supported" },
    ]);
    expect(result).toEqual({ tier: "2k", status: "supported" });
    const caps = readSizeCapabilities(storage, BASE_KEY, NOW);
    expect(caps["4k"]).toBeUndefined();
    expect(caps["2k"]).toMatchObject({ status: "supported", inferred: false });
  });

  it("[DATA-14] probe sends exactly the documented form fields and profile headers without accessToken", async () => {
    let captured: { url: string; init: RequestInit } | undefined;
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return jsonImageResponse(3072, 3072);
    });
    await probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch));
    expect(captured?.url).toBe("/api/generate");
    const init = captured!.init;
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "x-api-key": "sk-probe-secret",
      "x-base-url": "https://relay.example/v1",
      "x-proxy-url": "http://127.0.0.1:7897",
    });
    expect(JSON.stringify(init.headers)).not.toContain("access-token-must-not-leak");
    expect(init.credentials).toBeUndefined();
    const body = init.body as FormData;
    expect([...body.keys()].sort()).toEqual(["asyncMode", "format", "model", "prompt", "quality", "size"]);
    expect(body.get("prompt")).toBe(PROBE_PROMPT);
    expect(body.get("model")).toBe("gpt-image-2");
    expect(body.get("size")).toBe("1:1");
    expect(body.get("quality")).toBe("4k");
    expect(body.get("format")).toBe("static");
    expect(body.get("asyncMode")).toBe("skip");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("[DATA-03] 401, 403, 429 and network failures fail every tier without writing storage", async () => {
    const scenarios: Array<{ code: string; run: () => typeof fetch }> = [
      { code: "AUTH_INVALID_KEY", run: () => vi.fn(async () => httpErrorResponse(401, "AUTH_INVALID_KEY")) as unknown as typeof fetch },
      { code: "AUTH_FORBIDDEN", run: () => vi.fn(async () => httpErrorResponse(403, "AUTH_FORBIDDEN")) as unknown as typeof fetch },
      { code: "GEN_UPSTREAM_FAILED", run: () => vi.fn(async () => httpErrorResponse(429, "GEN_UPSTREAM_FAILED")) as unknown as typeof fetch },
      { code: "GEN_UPSTREAM_NETWORK", run: () => vi.fn(async () => { throw new TypeError("network down"); }) as unknown as typeof fetch },
    ];
    for (const scenario of scenarios) {
      storage = makeStorage();
      const steps: ProbeStep[] = [];
      const result = await probeMaxTier(probeDeps(scenario.run(), { onStep: (step) => steps.push(step) }));
      expect(result).toBeNull();
      expect(steps).toEqual(["4k", "2k", "1k"].map((tier) => ({ tier, status: "failed", errorCode: scenario.code })));
      expect(storage.readNodeSizeCapabilities()).toEqual({});
    }
  });

  it("[DATA-14] heartbeat plus result NDJSON without a trailing newline is accepted", async () => {
    const body = '{"type":"heartbeat"}\n' + JSON.stringify({ type: "result", images: [imageAt(3072, 3072)] });
    const fetchMock = vi.fn(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/x-ndjson; charset=utf-8" },
    }));
    const steps: ProbeStep[] = [];
    const result = await probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch, { onStep: (step) => steps.push(step) }));
    expect(result).toEqual({ tier: "4k", status: "supported" });
    expect(steps).toEqual([{ tier: "4k", status: "supported" }]);
  });

  it("[DATA-14] a plain JSON image below 0.9 is degraded; top-level b64_json is accepted too", async () => {
    const degradedFetch = vi.fn(async () => jsonImageResponse(1536, 1536));
    const steps: ProbeStep[] = [];
    const result = await probeMaxTier(probeDeps(degradedFetch as unknown as typeof fetch, { onStep: (step) => steps.push(step) }));
    expect(result).toEqual({ tier: "4k", status: "degraded" });
    expect(steps).toEqual([{ tier: "4k", status: "degraded" }]);
    expect(degradedFetch).toHaveBeenCalledTimes(1);
    expect(readSizeCapabilities(storage, BASE_KEY, NOW)["4k"]).toMatchObject({
      status: "degraded", inferred: false, testedAt: NOW,
    });

    storage = makeStorage();
    const bare = vi.fn(async () => new Response(JSON.stringify({ b64_json: pngB64(3072, 3072) }), { status: 200 }));
    await expect(probeMaxTier(probeDeps(bare as unknown as typeof fetch))).resolves.toEqual({ tier: "4k", status: "supported" });
  });

  it("[DATA-14] malformed bodies, heartbeats only, empty images and bad image bytes fail without storage", async () => {
    const bodies = [
      "not json",
      JSON.stringify({ type: "heartbeat" }) + "\n",
      JSON.stringify({ images: [] }),
      JSON.stringify({ images: [{ b64_json: btoa("definitely not an image"), mime: "image/png" }] }),
      "{",
    ];
    for (const body of bodies) {
      storage = makeStorage();
      const steps: ProbeStep[] = [];
      const mock = vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
      const result = await probeMaxTier(probeDeps(mock as unknown as typeof fetch, { onStep: (step) => steps.push(step) }));
      expect(result).toBeNull();
      expect(steps).toHaveLength(3);
      expect(steps.every((step) => step.status === "failed" && step.errorCode === "GEN_UPSTREAM_BAD_RESPONSE")).toBe(true);
      expect(storage.readNodeSizeCapabilities()).toEqual({});
    }
  });

  it("[DATA-14] an NDJSON error frame is surfaced as a failed step without writing storage", async () => {
    const body = '{"type":"heartbeat"}\n' + JSON.stringify({ type: "error", status: 502, error: { code: "GEN_UPSTREAM_NETWORK", message: "x", status: 502 } });
    const mock = vi.fn(async () => new Response(body, { headers: { "content-type": "application/x-ndjson" } }));
    const steps: ProbeStep[] = [];
    await expect(probeMaxTier(probeDeps(mock as unknown as typeof fetch, { onStep: (step) => steps.push(step) }))).resolves.toBeNull();
    expect(steps).toHaveLength(3);
    expect(steps.every((step) => step.status === "failed" && step.errorCode === "GEN_UPSTREAM_NETWORK")).toBe(true);
    expect(storage.readNodeSizeCapabilities()).toEqual({});
  });

  it("[DATA-03] the total 60s timeout aborts the request signal, reports TASK_TIMEOUT, and stops probing", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal as AbortSignal);
      return new Promise<Response>(() => {});
    });
    const steps: ProbeStep[] = [];
    const pending = probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch, { onStep: (step) => steps.push(step) }));
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS - 1);
    expect(signals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([{ tier: "4k", status: "failed", errorCode: "TASK_TIMEOUT" }]);
    expect(storage.readNodeSizeCapabilities()).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it("[DATA-03] an onStep abort stops lower tiers; an externally aborted signal makes no request", async () => {
    const ctl = new AbortController();
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        (init?.signal as AbortSignal).addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    const steps: ProbeStep[] = [];
    const pending = probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch, {
      signal: ctl.signal,
      onStep: (step) => steps.push(step),
    }));
    ctl.abort();
    await expect(pending).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([{ tier: "4k", status: "failed", errorCode: "CLIENT_CANCELLED" }]);
    expect(storage.readNodeSizeCapabilities()).toEqual({});

    const already = new AbortController();
    already.abort();
    const unused = vi.fn(async () => jsonImageResponse(3072, 3072));
    await expect(probeMaxTier(probeDeps(unused as unknown as typeof fetch, { signal: already.signal }))).resolves.toBeNull();
    expect(unused).not.toHaveBeenCalled();
  });

  it("[DATA-03] an onStep callback that aborts stops the sequence after the failed tier", async () => {
    vi.useFakeTimers();
    const ctl = new AbortController();
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    const steps: ProbeStep[] = [];
    const pending = probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch, {
      signal: ctl.signal,
      onStep: (step) => { steps.push(step); ctl.abort(); },
    }));
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    await expect(pending).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([{ tier: "4k", status: "failed", errorCode: "TASK_TIMEOUT" }]);
  });

  it("[DATA-03] timer and abort listener are cleaned up after a successful probe", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => jsonImageResponse(3072, 3072));
    await probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch));
    expect(vi.getTimerCount()).toBe(0);
  });
  it("[DATA-03] oversized probe responses fail without writing capabilities", async () => {
    const oversized = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(PROBE_MAX_RESPONSE_BYTES + 1));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const fetchMock = vi.fn(async () => oversized());
    const steps: ProbeStep[] = [];
    const result = await probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch, {
      onStep: (step) => { steps.push(step); },
    }));
    expect(result).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(steps).toEqual([
      { tier: "4k", status: "failed", errorCode: "GEN_UPSTREAM_BAD_RESPONSE" },
      { tier: "2k", status: "failed", errorCode: "GEN_UPSTREAM_BAD_RESPONSE" },
      { tier: "1k", status: "failed", errorCode: "GEN_UPSTREAM_BAD_RESPONSE" },
    ]);
    expect(storage.readNodeSizeCapabilities()).toEqual({});
  });

  it("[DATA-03] abort during image measurement is cancelled and never records a tier", async () => {
    const ctl = new AbortController();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => {
      ctl.abort();
      return { width: 3072, height: 3072, close: vi.fn() };
    }));
    const fetchMock = vi.fn(async () => jsonImageResponse(3072, 3072));
    const steps: ProbeStep[] = [];
    const pending = probeMaxTier(probeDeps(fetchMock as unknown as typeof fetch, {
      signal: ctl.signal,
      onStep: (step) => { steps.push(step); },
    }));
    await expect(pending).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([{ tier: "4k", status: "failed", errorCode: "CLIENT_CANCELLED" }]);
    expect(storage.readNodeSizeCapabilities()).toEqual({});
  });
});
