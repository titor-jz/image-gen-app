/**
 * Client-side node capability memory plus the size-tier probe.
 *
 * Capability records are keyed by the caller-computed `baseKey` (profileId +
 * credential fingerprint) so changing a profile URL/key invalidates them.
 * Everything here is intentionally independent of React and the engine.
 */
import { buildApiHeaders } from "@/lib/client/headers";
import { base64ToBlob, imageDims } from "@/lib/client/images";
import { ERROR_MESSAGES, type ErrorCode } from "@/lib/core/errors";
import { pixelSizeFor, sniffImageMime, type AspectRatio, type OutputFormat } from "@/lib/core/rules";
import {
  isCapabilityFresh,
  type ApiProfile,
  type ClientStorage,
  type NodeSizeCapability,
} from "@/lib/client/storage";

export type SizeTier = "1k" | "2k" | "4k";
export type SizeState = "supported" | "degraded" | "unsupported";

export const PROBE_PROMPT = "白色背景正中央一个红色圆点";
export const PROBE_TIMEOUT_MS = 60_000;
export const PROBE_SUPPORT_RATIO = 0.9;
/** 探测响应体的硬上限，避免异常/恶意上游把整张图读进内存。 */
export const PROBE_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Low → high. The single ordering used for inference and summaries. */
const TIER_ORDER: readonly SizeTier[] = ["1k", "2k", "4k"];
const PROBE_ORDER: readonly SizeTier[] = ["4k", "2k", "1k"];

export function sizeCapabilityStorageKey(baseKey: string, tier: SizeTier): string {
  return `${baseKey}:${tier}`;
}

export function readAsyncCapability(storage: ClientStorage, baseKey: string, now: number): boolean | null {
  const entry = storage.readNodeCapabilities()[baseKey];
  if (!entry || !isCapabilityFresh(entry, now)) return null;
  return entry.async;
}

export async function rememberAsyncCapability(
  storage: ClientStorage,
  baseKey: string,
  isAsync: boolean,
  now: number,
): Promise<void> {
  const map = storage.readNodeCapabilities();
  storage.writeNodeCapabilities({ ...map, [baseKey]: { async: isAsync, testedAt: now } });
}

export function shouldSkipAsync(storage: ClientStorage, baseKey: string, now: number): boolean {
  return readAsyncCapability(storage, baseKey, now) === false;
}

export function readSizeCapabilities(
  storage: ClientStorage,
  baseKey: string,
  now: number,
): Partial<Record<SizeTier, NodeSizeCapability>> {
  const map = storage.readNodeSizeCapabilities();
  const fresh: Partial<Record<SizeTier, NodeSizeCapability>> = {};
  for (const tier of TIER_ORDER) {
    const entry = map[sizeCapabilityStorageKey(baseKey, tier)];
    if (entry && isCapabilityFresh(entry, now)) fresh[tier] = entry;
  }
  return fresh;
}

/**
 * Record a measured tier result and apply the monotonic inference rules:
 * - a supported tier makes everything lower available (marked inferred);
 * - degraded / unsupported makes everything higher at most the same state;
 * - fresh measured values are never overwritten by an upward inference, but a
 *   downward "supported" inference may replace a contradictory measurement;
 * - recording the same tier always replaces any older value with a measurement.
 */
export async function recordSizeCapability(
  storage: ClientStorage,
  baseKey: string,
  tier: SizeTier,
  status: SizeState,
  now: number,
): Promise<void> {
  const next = { ...storage.readNodeSizeCapabilities() };
  next[sizeCapabilityStorageKey(baseKey, tier)] = { tier, status, inferred: false, testedAt: now };
  const index = TIER_ORDER.indexOf(tier);
  if (status === "supported") {
    for (let i = 0; i < index; i += 1) {
      const lower = TIER_ORDER[i];
      const key = sizeCapabilityStorageKey(baseKey, lower);
      const existing = next[key];
      if (existing && existing.inferred !== true && isCapabilityFresh(existing, now) && existing.status === "supported") continue;
      next[key] = { tier: lower, status: "supported", inferred: true, testedAt: now };
    }
  } else {
    for (let i = index + 1; i < TIER_ORDER.length; i += 1) {
      const higher = TIER_ORDER[i];
      const key = sizeCapabilityStorageKey(baseKey, higher);
      const existing = next[key];
      if (existing && existing.inferred !== true && isCapabilityFresh(existing, now)) continue;
      next[key] = { tier: higher, status, inferred: true, testedAt: now };
    }
  }
  storage.writeNodeSizeCapabilities(next);
}

