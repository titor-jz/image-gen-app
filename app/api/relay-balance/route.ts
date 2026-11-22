import { NextRequest, NextResponse } from "next/server";
import {
  readRelayCurrency,
  relayParseJson,
  relayUpstreamGet,
  resolveRelayTarget,
} from "@/lib/relay-server";
import { normalizeRelayUser } from "@/lib/relay-balance";

/**
 * GET /api/relay-balance —— 读中转站账户余额（顶栏常驻的那个数字）
 *
 * 与 /api/relay-log 同一套约定：令牌/地址只在请求头里透传，服务端不留任何数据。
 *   x-base-url      节点地址（含 /v1，这里剥回站点根）
 *   x-access-token  系统访问令牌
 *   x-proxy-url     可选代理
 *
 * 出参：{ balance, currency }（见 lib/relay-balance.ts）；balance 为 null 表示
 * 中转站没给额度字段（例如令牌只有日志权限），由前端显示「—」而不是「¥0」。
 */
export async function GET(request: NextRequest) {
  try {
    const accessToken = request.headers.get("x-access-token")?.trim() || "";
    const resolved = resolveRelayTarget({
      baseUrl: request.headers.get("x-base-url")?.trim() || "",
      accessToken,
      proxyUrl: request.headers.get("x-proxy-url")?.trim() || "",
      missingTokenCode: "BALANCE_MISSING_TOKEN",
    });
    if ("response" in resolved) return resolved.response;
    const { root, proxyUrl } = resolved.target;

    const upstream = await relayUpstreamGet(
      `${root}/api/user/self`,
      { accessToken, proxyUrl },
      {
        // 令牌有效但没勾「账户信息」权限也是 403，与 401 分开说
        forbidden: "BALANCE_FORBIDDEN",
        unauthorized: "BALANCE_UPSTREAM_FAILED",
        failed: "BALANCE_UPSTREAM_FAILED",
        label: "relay-balance",
      }
    );
    if (!upstream.ok) return upstream.response;

    const parsed = relayParseJson(upstream.body, {
      badCode: "BALANCE_BAD_RESPONSE",
      failedCode: "BALANCE_UPSTREAM_FAILED",
      label: "relay-balance",
    });
    if (!parsed.ok) return parsed.response;

    const currency = await readRelayCurrency(root, proxyUrl);

    return NextResponse.json(
      { balance: normalizeRelayUser(parsed.payload), currency },
      { headers: { "cache-control": "no-store" } }
    );
  } catch (error: unknown) {
    console.error("[relay-balance] 处理请求异常:", error);
    return NextResponse.json(
      { error: { code: "UNKNOWN", message: "读取中转站账户时发生未知错误", status: 500 } },
      { status: 500 }
    );
  }
}
