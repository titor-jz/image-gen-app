import { afterEach, describe, expect, it, vi } from "vitest";
import { probeMaxTier, type ProbeDeps, type ProbeStep } from "@/lib/client/capabilities";
import { createStorage } from "@/lib/client/storage";
import { memoryStorage } from "../helpers/memory-storage";

const BASE_KEY = "p1:0123456789abcdef";
const profile = { id: "p1", name: "主节点", baseUrl: "https://relay.example/v1", apiKey: "sk-secret", proxyUrl: "" };

function pngBytes(w: number, h: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, w); view.setUint32(20, h);
  return bytes;
}
function b64(w: number, h: number): string {
  let s = ""; for (const b of pngBytes(w, h)) s += String.fromCharCode(b); return btoa(s);
}
function deps(fetchImpl: ProbeDeps["fetch"], patch: Partial<ProbeDeps> = {}): ProbeDeps {
  return { fetch: fetchImpl, storage: createStorage(memoryStorage()), profile, baseKey: BASE_KEY, model: "m", now: () => 1, ...patch };
}
function run(fetchImpl: ProbeDeps["fetch"], patch: Partial<ProbeDeps> = {}) {
  const steps: ProbeStep[] = [];
  return probeMaxTier(deps(fetchImpl, { onStep: (s) => steps.push(s), ...patch })).then((result) => ({ result, steps }));
}
function resp(body: string, status = 200, type = "application/json") { return new Response(body, { status, headers: { "content-type": type } }); }

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("probe edge branches", () => {
  it("maps HTTP statuses and error body shapes", async () => {
    expect((await run(async () => resp("plain", 401, "text/plain"))).steps[0].errorCode).toBe("AUTH_INVALID_KEY");
    expect((await run(async () => resp("plain", 403, "text/plain"))).steps[0].errorCode).toBe("AUTH_FORBIDDEN");
    expect((await run(async () => resp(JSON.stringify({ code: "GEN_UPSTREAM_BAD_RESPONSE" }), 400))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp(JSON.stringify("x"), 400))).steps[0].errorCode).toBe("GEN_UPSTREAM_FAILED");
    expect((await run(async () => resp(JSON.stringify({ error: "bad" }), 400))).steps[0].errorCode).toBe("GEN_UPSTREAM_FAILED");
    expect((await run(async () => resp(JSON.stringify([]), 400))).steps[0].errorCode).toBe("GEN_UPSTREAM_FAILED");
    expect((await run(async () => resp(JSON.stringify({ error: { code: "NOPE" } }), 400))).steps[0].errorCode).toBe("GEN_UPSTREAM_FAILED");
  });

  it("covers malformed JSON, empty bodies and NDJSON error frames", async () => {
    expect((await run(async () => resp(""))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp(" "))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp("not-json"))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp("null"))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp("[]"))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp("\n5\n", 200, "application/x-ndjson"))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp("not-json", 200, "application/x-ndjson"))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp("{\"type\":\"heartbeat\"}\n{\"type\":\"nope\"}", 200, "application/x-ndjson"))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp("\n\n", 200, "application/x-ndjson"))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp(JSON.stringify({ type: "error", error: "boom" })))).steps[0].errorCode).toBe("GEN_UPSTREAM_FAILED");
    expect((await run(async () => resp(JSON.stringify({ type: "error", error: { code: "NOPE" } })))).steps[0].errorCode).toBe("GEN_UPSTREAM_FAILED");
    expect((await run(async () => resp(JSON.stringify({ type: "error", error: { code: "GEN_UPSTREAM_BAD_RESPONSE" } })))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    expect((await run(async () => resp(JSON.stringify({ images: [] })))).steps[0].errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
  });

  it("accepts old-format NDJSON and permissive image payloads", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async (blob: Blob) => { const b = new Uint8Array(await blob.arrayBuffer()); const v = new DataView(b.buffer); return { width: v.getUint32(16), height: v.getUint32(20), close: vi.fn() }; }));
    const big = b64(10000, 10000);
    const r1 = await run(async () => resp('\n{"type":"heartbeat"}\n{"b64_json":"' + big + '"}\n', 200, "application/x-ndjson"));
    expect(r1.result?.tier).toBe("4k"); expect(r1.steps[0].status).toBe("supported");
    const r2 = await run(async () => resp(JSON.stringify({ type: "result", images: [{ b64_json: big, mime: 5 }] }), 200, "application/x-ndjson"));
    expect(r2.result?.tier).toBe("4k");
    const r3 = await run(async () => resp(JSON.stringify({ images: [{ b64_json: "", mime: "image/png" }], b64_json: big, mime: "image/png" })));
    expect(r3.result?.tier).toBe("4k");
    const r4 = await run(async () => resp(JSON.stringify({ type: "result", images: [{ b64_json: big }] }), 200, "application/x-ndjson"));
    expect(r4.result?.tier).toBe("4k");
  });

  it("survives observer/storage failures and classifies network errors", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 10000, height: 10000, close: vi.fn() })));
    const big = b64(10000, 10000);
    const d = deps(async () => resp(JSON.stringify({ b64_json: big })));
    d.onStep = () => { throw new Error("observer"); };
    expect((await probeMaxTier(d))?.tier).toBe("4k");
    const d2 = deps(async () => resp(JSON.stringify({ b64_json: big })));
    vi.spyOn(d2.storage, "writeNodeSizeCapabilities").mockImplementation(() => { throw new Error("storage"); });
    expect((await probeMaxTier(d2))?.tier).toBe("4k");
    const net = await run(async () => { throw new TypeError("network"); });
    expect(net.steps[0].errorCode).toBe("GEN_UPSTREAM_NETWORK");
    const str = await run(async () => { throw "boom"; });
    expect(str.steps[0].errorCode).toBe("GEN_UPSTREAM_NETWORK");
  });

  it("aborts while reading response streams", async () => {
    for (const status of [200, 500]) {
      const ac = new AbortController();
      const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("heartbeat\n")); setTimeout(() => ac.abort(), 0); } });
      const steps: ProbeStep[] = [];
      const result = await probeMaxTier(deps(async () => new Response(stream, { status, headers: { "content-type": "application/x-ndjson" } }), { signal: ac.signal, onStep: (s) => steps.push(s) }));
      expect(result).toBeNull();
      expect(steps[0].errorCode).toBe("CLIENT_CANCELLED");
    }
  });
});
