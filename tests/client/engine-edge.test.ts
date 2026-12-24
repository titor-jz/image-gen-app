import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveResultsMeta, parseNdjsonStream } from "@/lib/client/engine";
import { getErrorMessage } from "@/lib/core/errors";
import { useConfigStore, type ClientResult } from "@/lib/client/state";
import type { InFlightTask, InFlightV5 } from "@/lib/client/db";
import {
  NOW,
  PNG_SIGNATURE,
  engineHarness,
  makeRequest,
  json,
  ndjsonResponse,
  streamResponse,
  resultFrame,
  heartbeatFrame,
  controlledStream,
  closeHarness,
  flushMicrotasks,
  waitFor,
  type EngineHarness,
} from "../helpers/engine";

const harnesses: EngineHarness[] = [];

async function startHarness(opts?: Parameters<typeof engineHarness>[0]): Promise<EngineHarness> {
  const h = await engineHarness(opts);
  harnesses.push(h);
  return h;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) closeHarness(h);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await flushMicrotasks(4);
}

async function eventually<T>(fn: () => Promise<T | null | undefined | false>, attempts = 80): Promise<T> {
  for (let i = 0; i < attempts; i += 1) {
    const value = await fn();
    if (value) return value;
    await settle();
  }
  throw new Error("eventually timed out");
}

function getTask(h: EngineHarness, id: string) {
  return h.engine.getState().tasks.find((task) => task.id === id);
}

function lastTask(h: EngineHarness) {
  return h.engine.getState().tasks.at(-1)!;
}

describe("engine-edge: NDJSON and MIME normalization", () => {
  it("normalizes image/jpg and missing MIME in NDJSON results and deriveResultsMeta", async () => {
    const h = await startHarness();
    const junk = btoa("not-an-image");
    h.http.on("POST", "/api/generate", () => ndjsonResponse([
      { type: "result", images: [{ b64_json: junk, mime: "image/jpg" }, { b64_json: junk, mime: "" }] },
    ]));
    await h.engine.generate(makeRequest());
    const results = h.engine.getState().results;
    expect(results.map((r) => r.mime)).toEqual(["image/jpeg", "image/png"]);
    expect(h.engine.getState().tasks[0].status).toBe("success");
    const empty = await deriveResultsMeta(new Blob([]), { imageId: "i1" }, { id: "i1", mime: "", prompt: "p", model: "m", size: "1:1", createdAt: 1 } as never);
    expect(empty.mime).toBe("image/png");
    const jpg = await deriveResultsMeta(new Blob([], { type: "image/jpg" }), { imageId: "i2" }, { id: "i2", mime: "x", prompt: "p", model: "m", size: "1:1", createdAt: 1 } as never);
    expect(jpg.mime).toBe("image/jpeg");
  });

  it("parseNdjsonStream rejects pre-aborted and mid-read signals and swallows whitespace-only trailing buffers", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(parseNdjsonStream(streamResponse([JSON.stringify(heartbeatFrame()) + "\n"]).body!, () => {}, { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    const c = controlledStream();
    const ac2 = new AbortController();
    const pending = parseNdjsonStream(c.response.body!, () => {}, { signal: ac2.signal });
    await Promise.resolve();
    ac2.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const frames: unknown[] = [];
    await parseNdjsonStream(streamResponse(["   \n\t "]).body!, (f) => frames.push(f));
    expect(frames).toHaveLength(0);
  });

  it("NDJSON: unknown frame types and malformed error payloads map to GEN_UPSTREAM_FAILED", async () => {
    const h = await startHarness();
    const responses = [
      [{ type: "progress" }, { type: "error", error: null }],
      [{ type: "error", error: { code: "WHATEVER", message: "上游失败" } }],
      [{ type: "error", error: { code: 123, details: "细节" } }],
    ];
    let i = 0;
    h.http.on("POST", "/api/generate", () => ndjsonResponse(responses[i++]));
    for (const expected of ["GEN_UPSTREAM_FAILED", "GEN_UPSTREAM_FAILED", "GEN_UPSTREAM_FAILED"]) {
      await h.engine.generate(makeRequest());
      expect(lastTask(h).status).toBe("failed");
      expect(h.engine.getState().errorCode).toBe(expected);
    }
  });

  it("NDJSON: an empty stream, all-invalid images and a null response body are GEN_UPSTREAM_BAD_RESPONSE", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => ndjsonResponse([]));
    await h.engine.generate(makeRequest());
    expect(lastTask(h).status).toBe("failed");
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    h.http.on("POST", "/api/generate", () => ndjsonResponse([{ type: "result", images: [null, { b64_json: "" }, { b64_json: 123 }] }]));
    await h.engine.generate(makeRequest());
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
    h.http.on("POST", "/api/generate", () => new Response(null, { status: 200, headers: { "content-type": "application/x-ndjson" } }));
    await h.engine.generate(makeRequest());
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_BAD_RESPONSE");
  });

  it("HTTP 502 non-JSON and non-Error fetch rejection fail with stable codes", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => new Response("bad gateway", { status: 502 }));
    await h.engine.generate(makeRequest());
    expect(lastTask(h).status).toBe("failed");
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_FAILED");
    h.http.on("POST", "/api/generate", () => { throw "string failure"; });
    await h.engine.generate(makeRequest());
    expect(h.engine.getState().errorCode).toBe("GEN_UPSTREAM_NETWORK");
    expect(lastTask(h).error).toContain("string failure");
  });
});

