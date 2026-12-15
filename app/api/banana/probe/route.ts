import { NextRequest, NextResponse } from "next/server";
import { httpRequest, httpJsonPost } from "@/lib/http-client";
import { errorResponse } from "@/lib/error-messages";
import { resolveUpstream } from "@/lib/upstream-config";
import { relayRootOf } from "@/lib/relay-server";
import { sniffImageMime } from "@/lib/image-mime";
import { pickBananaModelIds } from "@/lib/banana/models";
import type { BananaProbeResult, BananaProbeStep } from "@/lib/banana/types";

/**
 * 香蕉能力探测（P0）
 *
 * 目的：在写业务 UI 之前先回答「你的中转到底支持哪条通道」。
 * 每个 step 最多打一次上游、最多产出一张图，全部由用户手动触发；
 * 不做自动重试、不轮询（避免触发中转/上游风控）。
 *
 * 所有请求沿用 BYO 透传头（x-api-key / x-base-url / x-proxy-url），
 * 服务端不保存任何配置。
 */

const PROMPT_OPAQUE =
  "A single red apple centered on a plain white background, soft studio light, no text, no border.";
const PROMPT_TRANSPARENT =
  "A single red apple centered, isolated on a fully transparent background, no shadow, no backdrop.";
const TIMEOUT_MS = 55_000;

const STEPS: BananaProbeStep[] = ["models", "image", "transparent", "chat", "gemini"];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function truncate(text: string, max = 600): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function errorTextOf(status: number, body: string): string {
  const json = asRecord(safeJson(body));
  const err = asRecord(json?.error);
  const message = err?.message ?? err?.msg ?? json?.message ?? body;
  const text = typeof message === "string" ? message : JSON.stringify(message);
  return truncate(`HTTP ${status} · ${text}`);
}

function extractModelIds(json: unknown): string[] {
  const ids: string[] = [];
  const consider = (value: unknown) => {
    if (typeof value === "string") {
      if (value.trim()) ids.push(value.trim());
      return;
    }
    const record = asRecord(value);
    const id = record?.id ?? record?.name;
    if (typeof id === "string" && id.trim()) ids.push(id.trim());
  };

  if (Array.isArray(json)) {
    json.forEach(consider);
  } else {
    const root = asRecord(json);
    if (Array.isArray(root?.data)) root.data.forEach(consider);
    if (Array.isArray(root?.models)) root.models.forEach(consider);
  }
  return [...new Set(ids)];
}

function dataUrlToImage(url: string): { b64: string; mime: string } | null {
  // chat/completions 的内容可能是 markdown：![image](data:image/jpeg;base64,...)
  const match = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)/i.exec(url);
  if (!match) return null;
  return { mime: match[1].toLowerCase(), b64: match[2].replace(/\s/g, "") };
}

/** OpenAI images 响应：data[0].b64_json 或 data[0].url（URL 由服务端代取） */
async function imageFromOpenAI(
  json: unknown,
  proxyUrl: string
): Promise<{ b64: string; mime: string } | null> {
  const root = asRecord(json);
  const data = root && Array.isArray(root.data) ? root.data : [];
  const first = asRecord(data[0]);
  if (!first) return null;

  if (typeof first.b64_json === "string" && first.b64_json) {
    return { b64: first.b64_json, mime: sniffImageMime(first.b64_json) };
  }
  if (typeof first.url === "string" && first.url) {
    const res = await httpRequest(first.url, { proxyUrl: proxyUrl || undefined, timeoutMs: 30_000 });
    if (res.status === 200 && res.bodyBuffer?.length) {
      const b64 = res.bodyBuffer.toString("base64");
      const mime = res.headers["content-type"]?.split(";")[0]?.trim() || sniffImageMime(b64);
      return { b64, mime };
    }
  }
  return null;
}