export function capabilitySummary(storage: ClientStorage, baseKey: string, now: number): string {
  const caps = readSizeCapabilities(storage, baseKey, now);
  for (let i = TIER_ORDER.length - 1; i >= 0; i -= 1) {
    const tier = TIER_ORDER[i];
    const cap = caps[tier];
    if (cap?.status === "supported") {
      return `${cap.inferred ? "推断可用至" : "实测可用至"} ${tier.toUpperCase()}`;
    }
  }
  if (TIER_ORDER.some((tier) => caps[tier]?.status === "degraded")) return "实测出图偏小";
  return "实测各档均被拒";
}

export type SizeOutcomeInput = {
  tier: SizeTier;
  format: OutputFormat;
  size: AspectRatio;
  actualWidth: number;
  actualHeight: number;
};

/** Passively learn from a real static generation. GIF/SVG/unknown sizes are ignored. */
export async function observeSizeOutcome(
  storage: ClientStorage,
  baseKey: string,
  input: SizeOutcomeInput,
  now: number,
): Promise<void> {
  if (input.format !== "static") return;
  if (!(input.actualWidth > 0) || !(input.actualHeight > 0)) return;
  const expected = pixelSizeFor(input.size, input.tier);
  if (!expected) return;
  const supported =
    input.actualWidth >= expected.width * PROBE_SUPPORT_RATIO &&
    input.actualHeight >= expected.height * PROBE_SUPPORT_RATIO;
  await recordSizeCapability(storage, baseKey, input.tier, supported ? "supported" : "degraded", now);
}

export type ProbeStep = {
  tier: SizeTier;
  status: "supported" | "degraded" | "failed";
  errorCode?: ErrorCode;
};

export type ProbeDeps = {
  fetch: typeof fetch;
  storage: ClientStorage;
  profile: ApiProfile;
  baseKey: string;
  model: string;
  now: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
  heartbeatMs?: number;
  onStep?: (step: ProbeStep) => void;
};

export type ProbeResult = { tier: SizeTier; status: "supported" | "degraded" };

class ProbeFailure extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.name = "ProbeFailure";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, value);
}

function frameFailure(frame: Record<string, unknown>): ProbeFailure {
  const error = isRecord(frame.error) ? frame.error : null;
  return new ProbeFailure(isErrorCode(error?.code) ? error.code : "GEN_UPSTREAM_FAILED");
}

function httpErrorCode(status: number, body: string): ErrorCode {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed)) {
      const error = isRecord(parsed.error) ? parsed.error : null;
      const candidate = error?.code ?? parsed.code;
      if (isErrorCode(candidate)) return candidate;
    }
  } catch {
    // Fall through to the status-based mapping.
  }
  if (status === 401) return "AUTH_INVALID_KEY";
  if (status === 403) return "AUTH_FORBIDDEN";
  return "GEN_UPSTREAM_FAILED";
}

function abortError(): Error {
  return new DOMException("The probe was aborted", "AbortError");
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function readResponseText(res: Response, signal: AbortSignal): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > PROBE_MAX_RESPONSE_BYTES) {
        throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function parseProbeJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  }
  if (isRecord(parsed) && parsed.type === "error") throw frameFailure(parsed);
  return parsed;
}

function parseProbeText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && parsed.type === "error") throw frameFailure(parsed);
    return parsed;
  } catch (error) {
    if (error instanceof ProbeFailure) throw error;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
    }
    if (!isRecord(frame)) throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
    if (frame.type === "heartbeat") continue;
    if (frame.type === "error") throw frameFailure(frame);
    if (frame.type === "result") return frame;
    if (!("type" in frame) && ("images" in frame || "b64_json" in frame)) return frame;
    throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  }
  throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
}