describe("engine-edge: polling, download and timeout edges", () => {
  it("a missing content-type routes an async task response through consumeAsyncResponse", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => new Response(JSON.stringify({ task_id: "t-noct" }), { status: 200 }));
    h.http.on("GET", "/api/task/t-noct", () => json({ task_id: "t-noct", status: "SUCCESS" }));
    h.http.on("GET", "/api/task/t-noct/content", () => new Response(PNG_SIGNATURE, { status: 200, headers: { "content-type": "image/png" } }));
    await h.engine.generate(makeRequest());
    const taskId = lastTask(h).id;
    expect(lastTask(h).status).toBe("polling");
    await h.advance(1500);
    await settle();
    await eventually(async () => (getTask(h, taskId)?.status === "success" ? true : null));
    expect(h.engine.getState().results[0].mime).toBe("image/png");
  });

  it("poll: HTTP error payload, non-JSON 502, non-JSON 200, null data and FAILED without reason", async () => {
    const h = await startHarness();
    let mode: "payload" | "html" | "text" | "null" | "failed" = "payload";
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-edge" }));
    h.http.on("GET", "/api/task/t-edge", () => {
      if (mode === "payload") return json({ error: { code: "TASK_FAILED", message: "x", status: 500 } }, 500);
      if (mode === "html") return new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
      if (mode === "text") return new Response("not-json", { status: 200, headers: { "content-type": "text/plain" } });
      if (mode === "null") return json(null);
      return json({ status: "FAILED" });
    });
    await h.engine.generate(makeRequest());
    expect(h.engine.getState().errorCode).toBeUndefined();
    await h.advance(1500); await settle();
    expect(h.engine.getState().errorCode).toBe("TASK_FAILED");
    h.engine.cancelTask(lastTask(h).id);
    mode = "html";
    await h.engine.generate(makeRequest());
    await h.advance(1500); await settle();
    expect(h.engine.getState().errorCode).toBe("TASK_POLL_FAILED");
    h.engine.cancelTask(lastTask(h).id);
    mode = "text";
    await h.engine.generate(makeRequest());
    await h.advance(1500); await settle();
    expect(h.engine.getState().errorCode).toBe("TASK_BAD_RESPONSE");
    h.engine.cancelTask(lastTask(h).id);
    mode = "null";
    await h.engine.generate(makeRequest());
    await h.advance(1500); await settle();
    expect(lastTask(h).status).toBe("polling");
    h.engine.cancelTask(lastTask(h).id);
    mode = "failed";
    await h.engine.generate(makeRequest());
    await h.advance(1500); await settle();
    expect(h.engine.getState().errorCode).toBe("TASK_FAILED");
    expect(lastTask(h).status).toBe("failed");
  });

  it("download normalizes MIME and handles non-JSON errors, JSON error payloads and thrown fetches", async () => {
    const h = await startHarness();
    let contentMode: "mime" | "html" | "payload" | "throw" = "mime";
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-dl" }));
    h.http.on("GET", "/api/task/t-dl", () => json({ task_id: "t-dl", status: "SUCCESS" }));
    h.http.on("GET", "/api/task/t-dl/content", () => {
      if (contentMode === "mime") return new Response(PNG_SIGNATURE, { status: 200, headers: { "content-type": "image/jpg; charset=binary" } });
      if (contentMode === "html") return new Response("nope", { status: 500, headers: { "content-type": "text/html" } });
      if (contentMode === "payload") return json({ error: { code: "TASK_FAILED", message: "x", status: 500 } }, 500);
      throw new Error("content boom");
    });
    await h.engine.generate(makeRequest());
    await h.advance(1500); await settle();
    await eventually(async () => (h.engine.getState().tasks[0].status === "success" ? true : null));
    expect(h.engine.getState().results[0].mime).toBe("image/png");
    await eventually(async () => ((await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null));
    contentMode = "html";
    await h.engine.generate(makeRequest());
    await h.advance(1500); await settle();
    expect(h.engine.getState().errorCode).toBe("TASK_DOWNLOAD_FAILED");
    await eventually(async () => ((await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null));
    contentMode = "payload";
    await h.engine.generate(makeRequest());
    await h.advance(1500); await settle();
    expect(h.engine.getState().errorCode).toBe("TASK_FAILED");
    await eventually(async () => ((await h.db.listActiveInFlight(undefined, h.now())).length === 0 ? true : null));
    contentMode = "throw";
    await h.engine.generate(makeRequest());
    await h.advance(1500); await settle();
    expect(h.engine.getState().errorCode).toBe("TASK_DOWNLOAD_FAILED");
  });

  it("a POST that never responds hits the 300s total wait timeout", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => new Promise<Response>(() => {}));
    const pending = h.engine.generate(makeRequest());
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    await h.advance(300000);
    await settle();
    await pending;
    expect(lastTask(h).status).toBe("failed");
    expect(h.engine.getState().errorCode).toBe("TASK_TIMEOUT");
    expect(lastTask(h).error).toContain("无法继续等待");
  });

  it("cancelling while POST is pending stops submitTask cleanly", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => new Promise<Response>(() => {}));
    const pending = h.engine.generate(makeRequest());
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    const taskId = lastTask(h).id;
    h.engine.cancelTask(taskId);
    await pending;
    expect(getTask(h, taskId)?.status).toBe("cancelled");
    expect(h.engine.getState().errorCode).toBeUndefined();
  });

  it("dispose during in-flight POST and generate after dispose are no-ops", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => new Promise<Response>(() => {}));
    const pending = h.engine.generate(makeRequest());
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    h.engine.dispose();
    await pending;
    expect(h.engine.getState().tasks[0].status).toBe("submitting");
    await h.engine.generate(makeRequest());
    expect(h.http.count("POST", "/api/generate")).toBe(1);
    expect(h.engine.getState().tasks).toHaveLength(1);
  });
});

