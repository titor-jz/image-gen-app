/**
 * 香蕉探测（/api/banana/probe）Route Handler 实现。
 * 5 步（models/image/transparent/chat/gemini）语义沿用旧路由，统一走 ctx.http 与 guard。
 */
import { bananaNativeUrl } from "@/lib/core/banana";
import { truncateDetail } from "@/lib/core/errors";
import { isBananaImageModel, sniffImageMime } from "@/lib/core/rules";
import { parseProbeBody, type ProbeStep } from "@/lib/core/schema";
import { envInt } from "@/lib/server/env";
import { upstreamUrlError } from "@/lib/server/guard";
import type { HttpResponse } from "@/lib/server/http";
import {
  readJsonLimited,
  resolveUpstream,
  timeoutBudget,
  upstreamUrl,
  type RouteContext,
  type UpstreamConfig,
} from "@/lib/server/upstream";

export type BananaProbeStep = ProbeStep;

export interface BananaProbeResult {
  step: BananaProbeStep;
  ok: boolean;
  status: number;
  url: string;
  ms: number;
  detail?: string;
  errorText?: string;
  b64?: string;
  mime?: string;
  modelCount?: number;
  candidates?: string[];
}

export const PROBE_STEPS: BananaProbeStep[] = ["models", "image", "transparent", "chat", "gemini"];

const PROMPT_OPAQUE =
  "A single red apple centered on a plain white background, soft studio light, no text, no border.";
const PROMPT_TRANSPARENT =
  "A single red apple centered, isolated on a fully transparent background, no shadow, no backdrop.";
const STEP_TIMEOUT_MS = 55_000;

interface ProbeImage {
  b64: string;
  mime: string;
}

function textOf(res: HttpResponse): string {
  return new TextDecoder().decode(res.bytes);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    const slice = bytes.subarray(index, index + chunk);
    for (let i = 0; i < slice.length; i += 1) binary += String.fromCharCode(slice[i]);
  }
  return btoa(binary);
}

function base64Decode(value: string): Uint8Array | null {
  try {
    const binary = atob(value.replace(/\s+/g, ""));
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
    return out;
  } catch {
    return null;
  }
}

function sniffBase64Mime(value: string): string | null {
  const bytes = base64Decode(value);
  if (!bytes) return null;
  return sniffImageMime(bytes);
}

function dataUrlToImage(value: string): ProbeImage | null {
  const match = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)/i.exec(value);
  if (!match) return null;
  return { mime: match[1].toLowerCase(), b64: match[2].replace(/\s+/g, "") };
}

function extractModelIds(payload: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(payload)) list = payload;
  else {
    const root = asRecord(payload);
    if (root) {
      if (Array.isArray(root.data)) list = root.data;
      else if (Array.isArray(root.models)) list = root.models;
    }
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    let id = "";
    if (typeof entry === "string") id = entry;
    else {
      const record = asRecord(entry);
      if (record) {
        if (typeof record.id === "string") id = record.id;
        else if (typeof record.name === "string") id = record.name;
      }
    }
    const normalized = id.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    ids.push(normalized);
  }
  return ids;
}

function errorTextOf(status: number, body: string): string {
  let message = body;
  try {
    const json = asRecord(JSON.parse(body));
    if (json) {
      const error = asRecord(json.error);
      const candidate = error?.message ?? error?.msg ?? json.message;
      if (typeof candidate === "string" && candidate.trim()) message = candidate;
    }
  } catch {
    // 非 JSON：使用原文
  }
  return truncateDetail(`HTTP ${status} · ${message}`, 400);
}

function timeoutFor(ctx: RouteContext, startedAt: number): number {
  return timeoutBudget(ctx.env, "standard", STEP_TIMEOUT_MS, startedAt, ctx.now());
}