/** chat/completions 响应：message.images[]、content parts 或 content 里的 data URL */
function imageFromChat(json: unknown): { b64: string; mime: string } | null {
  const root = asRecord(json);
  const choices = root && Array.isArray(root.choices) ? root.choices : [];
  const message = asRecord(asRecord(choices[0])?.message);
  if (!message) return null;

  const pick = (value: unknown): { b64: string; mime: string } | null => {
    if (typeof value === "string") {
      return dataUrlToImage(value);
    }
    const record = asRecord(value);
    if (!record) return null;
    if (typeof record.b64_json === "string" && record.b64_json) {
      return { b64: record.b64_json, mime: sniffImageMime(record.b64_json) };
    }
    const nested = asRecord(record.image_url)?.url ?? record.image_url ?? record.url;
    return typeof nested === "string" ? dataUrlToImage(nested) : null;
  };

  const lists: unknown[] = [message.images, message.content];
  for (const list of lists) {
    if (Array.isArray(list)) {
      for (const item of list) {
        const found = pick(item);
        if (found) return found;
      }
    } else if (typeof list === "string") {
      const found = pick(list);
      if (found) return found;
    }
  }
  return null;
}

/** Gemini 原生响应：candidates[0].content.parts[].inlineData */
function imageFromGemini(json: unknown): { b64: string; mime: string } | null {
  const root = asRecord(json);
  const candidates = root && Array.isArray(root.candidates) ? root.candidates : [];
  const content = asRecord(asRecord(candidates[0])?.content);
  const parts = content && Array.isArray(content.parts) ? content.parts : [];

  for (const part of parts) {
    const record = asRecord(part);
    const inline = asRecord(record?.inlineData) ?? asRecord(record?.inline_data);
    if (typeof inline?.data === "string" && inline.data) {
      const mime =
        typeof inline.mimeType === "string"
          ? inline.mimeType
          : typeof inline.mime_type === "string"
            ? inline.mime_type
            : sniffImageMime(inline.data);
      return { b64: inline.data, mime };
    }
  }
  return null;
}