describe("engine-edge: lease, capability and dispose guards", () => {
  it("heartbeat reports renewLease returning false", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-hb" }));
    h.http.on("GET", "/api/task/t-hb", () => json({ task_id: "t-hb", status: "PENDING" }));
    const renew = vi.spyOn(h.db, "renewLease").mockResolvedValue(false);
    await h.engine.generate(makeRequest());
    await h.advance(30000);
    await settle();
    expect(renew).toHaveBeenCalled();
    expect(h.reportError.mock.calls.some((call) => call[1] === "lease")).toBe(true);
  });

  it("capability lookups tolerate a profile removed while POST is in flight", async () => {
    const h = await startHarness();
    let releasePost: ((response: Response) => void) | null = null;
    h.http.on("POST", "/api/generate", () => new Promise<Response>((resolve) => { releasePost = resolve; }));
    const pending = h.engine.generate(makeRequest());
    await waitFor(() => h.http.count("POST", "/api/generate") === 1);
    useConfigStore.setState({ profiles: [] });
    (releasePost as unknown as (response: Response) => void)(ndjsonResponse([resultFrame()]));
    await pending;
    await settle();
    expect(lastTask(h).status).toBe("success");
    expect(h.engine.getState().results).toHaveLength(1);
  });

  it("updateInFlight returning false is reported without breaking polling", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-uif" }));
    h.http.on("GET", "/api/task/t-uif", () => json({ task_id: "t-uif", status: "PENDING" }));
    vi.spyOn(h.db, "updateInFlight").mockResolvedValue(false);
    await h.engine.generate(makeRequest());
    await settle();
    expect(h.engine.getState().tasks[0].status).toBe("polling");
    expect(h.reportError.mock.calls.some((call) => call[1] === "inflight-update")).toBe(true);
    h.engine.cancelTask(lastTask(h).id);
  });

  it("cancelTask after dispose cannot mutate a task state", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-disp" }));
    h.http.on("GET", "/api/task/t-disp", () => json({ task_id: "t-disp", status: "PENDING" }));
    await h.engine.generate(makeRequest());
    const taskId = lastTask(h).id;
    h.engine.dispose();
    h.engine.cancelTask(taskId);
    expect(getTask(h, taskId)?.status).toBe("polling");
  });

  it("newId falls back when crypto.randomUUID is unavailable", async () => {
    const h = await startHarness();
    vi.stubGlobal("crypto", { subtle: crypto.subtle });
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    await h.engine.generate(makeRequest());
    expect(h.engine.getState().tasks).toHaveLength(1);
    expect(h.engine.getState().tasks[0].id).toMatch(/^id-/);
    expect(h.engine.getState().tasks[0].status).toBe("success");
  });
});