function extractProbeImage(payload: unknown): { b64: string; mime?: string } {
  if (!isRecord(payload)) throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  if (payload.type === "error") throw frameFailure(payload);
  if (Array.isArray(payload.images) && payload.images.length > 0) {
    const first: unknown = payload.images[0];
    if (isRecord(first) && typeof first.b64_json === "string" && first.b64_json.length > 0) {
      return { b64: first.b64_json, mime: typeof first.mime === "string" ? first.mime : undefined };
    }
  }
  if (typeof payload.b64_json === "string" && payload.b64_json.length > 0) {
    return { b64: payload.b64_json, mime: typeof payload.mime === "string" ? payload.mime : undefined };
  }
  throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
}

async function measureProbeImage(
  image: { b64: string; mime?: string },
  signal: AbortSignal,
): Promise<{ width: number; height: number }> {
  if (signal.aborted) throw abortError();
  let raw: Blob;
  try {
    raw = base64ToBlob(image.b64, image.mime || "image/png");
  } catch {
    throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  }
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await raw.arrayBuffer());
  } catch {
    throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  }
  if (signal.aborted) throw abortError();
  const mime = sniffImageMime(bytes.subarray(0, 512));
  if (!mime) throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  try {
    const dims = await imageDims(new Blob([bytes], { type: mime }));
    if (signal.aborted) throw abortError();
    return { width: dims.width, height: dims.height };
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  }
}

async function probeTier(
  deps: ProbeDeps,
  tier: SizeTier,
  signal: AbortSignal,
): Promise<"supported" | "degraded"> {
  const form = new FormData();
  form.append("prompt", PROBE_PROMPT);
  form.append("model", deps.model);
  form.append("size", "1:1");
  form.append("quality", tier);
  form.append("format", "static");
  form.append("asyncMode", "skip");
  let res: Response;
  try {
    res = await withAbort(
      deps.fetch("/api/generate", {
        method: "POST",
        headers: buildApiHeaders(deps.profile),
        body: form,
        signal,
      }),
      signal,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ProbeFailure("GEN_UPSTREAM_NETWORK");
  }
  if (!res.ok) {
    let text = "";
    try {
      text = await readResponseText(res, signal);
    } catch (error) {
      if (signal.aborted) throw error;
    }
    throw new ProbeFailure(httpErrorCode(res.status, text));
  }
  let text: string;
  try {
    text = await readResponseText(res, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  }
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const payload = contentType.includes("application/json") && !contentType.includes("ndjson")
    ? parseProbeJson(text)
    : parseProbeText(text);
  const image = extractProbeImage(payload);
  const dims = await measureProbeImage(image, signal);
  const expected = pixelSizeFor("1:1", tier);
  if (!expected) throw new ProbeFailure("GEN_UPSTREAM_BAD_RESPONSE");
  const supported =
    dims.width >= expected.width * PROBE_SUPPORT_RATIO &&
    dims.height >= expected.height * PROBE_SUPPORT_RATIO;
  return supported ? "supported" : "degraded";
}

/**
 * Probe 4k → 2k → 1k serially until an image succeeds. A failed tier reports a
 * failed step and stores no conclusion. Never throws; a total timeout (60s by
 * default) or the external signal aborts the in-flight request and stops.
 */
export async function probeMaxTier(deps: ProbeDeps): Promise<ProbeResult | null> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(0, deps.timeoutMs ?? PROBE_TIMEOUT_MS));
  const external = deps.signal;
  const onExternalAbort = (): void => controller.abort();
  if (external?.aborted) controller.abort();
  else external?.addEventListener("abort", onExternalAbort, { once: true });
  const notify = (step: ProbeStep): void => {
    try {
      deps.onStep?.(step);
    } catch {
      // An observer must never break the probe.
    }
  };
  try {
    for (const tier of PROBE_ORDER) {
      if (controller.signal.aborted) break;
      try {
        const status = await probeTier(deps, tier, controller.signal);
        if (controller.signal.aborted) break;
        try {
          await recordSizeCapability(deps.storage, deps.baseKey, tier, status, deps.now());
        } catch {
          // A storage failure must not turn a measured success into a probe failure.
        }
        notify({ tier, status });
        return { tier, status };
      } catch (error) {
        const code: ErrorCode = controller.signal.aborted
          ? timedOut
            ? "TASK_TIMEOUT"
            : "CLIENT_CANCELLED"
          : error instanceof ProbeFailure
            ? error.code
            : "GEN_UPSTREAM_NETWORK";
        notify({ tier, status: "failed", errorCode: code });
        if (controller.signal.aborted) break;
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onExternalAbort);
  }
}
