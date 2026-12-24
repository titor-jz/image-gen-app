/**
 * Next 16 catch-all API adapter. 所有路径/方法语义都在 lib/server/app.ts 的
 * handleApi 里；本文件只负责 await params、注入 request.signal、共享 http
 * client 与 Node runtime。
 */
import { handleApi } from "@/lib/server/app";
import { createHttpClient } from "@/lib/server/http";
import type { HttpClient } from "@/lib/server/http";

export const runtime = "nodejs";

type ApiRouteContext = {
  params: Promise<{ path?: string[] }>;
};

let sharedHttpClient: HttpClient | undefined;

function getHttpClient(): HttpClient {
  if (!sharedHttpClient) sharedHttpClient = createHttpClient(process.env);
  return sharedHttpClient;
}

async function route(request: Request, context: ApiRouteContext): Promise<Response> {
  const { path } = await context.params;
  return handleApi(request, path, {
    env: process.env,
    http: getHttpClient(),
    now: Date.now,
  });
}

export async function GET(request: Request, context: ApiRouteContext): Promise<Response> {
  return route(request, context);
}

export async function POST(request: Request, context: ApiRouteContext): Promise<Response> {
  return route(request, context);
}
