import { isWorkersRuntime } from "./env";
import type { Env } from "./env";
import {
  createGuardedLookup,
  proxyUrlError,
  resolveSafeHost,
  upstreamUrlError,
} from "./guard";
import type { DnsResolver } from "./guard";

export interface HttpRequestInit {
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  proxyUrl?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxResponseBytes?: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

export interface HttpStreamResponse {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array>;
}

export interface HttpClient {
  request(url: string, init: HttpRequestInit): Promise<HttpResponse>;
  stream(
    url: string,
    init: Omit<HttpRequestInit, "maxResponseBytes">,
  ): Promise<HttpStreamResponse>;
  multipart(
    url: string,
    parts: MultipartPart[],
    init: Omit<HttpRequestInit, "body">,
  ): Promise<HttpResponse>;
  close(): Promise<void>;
}

export interface MultipartPart {
  name: string;
  value?: string;
  filename?: string;
  contentType?: string;
  data?: Uint8Array;
}

export type HttpErrorCode = "TIMEOUT" | "ABORTED" | "NETWORK" | "TOO_LARGE";

export class HttpError extends Error {
  readonly code: HttpErrorCode;
  status?: number;

  constructor(
    code: HttpErrorCode,
    message?: string,
    options?: { status?: number; cause?: unknown },
  ) {
    super(message ?? code, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "HttpError";
    this.code = code;
    this.status = options?.status;
  }
}

export class HttpTooLarge extends HttpError {
  readonly limit: number;

  constructor(limit: number, status?: number) {
    super("TOO_LARGE", `响应超过大小上限 ${limit} 字节`, { status });
    this.name = "HttpTooLarge";
    this.limit = limit;
  }
}

export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

type Dispatcher = { close(): Promise<void> | void };

interface UndiciLike {
  Agent: new (options: { connect: { timeout: number; lookup: unknown } }) => Dispatcher;
  ProxyAgent: new (options: {
    uri: string;
    proxyTls: { lookup: unknown };
    requestTls: { lookup: unknown };
  }) => Dispatcher;
  fetch: (url: string, init: Record<string, unknown>) => Promise<Response>;
}

interface HttpDeps {
  fetch?: typeof fetch;
  now?: () => number;
  loadUndici?: () => Promise<unknown>;
  resolveHost?: DnsResolver;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-goog-api-key",
  "x-access-token",
]);

interface CallState {
  timedOut: boolean;
  callerAborted: boolean;
}

function classifyError(error: unknown, state: CallState): HttpError {
  // 超时/取消可能在 DNS 尚未返回时发生；此时底层错误可能仍是迟到的 NETWORK。
  // 调用状态优先于底层错误类型，才能保证截止时间与取消语义。
  if (state.timedOut) return new HttpError("TIMEOUT", "请求超时", { cause: error });
  if (state.callerAborted) return new HttpError("ABORTED", "请求已取消", { cause: error });
  if (error instanceof HttpError) return error;
  if (error instanceof Error && error.name === "AbortError") {
    return new HttpError("ABORTED", "请求已取消", { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new HttpError("NETWORK", `网络请求失败: ${message}`, { cause: error });
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? "请求已取消" : String(reason));
  error.name = "AbortError";
  return error;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
}

function stripCredentials(headers: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (CREDENTIAL_HEADERS.has(name.toLowerCase())) continue;
    kept[name] = value;
  }
  return kept;
}

function withHeader(
  headers: Record<string, string> | undefined,
  name: string,
  value: string,
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (headers) {
    for (const [key, entryValue] of Object.entries(headers)) {
      if (key.toLowerCase() !== name.toLowerCase()) merged[key] = entryValue;
    }
  }
  merged[name] = value;
  return merged;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // 丢弃重定向响应体失败不影响后续跳转。
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // 已超出上限，取消失败也只抛 HttpTooLarge。
      }
      throw new HttpTooLarge(maxBytes, response.status);
    }
    chunks.push(value);
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const HEX = "0123456789abcdef";

function randomBoundary(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += HEX[(byte >>> 4) & 0xf] + HEX[byte & 0xf];
  return `----imagegen-${hex}`;
}

function escapeQuoted(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\0/g, "\\0");
}

function sanitizeContentType(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

export function buildMultipart(
  parts: MultipartPart[],
  boundary?: string,
): { body: Uint8Array; contentType: string } {
  const actualBoundary = boundary ?? randomBoundary();
  const encoder = new TextEncoder();
  const pieces: Uint8Array[] = [];
  const pushText = (text: string) => pieces.push(encoder.encode(text));
  for (const part of parts) {
    pushText(`--${actualBoundary}\r\n`);
    let disposition = `Content-Disposition: form-data; name="${escapeQuoted(part.name)}"`;
    if (part.filename !== undefined) {
      disposition += `; filename="${escapeQuoted(part.filename)}"`;
    }
    pushText(`${disposition}\r\n`);
    const isFile = part.data !== undefined;
    const contentType = sanitizeContentType(
      part.contentType ??
        (isFile ? "application/octet-stream" : "text/plain; charset=utf-8"),
    );
    pushText(`Content-Type: ${contentType}\r\n\r\n`);
    if (part.data !== undefined) {
      pieces.push(part.data);
    } else {
      pushText(part.value ?? "");
    }
    pushText("\r\n");
  }
  pushText(`--${actualBoundary}--\r\n`);
  let total = 0;
  for (const piece of pieces) total += piece.byteLength;
  const body = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    body.set(piece, offset);
    offset += piece.byteLength;
  }
  return { body, contentType: `multipart/form-data; boundary=${actualBoundary}` };
}