async function runStep(
  step: BananaProbeStep,
  model: string,
  upstream: { apiKey: string; baseURL: string; proxyUrl: string }
): Promise<BananaProbeResult> {
  const started = Date.now();
  const base = upstream.baseURL.replace(/\/+$/, "");
  const auth = { Authorization: `Bearer ${upstream.apiKey}` };
  const proxyUrl = upstream.proxyUrl || undefined;

  if (step === "models") {
    const url = `${base}/models`;
    const res = await httpRequest(url, { headers: auth, proxyUrl });
    const ids = extractModelIds(safeJson(res.body));
    const candidates = pickBananaModelIds(ids);
    return {
      step,
      ok: res.status < 400,
      status: res.status,
      url,
      ms: Date.now() - started,
      modelCount: ids.length,
      candidates,
      detail: `共 ${ids.length} 个模型，香蕉候选 ${candidates.length} 个`,
      errorText: res.status >= 400 ? errorTextOf(res.status, res.body) : undefined,
    };
  }

  if (step === "image" || step === "transparent") {
    const url = `${base}/images/generations`;
    const payload = {
      model,
      prompt: step === "transparent" ? PROMPT_TRANSPARENT : PROMPT_OPAQUE,
      n: 1,
      size: "1024x1024",
      response_format: "b64_json",
      ...(step === "transparent" ? { background: "transparent", output_format: "png" } : {}),
    };
    const res = await httpJsonPost(url, payload, auth, proxyUrl, TIMEOUT_MS);
    if (res.status >= 400) {
      return {
        step,
        ok: false,
        status: res.status,
        url,
        ms: Date.now() - started,
        errorText: errorTextOf(res.status, res.body),
      };
    }
    const image = await imageFromOpenAI(safeJson(res.body), upstream.proxyUrl);
    return {
      step,
      ok: Boolean(image),
      status: res.status,
      url,
      ms: Date.now() - started,
      b64: image?.b64,
      mime: image?.mime,
      detail: image ? `返回图片 ${image.mime}` : "HTTP 200，但没有解析到图片",
      errorText: image ? undefined : truncate(res.body, 400),
    };
  }

  if (step === "chat") {
    const url = `${base}/chat/completions`;
    const payload = {
      model,
      messages: [{ role: "user", content: PROMPT_TRANSPARENT }],
      modalities: ["image", "text"],
    };
    const res = await httpJsonPost(url, payload, auth, proxyUrl, TIMEOUT_MS);
    if (res.status >= 400) {
      return {
        step,
        ok: false,
        status: res.status,
        url,
        ms: Date.now() - started,
        errorText: errorTextOf(res.status, res.body),
      };
    }
    const image = imageFromChat(safeJson(res.body));
    return {
      step,
      ok: Boolean(image),
      status: res.status,
      url,
      ms: Date.now() - started,
      b64: image?.b64,
      mime: image?.mime,
      detail: image ? `从 chat 响应解析到图片 ${image.mime}` : "HTTP 200，响应里没有图片",
      errorText: image ? undefined : truncate(res.body, 400),
    };
  }

  // Gemini 原生：baseURL 可能带 /v1，原生端点挂在站点根上
  const root = relayRootOf(upstream.baseURL);
  const modelPath = model.replace(/^models\//, "");
  const url = `${root}/v1beta/models/${encodeURIComponent(modelPath)}:generateContent`;
  const payload = {
    contents: [{ role: "user", parts: [{ text: PROMPT_OPAQUE }] }],
    generationConfig: { responseModalities: ["IMAGE"] },
  };
  const res = await httpJsonPost(
    url,
    payload,
    { ...auth, "x-goog-api-key": upstream.apiKey },
    proxyUrl,
    TIMEOUT_MS
  );
  if (res.status >= 400) {
    return {
      step,
      ok: false,
      status: res.status,
      url,
      ms: Date.now() - started,
      errorText: errorTextOf(res.status, res.body),
    };
  }
  const image = imageFromGemini(safeJson(res.body));
  return {
    step,
    ok: Boolean(image),
    status: res.status,
    url,
    ms: Date.now() - started,
    b64: image?.b64,
    mime: image?.mime,
    detail: image ? `Gemini 原生返回图片 ${image.mime}` : "HTTP 200，candidates 里没有 inlineData",
    errorText: image ? undefined : truncate(res.body, 400),
  };
}

export async function POST(request: NextRequest) {
  const upstream = resolveUpstream(request);
  if (!upstream.ok) {
    const { body, status } = errorResponse(upstream.errorCode, upstream.reason);
    return NextResponse.json({ error: body }, { status });
  }
  if (!upstream.apiKey) {
    const { body, status } = errorResponse("AUTH_MISSING_KEY");
    return NextResponse.json({ error: body }, { status });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    const { body, status } = errorResponse("REQ_BAD_FORMAT");
    return NextResponse.json({ error: body }, { status });
  }

  const record = asRecord(payload) ?? {};
  const step = record.step;
  if (typeof step !== "string" || !STEPS.includes(step as BananaProbeStep)) {
    const { body, status } = errorResponse("REQ_BAD_FORMAT", "step 必须是 models/image/transparent/chat/gemini");
    return NextResponse.json({ error: body }, { status });
  }
  const model = typeof record.model === "string" ? record.model.trim() : "";
  if (!model && step !== "models") {
    const { body, status } = errorResponse("REQ_BAD_FORMAT", "缺少模型 id");
    return NextResponse.json({ error: body }, { status });
  }

  try {
    const result = await runStep(step as BananaProbeStep, model, upstream);
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({
      step: step as BananaProbeStep,
      ok: false,
      status: 0,
      url: "",
      ms: 0,
      errorText: truncate(message, 400),
    } satisfies BananaProbeResult);
  }
}