describe("engine-edge: result source lookup and derived errors", () => {
  it("upscale rejects a missing source and source without a node id or with stale baseUrl", async () => {
    const h = await startHarness({ full: true });
    const eng = h.engine as unknown as { upscale(id: string): Promise<void> };
    await expect(eng.upscale("no-such")).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    expect(h.engine.getState().error).toContain("找不到源结果");
    const blob = new Blob([PNG_SIGNATURE], { type: "image/png" });
    h.engine.replaceResults([{ id: "src-1", imageId: "src-1", mime: "image/png", prompt: "p", model: "nano-banana-3", size: "1:1", createdAt: 1, blob } as unknown as ClientResult]);
    await expect(eng.upscale("src-1")).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    expect(h.engine.getState().error).toContain("源结果的节点已不存在");
    h.engine.replaceResults([{ id: "src-2", imageId: "src-2", mime: "image/png", prompt: "p", model: "nano-banana-3", size: "1:1", createdAt: 1, blob, nodeId: "node-a", nodeBaseUrl: "https://old.example/v1" } as unknown as ClientResult]);
    await expect(eng.upscale("src-2")).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    expect(h.engine.getState().error).toContain("源结果的节点配置已变更");
    h.engine.replaceResults([{ id: "src-3", imageId: "missing-img", mime: "image/png", prompt: "p", model: "nano-banana-3", size: "1:1", createdAt: 1, nodeId: "node-a", nodeBaseUrl: "https://a.example/v1" } as unknown as ClientResult]);
    await expect(eng.upscale("src-3")).rejects.toMatchObject({ code: "GEN_UPSTREAM_FAILED" });
    expect(h.engine.getState().error).toContain("找不到源图片");
  });

  it("repaint without an instruction reports REQ_MISSING_PROMPT before any request is sent", async () => {
    const h = await startHarness({ full: true });
    const eng = h.engine as unknown as { repaint(id: string, mask: Blob, instruction: string): Promise<void> };
    const blob = new Blob([PNG_SIGNATURE], { type: "image/png" });
    h.engine.replaceResults([{ id: "src-r", imageId: "src-r", mime: "image/png", prompt: "p", model: "nano-banana-3", size: "1:1", createdAt: 1, blob } as unknown as ClientResult]);
    await expect(eng.repaint("src-r", blob, undefined as unknown as string)).rejects.toMatchObject({ code: "REQ_MISSING_PROMPT" });
    expect(h.http.count("POST", "/api/generate")).toBe(0);
  });

  it("history source lookup finds a result across a page boundary and uses its blob and thumbnail", async () => {
    const h = await startHarness({ full: true });
    const record = (id: string, results: ClientResult[]) => ({ id, params: {}, results, createdAt: 1, mode: "standard", referenceCount: 0 }) as never;
    const meta = { id: "hist-src", imageId: "hist-img", mime: "image/png", prompt: "历史图", model: "nano-banana-3", size: "1:1", createdAt: 1, thumbId: "hist-thumb", nodeId: "node-a", nodeBaseUrl: "https://a.example/v1" };
    const page1 = { items: [record("r1", [{ id: "other", imageId: "other-img" } as unknown as ClientResult])], total: 3 };
    const page2 = { items: [record("r2", [meta as unknown as ClientResult])], total: 3 };
    const list = vi.spyOn(h.db, "listHistoryPage").mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);
    vi.spyOn(h.db, "getImageBlob").mockResolvedValue(new Blob([PNG_SIGNATURE], { type: "image/png" }));
    vi.spyOn(h.db, "getThumbBlob").mockResolvedValue(new Blob([PNG_SIGNATURE], { type: "image/png" }));
    h.http.on("POST", "/api/generate", () => ndjsonResponse([resultFrame()]));
    const eng = h.engine as unknown as { upscale(id: string): Promise<void> };
    await eng.upscale("hist-src");
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1][0].offset).toBe(1);
    expect(h.engine.getState().results.length).toBe(1);
  });
});