export function createHttpClient(env: Env, deps: HttpDeps = {}): HttpClient {
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let sharedAgent: Dispatcher | null = null;
  let undiciPromise: Promise<UndiciLike> | null = null;
  const proxyAgents = new Map<string, Dispatcher>();
  const guardedLookup = createGuardedLookup(env, deps.resolveHost);
  void deps.now;

  async function loadUndici(): Promise<UndiciLike> {
    if (!undiciPromise) {
      const loaded = deps.loadUndici ? deps.loadUndici() : import("undici");
      undiciPromise = loaded.then((module) => module as unknown as UndiciLike);
    }
    return undiciPromise;
  }

  function needsDnsResolution(): boolean {
    if (isWorkersRuntime()) return false;
    if (deps.fetch !== undefined && !deps.resolveHost) return false;
    return true;
  }

  async function guardHop(
    rawUrl: string,
    proxyUrl?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw abortReason(signal);
    const urlProblem = upstreamUrlError(rawUrl, env);
    if (urlProblem) throw new HttpError("NETWORK", urlProblem);
    if (isWorkersRuntime()) return; // Workers 只用字面校验，proxyUrl 直接被忽略
    if (proxyUrl) {
      const proxyProblem = proxyUrlError(proxyUrl, env);
      if (proxyProblem) throw new HttpError("NETWORK", proxyProblem);
    }
    if (!needsDnsResolution()) return;
    try {
      const target = new URL(rawUrl);
      await resolveSafeHost(target.hostname, env, deps.resolveHost, signal);
      if (proxyUrl) {
        await resolveSafeHost(new URL(proxyUrl).hostname, env, deps.resolveHost, signal);
      }
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      throw new HttpError(
        "NETWORK",
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }

  function getAgent(undici: UndiciLike): Dispatcher {
    if (!sharedAgent) {
      sharedAgent = new undici.Agent({
        connect: { timeout: 30_000, lookup: guardedLookup },
      });
    }
    return sharedAgent;
  }

  function getProxyAgent(undici: UndiciLike, proxyUrl: string): Dispatcher {
    const cached = proxyAgents.get(proxyUrl);
    if (cached) {
      proxyAgents.delete(proxyUrl);
      proxyAgents.set(proxyUrl, cached);
      return cached;
    }
    // ProxyAgent 支持 requestTls/proxyTls 的 connector 选项；与共享 Agent 一样注入 lookup，
    // 让代理连接的 DNS 选择也在真正建立连接时被校验（防 DNS rebinding）。
    const created = new undici.ProxyAgent({
      uri: proxyUrl,
      proxyTls: { lookup: guardedLookup },
      requestTls: { lookup: guardedLookup },
    });
    proxyAgents.set(proxyUrl, created);
    if (proxyAgents.size > 8) {
      const oldest = proxyAgents.keys().next().value;
      if (oldest !== undefined) {
        const evicted = proxyAgents.get(oldest);
        proxyAgents.delete(oldest);
        if (evicted) {
          void Promise.resolve()
            .then(() => evicted.close())
            .catch(() => undefined);
        }
      }
    }
    return created;
  }

  async function doFetch(
    url: string,
    options: {
      method: "GET" | "POST";
      headers: Record<string, string>;
      body?: string | Uint8Array;
      signal: AbortSignal;
      proxyUrl?: string;
    },
  ): Promise<Response> {
    const requestInit: RequestInit = {
      method: options.method,
      headers: options.headers,
      // lib.dom 的 BodyInit 只在 ArrayBuffer 上泛型，运行时 Uint8Array 本身可直接作为请求体。
      body: options.body as unknown as RequestInit["body"],
      signal: options.signal,
      redirect: "manual",
    };
    if (isWorkersRuntime()) return globalThis.fetch(url, requestInit);
    if (deps.fetch) return deps.fetch(url, requestInit);
    const undici = await loadUndici();
    const dispatcher = options.proxyUrl
      ? getProxyAgent(undici, options.proxyUrl)
      : getAgent(undici);
    return undici.fetch(url, { ...requestInit, dispatcher });
  }

  async function sendFollowingRedirects(
    startUrl: string,
    init: HttpRequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    let currentUrl = startUrl;
    let method: "GET" | "POST" = init.method;
    let body = init.body;
    let headers: Record<string, string> = { ...(init.headers ?? {}) };
    let redirects = 0;

    for (;;) {
      await guardHop(currentUrl, init.proxyUrl, signal);
      const response = await doFetch(currentUrl, {
        method,
        headers,
        body,
        signal,
        proxyUrl: init.proxyUrl,
      });
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      const location = response.headers.get("location");
      if (!location) return response;
      if (redirects >= 3) {
        await cancelBody(response);
        throw new HttpError("NETWORK", "重定向次数超过上限 (3)");
      }
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        await cancelBody(response);
        throw new HttpError("NETWORK", "重定向 Location 不合法");
      }
      const current = new URL(currentUrl);
      if (current.protocol === "https:" && next.protocol === "http:") {
        await cancelBody(response);
        throw new HttpError("NETWORK", "禁止 https → http 重定向降级");
      }
      if (current.origin !== next.origin) {
        headers = stripCredentials(headers);
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && method === "POST")
      ) {
        method = "GET";
        body = undefined;
      }
      await cancelBody(response);
      redirects += 1;
      currentUrl = next.href;
    }
  }

  function ensureOpen(): void {
    if (closed) throw new HttpError("NETWORK", "HTTP 客户端已关闭");
  }

  function startAbortHarness(
    signal: AbortSignal | undefined,
    timeoutMs: number,
    controller: AbortController,
    state: CallState,
  ): () => void {
    let cleaned = false;

    function cleanup(): void {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    function onAbort(): void {
      if (state.timedOut || state.callerAborted) return;
      state.callerAborted = true;
      cleanup();
      controller.abort(signal?.reason);
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      if (state.timedOut || state.callerAborted) return;
      state.timedOut = true;
      cleanup();
      controller.abort(new Error("timeout"));
    }, Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0));
    return cleanup;
  }

  async function request(url: string, init: HttpRequestInit): Promise<HttpResponse> {
    ensureOpen();
    if (init.signal?.aborted) throw new HttpError("ABORTED", "请求已取消");
    const controller = new AbortController();
    const state: CallState = { timedOut: false, callerAborted: false };
    const cleanup = startAbortHarness(init.signal, init.timeoutMs, controller, state);
    try {
      const response = await sendFollowingRedirects(url, init, controller.signal);
      const maxBytes = init.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
      const bytes = await readLimited(response, maxBytes);
      return {
        status: response.status,
        headers: headersToRecord(response.headers),
        bytes,
      };
    } catch (error) {
      throw classifyError(error, state);
    } finally {
      cleanup();
    }
  }

  async function stream(
    url: string,
    init: Omit<HttpRequestInit, "maxResponseBytes">,
  ): Promise<HttpStreamResponse> {
    ensureOpen();
    if (init.signal?.aborted) throw new HttpError("ABORTED", "请求已取消");
    const controller = new AbortController();
    const state: CallState = { timedOut: false, callerAborted: false };
    const cleanup = startAbortHarness(init.signal, init.timeoutMs, controller, state);
    let response: Response;
    try {
      response = await sendFollowingRedirects(url, init, controller.signal);
    } catch (error) {
      cleanup();
      throw classifyError(error, state);
    }
    const status = response.status;
    const headers = headersToRecord(response.headers);
    if (!response.body) {
      cleanup();
      return {
        status,
        headers,
        body: new ReadableStream<Uint8Array>({
          start(controllerStream) {
            controllerStream.close();
          },
        }),
      };
    }
    const reader = response.body.getReader();
    const streamBody = new ReadableStream<Uint8Array>({
      async pull(controllerStream) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanup();
            controllerStream.close();
            return;
          }
          if (value) controllerStream.enqueue(value);
        } catch (error) {
          cleanup();
          controllerStream.error(classifyError(error, state));
        }
      },
      async cancel(reason) {
        cleanup();
        controller.abort(reason);
        try {
          await reader.cancel(reason);
        } catch {
          // 已取消，读取端错误无需上抛。
        }
      },
    });
    return { status, headers, body: streamBody };
  }

  async function multipart(
    url: string,
    parts: MultipartPart[],
    init: Omit<HttpRequestInit, "body">,
  ): Promise<HttpResponse> {
    const { body, contentType } = buildMultipart(parts);
    const headers = withHeader(init.headers, "content-type", contentType);
    return request(url, { ...init, headers, body });
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    const closing: Array<Promise<void>> = [];
    for (const agent of proxyAgents.values()) {
      closing.push(Promise.resolve().then(() => agent.close()).then(() => undefined));
    }
    proxyAgents.clear();
    if (sharedAgent) {
      const agent = sharedAgent;
      sharedAgent = null;
      closing.push(Promise.resolve().then(() => agent.close()).then(() => undefined));
    }
    closePromise = Promise.allSettled(closing).then(() => undefined);
    return closePromise;
  }

  return { request, stream, multipart, close };
}
