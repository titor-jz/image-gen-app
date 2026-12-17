import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** A request captured by the local mock upstream. */
export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Uint8Array;
}

export interface MockReply {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Replaces `body`; written one chunk at a time. */
  chunks?: Array<string | Uint8Array>;
  /** Delay before response headers. */
  delayMs?: number;
  /** Delay between chunks (and before the first chunk). */
  chunkDelayMs?: number;
  /** Never answer (until close or the client aborts). */
  hang?: boolean;
}

export type MockReplyHandler = (
  req: RecordedRequest,
  res: ServerResponse,
) => void | Promise<void>;

export type MockReplyInput = MockReply | MockReplyHandler;

export interface MockUpstream {
  /** Base URL like http://127.0.0.1:12345 */
  baseUrl: string;
  requests: RecordedRequest[];
  /** Number of currently active handlers, and the high-water mark. */
  active: number;
  maxConcurrent: number;
  /** Responses whose socket closed before we finished writing (client cancelled/aborted). */
  abortedResponses: number;
  /** Replace the default reply for subsequent requests. */
  setReply(reply: MockReplyInput): void;
  /** Queue replies consumed in order before falling back to routes/default. */
  queueReply(...replies: MockReplyInput[]): void;
  /** Register a reply for an exact pathname (ignores query string). */
  setRoute(pathname: string, reply: MockReplyInput): void;
  url(path?: string): string;
  close(): Promise<void>;
}

// Capture these before vitest fake timers can replace them: the mock server itself must
// keep using real time even when a test enables fake timers.
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);

export async function createMockUpstream(): Promise<MockUpstream> {
  const requests: RecordedRequest[] = [];
  const routes = new Map<string, MockReplyInput>();
  const queue: MockReplyInput[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const openSockets = new Set<import("node:net").Socket>();
  let defaultReply: MockReplyInput = { status: 200, body: "ok" };
  let active = 0;
  let maxConcurrent = 0;
  let abortedResponses = 0;
  let closed = false;

  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = nativeSetTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });

  const readBody = (req: IncomingMessage): Promise<Uint8Array> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
      req.on("error", reject);
    });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const record: RecordedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    };
    requests.push(record);
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    let finished = false;
    const done = () => {
      if (!finished) {
        finished = true;
        active -= 1;
      }
    };
    res.once("close", () => {
      if (!res.writableEnded) abortedResponses += 1;
      done();
    });
    res.once("finish", done);

    try {
      const pathname = new URL(record.url, "http://mock.local").pathname;
      const picked = queue.length > 0 ? queue.shift()! : (routes.get(pathname) ?? defaultReply);
      if (typeof picked === "function") {
        await picked(record, res);
        return;
      }
      const reply = picked;
      if (reply.hang) return;
      if (reply.delayMs) await wait(reply.delayMs);
      if (res.destroyed || closed) return;
      res.writeHead(reply.status ?? 200, reply.headers ?? {});
      const replyChunks = reply.chunks ?? (reply.body === undefined ? [] : [reply.body]);
      for (const chunk of replyChunks) {
        if (reply.chunkDelayMs) await wait(reply.chunkDelayMs);
        if (res.destroyed || closed) return;
        res.write(chunk);
      }
      res.end();
    } catch {
      if (!res.destroyed) res.destroy();
    }
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });
  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const mock: MockUpstream = {
    baseUrl,
    requests,
    get active() { return active; },
    get maxConcurrent() { return maxConcurrent; },
    get abortedResponses() { return abortedResponses; },
    setReply(reply) { defaultReply = reply; },
    queueReply(...replies) { queue.push(...replies); },
    setRoute(pathname, reply) { routes.set(pathname, reply); },
    url(path = "") { return `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`; },
    async close() {
      closed = true;
      for (const timer of timers) nativeClearTimeout(timer);
      timers.clear();
      for (const socket of openSockets) socket.destroy();
      openSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
    },
  };
  return mock;
}