describe("engine-edge: recovery edge snapshots", () => {
  function entry(over: Partial<InFlightV5>): InFlightV5 {
    return { id: "e-1", promptHash: "h", promptPreview: "p", status: "active", leaseOwner: "owner-1", leaseUntil: NOW + 90000, startedAt: NOW - 1000, updatedAt: NOW, tasks: [], ...over };
  }

  it("recovers a banana snapshot without historyId, owner, timestamps or defaults", async () => {
    const h = await startHarness();
    const snap: InFlightTask = { id: "ban-1", batchId: "ignored", slot: 0, prompt: undefined as unknown as string, model: "nano-banana-3", size: undefined as unknown as string, quality: undefined as unknown as string, taskId: "t-ban-1" } as InFlightTask;
    vi.spyOn(h.db, "listActiveInFlight").mockResolvedValue([entry({ id: "e-ban", historyId: undefined, leaseOwner: null, tasks: [snap] })]);
    h.http.on("GET", "/api/task/t-ban-1", () => json({ task_id: "t-ban-1", status: "PENDING" }));
    expect(await h.engine.recover()).toBe(1);
    const task = h.engine.getState().tasks[0];
    expect(task.id).toBe("ban-1");
    expect(task.status).toBe("polling");
    expect(task.createdAt).toBe(NOW - 1000);
    expect(task.taskId).toBe("t-ban-1");
    expect(task.batchId).toBe("e-ban");
    h.engine.cancelTask(task.id);
  });

  it("recover skips an already polling snapshot and covers compareGroup/node snapshot branches", async () => {
    const h = await startHarness();
    const tasks: InFlightTask[] = [
      { id: "s-1", batchId: "hist", slot: 0, prompt: "p1", model: "gpt-image-2", size: "1:1", quality: "1k", taskId: "t-s1", requestId: "rq-s1", compareGroup: "compare", node: { id: "node-a", name: "节点 A", baseUrl: "https://a.example/v1" } },
      { id: "s-2", batchId: "hist", slot: 1, prompt: "p2", model: "gpt-image-2", size: "1:1", quality: "1k", taskId: "t-s2", createdAt: NOW - 5000, node: { id: "node-b", name: "节点 B", baseUrl: "https://b.example/v1", proxyUrl: "" } },
      { id: "s-3", batchId: "hist", slot: 2, prompt: "p3", model: "gpt-image-2", size: "1:1", quality: "1k", compareGroup: "compare" },
    ];
    vi.spyOn(h.db, "listActiveInFlight").mockResolvedValue([entry({ id: "e-s", historyId: "hist", tasks })]);
    h.http.on("GET", "/api/task/t-s1", () => json({ task_id: "t-s1", status: "PENDING" }));
    h.http.on("GET", "/api/task/t-s2", () => json({ task_id: "t-s2", status: "PENDING" }));
    expect(await h.engine.recover()).toBe(2);
    const state = h.engine.getState();
    expect(state.tasks.find((t) => t.id === "s-1")?.compareGroup).toBe("compare");
    expect(state.tasks.find((t) => t.id === "s-1")?.requestId).toBe("rq-s1");
    expect(state.tasks.find((t) => t.id === "s-1")?.node?.proxyUrl).toBeUndefined();
    expect(state.tasks.find((t) => t.id === "s-2")?.createdAt).toBe(NOW - 5000);
    expect(state.tasks.find((t) => t.id === "s-3")?.status).toBe("failed");
    expect(state.tasks.find((t) => t.id === "s-3")?.error).toBe(getErrorMessage("CLIENT_INTERRUPTED"));
    expect(await h.engine.recover()).toBe(0);
    h.engine.cancelTask("s-1");
    h.engine.cancelTask("s-2");
  });

  it("recover writes recovered history when no prior record exists", async () => {
    const h1 = await startHarness();
    h1.http.on("POST", "/api/generate", () => json({ task_id: "t-norec" }));
    h1.http.on("GET", "/api/task/t-norec", () => json({ task_id: "t-norec", status: "PENDING" }));
    await h1.engine.generate(makeRequest({ prompt: "无旧记录恢复" }));
    const original = h1.engine.getState().tasks[0];
    h1.engine.dispose();
    const h2 = await startHarness({ db: h1.db });
    h2.http.on("GET", "/api/task/t-norec", () => json({ task_id: "t-norec", status: "SUCCESS" }));
    h2.http.on("GET", "/api/task/t-norec/content", () => new Response(PNG_SIGNATURE, { status: 200, headers: { "content-type": "image/png" } }));
    expect(await h2.engine.recover()).toBe(1);
    await h2.advance(1500); await settle();
    await eventually(async () => (h2.engine.getState().tasks[0]?.status === "success" ? true : null));
    const rec = await eventually(async () => h2.db.getHistoryRecord(original.batchId));
    expect(rec.results).toHaveLength(1);
    expect(rec.referenceCount).toBe(0);
  });

  it("recover creates default context for an empty task list", async () => {
    const h = await startHarness();
    vi.spyOn(h.db, "listActiveInFlight").mockResolvedValue([entry({ id: "e-empty", historyId: "hist-empty", tasks: [] })]);
    expect(await h.engine.recover()).toBe(0);
    expect(h.engine.getState().tasks).toHaveLength(0);
  });

  it("recover falls back to recoverNow when the lock API throws before entering its callback", async () => {
    const locks = { request: vi.fn(async () => { throw new Error("lock API broken"); }) };
    const h = await startHarness({ locks: locks as never });
    const list = vi.spyOn(h.db, "listActiveInFlight").mockResolvedValue([]);
    expect(await h.engine.recover()).toBe(0);
    expect(list).toHaveBeenCalled();
    expect(h.reportError.mock.calls.some((call) => call[1] === "recover")).toBe(true);
  });

  it("recover reports and returns 0 when recoverNow throws after lock was entered", async () => {
    const locks = new (await import("../helpers/engine")).FakeLockManager();
    const h = await startHarness({ locks });
    vi.spyOn(h.db, "listActiveInFlight").mockRejectedValue(new Error("db exploded"));
    expect(await h.engine.recover()).toBe(0);
    expect(h.reportError.mock.calls.some((call) => call[1] === "recover")).toBe(true);
  });
});