async function imageFromOpenAI(
  payload: unknown,
  upstream: UpstreamConfig,
  ctx: RouteContext,
  request: Request,
  startedAt: number
): Promise<ProbeImage | null> {
  const root = asRecord(payload);
  const data = root && Array.isArray(root.data) ? root.data : [];
  const first = asRecord(data[0]);
  if (!first) return null;

  if (typeof first.b64_json === "string" && first.b64_json) {
    return { b64: first.b64_json, mime: sniffBase64Mime(first.b64_json) ?? "image/png" };
  }

  if (typeof first.url === "string" && first.url) {
    const urlError = upstreamUrlError(first.url, ctx.env);
    if (urlError) throw new Error(urlError);
    const res = await ctx.http.request(first.url, {
      method: "GET",
      headers: { accept: "image/*" },
      proxyUrl: upstream.proxyUrl || undefined,
      timeoutMs: timeoutFor(ctx, startedAt),
      signal: request.signal,
    });
    if (res.status !== 200 || res.bytes.length === 0) return null;
    const contentType = (res.headers["content-type"] ?? res.headers["Content-Type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const sniffed = sniffImageMime(res.bytes, contentType || undefined);
    return {
      b64: base64Encode(res.bytes),
      mime: sniffed ?? (contentType || "image/png"),
    };
  }

  return null;
}

function pickImageFromValue(value: unknown, depth = 0): ProbeImage | null {
  if (depth > 5 || value === null || value === undefined) return null;
  if (typeof value === "string") return dataUrlToImage(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = pickImageFromValue(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;

  if (typeof record.b64_json === "string" && record.b64_json) {
    return { b64: record.b64_json, mime: sniffBase64Mime(record.b64_json) ?? "image/png" };
  }
  if (typeof record.image_url === "string") {
    const hit = dataUrlToImage(record.image_url);
    if (hit) return hit;
  }
  const imageUrl = asRecord(record.image_url);
  if (imageUrl && typeof imageUrl.url === "string") {
    const hit = dataUrlToImage(imageUrl.url);
    if (hit) return hit;
  }
  if (typeof record.url === "string") {
    const hit = dataUrlToImage(record.url);
    if (hit) return hit;
  }
  for (const key of ["images", "content"]) {
    if (key in record) {
      const hit = pickImageFromValue(record[key], depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function imageFromChat(payload: unknown): ProbeImage | null {
  const root = asRecord(payload);
  const choices = root && Array.isArray(root.choices) ? root.choices : [];
  const message = asRecord(asRecord(choices[0])?.message);
  if (!message) return null;
  return pickImageFromValue(message);
}

function imageFromGemini(payload: unknown): ProbeImage | null {
  const root = asRecord(payload);
  const candidates = root && Array.isArray(root.candidates) ? root.candidates : [];
  const content = asRecord(asRecord(candidates[0])?.content);
  const parts = content && Array.isArray(content.parts) ? content.parts : [];
  for (const part of parts) {
    const record = asRecord(part);
    if (!record) continue;
    const inline = asRecord(record.inlineData ?? record.inline_data);
    if (!inline || typeof inline.data !== "string" || !inline.data) continue;
    const declared = inline.mimeType ?? inline.mime_type;
    const mime =
      sniffBase64Mime(inline.data) ??
      (typeof declared === "string" && declared ? declared : "image/png");
    return { b64: inline.data, mime };
  }
  return null;
}

async function runStep(
  step: BananaProbeStep,
  model: string,
  upstream: UpstreamConfig,
  ctx: RouteContext,
  request: Request,
  startedAt: number
): Promise<BananaProbeResult> {
  const base = upstream.baseURL.replace(/\/+$/, "");
  const authHeaders = { Authorization: `Bearer ${upstream.apiKey}` };
  const proxyUrl = upstream.proxyUrl || undefined;

  if (step === "models") {
    const url = upstreamUrl(upstream.baseURL, ["models"]);
    const res = await ctx.http.request(url, {
      method: "GET",
      headers: authHeaders,
      proxyUrl,
      timeoutMs: timeoutFor(ctx, startedAt),
      signal: request.signal,
    });
    const text = textOf(res);
    let payload: unknown = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    const ids = extractModelIds(payload);
    const candidates = ids.filter(isBananaImageModel);
    return {
      step,
      ok: res.status < 400,
      status: res.status,
      url,
      ms: ctx.now() - startedAt,
      modelCount: ids.length,
      candidates,
      detail: `共 ${ids.length} 个模型，香蕉候选 ${candidates.length} 个`,
      ...(res.status >= 400 ? { errorText: errorTextOf(res.status, text) } : {}),
    };
  }

  if (step === "image" || step === "transparent") {
    const url = `${base}/images/generations`;
    const body = {
      model,
      prompt: step === "transparent" ? PROMPT_TRANSPARENT : PROMPT_OPAQUE,
      n: 1,
      size: "1024x1024",
      response_format: "b64_json",
      ...(step === "transparent" ? { background: "transparent", output_format: "png" } : {}),
    };
    const res = await ctx.http.request(url, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify(body),
      proxyUrl,
      timeoutMs: timeoutFor(ctx, startedAt),
      signal: request.signal,
    });
    const text = textOf(res);
    if (res.status >= 400) {
      return {
        step,
        ok: false,
        status: res.status,
        url,
        ms: ctx.now() - startedAt,
        errorText: errorTextOf(res.status, text),
      };
    }
    let payload: unknown = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    const image = await imageFromOpenAI(payload, upstream, ctx, request, startedAt);
    return {
      step,
      ok: Boolean(image),
      status: res.status,
      url,
      ms: ctx.now() - startedAt,
      ...(image ? { b64: image.b64, mime: image.mime } : {}),
      detail: image ? `返回图片 ${image.mime}` : "HTTP 200，但没有解析到图片",
      ...(image ? {} : { errorText: truncateDetail(text, 400) }),
    };
  }

  if (step === "chat") {
    const url = `${base}/chat/completions`;
    const res = await ctx.http.request(url, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: PROMPT_TRANSPARENT }],
        modalities: ["image", "text"],
      }),
      proxyUrl,
      timeoutMs: timeoutFor(ctx, startedAt),
      signal: request.signal,
    });
    const text = textOf(res);
    if (res.status >= 400) {
      return {
        step,
        ok: false,
        status: res.status,
        url,
        ms: ctx.now() - startedAt,
        errorText: errorTextOf(res.status, text),
      };
    }
    let payload: unknown = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    const image = imageFromChat(payload);
    return {
      step,
      ok: Boolean(image),
      status: res.status,
      url,
      ms: ctx.now() - startedAt,
      ...(image ? { b64: image.b64, mime: image.mime } : {}),
      detail: image ? `从 chat 响应解析到图片 ${image.mime}` : "HTTP 200，响应里没有图片",
      ...(image ? {} : { errorText: truncateDetail(text, 400) }),
    };
  }

  // gemini
  const url = bananaNativeUrl(upstream.baseURL, model);
  const res = await ctx.http.request(url, {
    method: "POST",
    headers: {
      ...authHeaders,
      "x-goog-api-key": upstream.apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: PROMPT_OPAQUE }] }],
      generationConfig: { responseModalities: ["IMAGE"] },
    }),
    proxyUrl,
    timeoutMs: timeoutFor(ctx, startedAt),
    signal: request.signal,
  });
  const text = textOf(res);
  if (res.status >= 400) {
    return {
      step,
      ok: false,
      status: res.status,
      url,
      ms: ctx.now() - startedAt,
      errorText: errorTextOf(res.status, text),
    };
  }
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  const image = imageFromGemini(payload);
  return {
    step,
    ok: Boolean(image),
    status: res.status,
    url,
    ms: ctx.now() - startedAt,
    ...(image ? { b64: image.b64, mime: image.mime } : {}),
    detail: image ? `Gemini 原生返回图片 ${image.mime}` : "HTTP 200，candidates 里没有 inlineData",
    ...(image ? {} : { errorText: truncateDetail(text, 400) }),
  };
}

export async function handleBananaProbe(request: Request, ctx: RouteContext): Promise<Response> {
  const upstream = resolveUpstream(request.headers, ctx.env);
  const parsed = await readJsonLimited(
    request,
    envInt(ctx.env, "GEN_MAX_BODY_MB", 4) * 1024 * 1024
  );
  const input = parseProbeBody(parsed);
  const startedAt = ctx.now();

  try {
    const result = await runStep(input.step, input.model, upstream, ctx, request, startedAt);
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const result: BananaProbeResult = {
      step: input.step,
      ok: false,
      status: 0,
      url: "",
      ms: 0,
      errorText: truncateDetail(message, 400),
    };
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  }
}