describe("engine-edge: task list guard branches", () => {
  it("cancelTask and dismissTask tolerate unknown ids and tasks without a context", async () => {
    const h = await startHarness();
    h.engine.cancelTask("missing");
    h.engine.dismissTask("missing");
    await h.engine.resumeTask("missing");
    const ghost = { id: "ghost-1", batchId: "orphan-batch", slot: 0, prompt: "p", model: "m", size: "1:1", quality: "1k", status: "submitting", progress: 0, elapsedSec: 0, createdAt: NOW } as never;
    h.engine.getState().tasks.push(ghost);
    h.engine.cancelTask("ghost-1");
    expect(getTask(h, "ghost-1")?.status).toBe("cancelled");
    const ghost2 = { ...(ghost as object), id: "ghost-2", status: "submitting" } as never;
    h.engine.getState().tasks.push(ghost2);
    h.engine.dismissTask("ghost-2");
    expect(getTask(h, "ghost-2")).toBeUndefined();
    const ghost3 = { ...(ghost as object), id: "ghost-3", taskId: "t-ghost", status: "timeout" } as never;
    h.engine.getState().tasks.push(ghost3);
    await h.engine.resumeTask("ghost-3");
    expect(getTask(h, "ghost-3")?.status).toBe("timeout");
  });

  it("resumeTask returns when the task is already polling and dismissTask removes terminal tasks", async () => {
    const h = await startHarness();
    h.http.on("POST", "/api/generate", () => json({ task_id: "t-rr" }));
    h.http.on("GET", "/api/task/t-rr", () => json({ task_id: "t-rr", status: "PENDING" }));
    await h.engine.generate(makeRequest());
    const task = h.engine.getState().tasks[0];
    (task as unknown as { status: string }).status = "timeout";
    await h.engine.resumeTask(task.id);
    expect(getTask(h, task.id)?.status).toBe("timeout");
    h.engine.dismissTask(task.id);
    expect(getTask(h, task.id)).toBeUndefined();
  });
});
