import { NextRequest, NextResponse } from "next/server";
import {
  readRelayCurrency,
  relayParseJson,
  relayUpstreamGet,
  resolveRelayTarget,
} from "@/lib/relay-server";
import {
  extractRelayLogItems,
  normalizeRelayLogItem,
  pickRelayLog,
  type RelayLogRecord,
} from "@/lib/relay-log";

/**
 * GET /api/relay-log —— 读中转站的「使用日志」，补上这次生图到底花了多少
 *
 * 生图本身只有 sk- key，拿不到费用/令牌/上游请求 ID 这些日志才有的事实；
 * 日志接口要的是「系统访问令牌」（实测 sk- 一律 401），所以由用户在设置里另填一份。
 *
 * 入参（沿用项目既有的头透传约定，服务端不存任何数据）：
 *   x-base-url      节点地址（含 /v1，这里剥回站点根）
 *   x-access-token  系统访问令牌
 *   x-proxy-url     可选代理
 *   ?requestIds=    生图各响应头里抓到的请求 ID（逗号分隔），用于精确匹配
 *   ?since=         本次生成开始的时间戳（秒），用于收窄日志时间窗
 *
 * 出参：{ log, currency, matchedBy, scanned }（见 lib/relay-log.ts）
 *
 * 注意：日志是异步落库的，刚生成完可能还查不到——matchedBy 会退化成 latest，
 * 由前端如实告诉用户「没精确匹配上」，别把别人的账当成这一次的。
 */

/** 单次请求探日志的上限：越久越容易匹配到别的东西 */
const LOG_PAGE_SIZE = 100;
/** 日志落库延迟的余量（秒）：往前给一点，避免边界上刚写的行被时间窗切掉 */
const WINDOW_SLACK_SEC = 300;
/** 默认回看窗口（秒）：没传 since 时看最近 1 小时 */
const DEFAULT_LOOKBACK_SEC = 3600;

export async function GET(request: NextRequest) {
  try {
    const accessToken = request.headers.get("x-access-token")?.trim() || "";
    const resolved = resolveRelayTarget({
      baseUrl: request.headers.get("x-base-url")?.trim() || "",
      accessToken,
      proxyUrl: request.headers.get("x-proxy-url")?.trim() || "",
      missingTokenCode: "LOG_MISSING_TOKEN",
    });
    if ("response" in resolved) return resolved.response;
    const { root, proxyUrl } = resolved.target;

    const query = new URL(request.url).searchParams;
    const requestIds = (query.get("requestIds") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const since = Number(query.get("since"));

    const nowSec = Math.floor(Date.now() / 1000);
    const startSec =
      (Number.isFinite(since) && since > 0 ? Math.floor(since) : nowSec - DEFAULT_LOOKBACK_SEC) -
      WINDOW_SLACK_SEC;
    const endSec = nowSec + 120;

    const logUrl =
      `${root}/api/log/self?p=0&page_size=${LOG_PAGE_SIZE}&type=0` +
      `&start_timestamp=${startSec}&end_timestamp=${endSec}`;

    const upstream = await relayUpstreamGet(
      logUrl,
      { accessToken, proxyUrl },
      {
        // 403 = 令牌有效但没勾「使用日志」；401 = 令牌本身不对。两者文案不同
        forbidden: "LOG_FORBIDDEN",
        unauthorized: "LOG_UPSTREAM_FAILED",
        failed: "LOG_UPSTREAM_FAILED",
        label: "relay-log",
      }
    );
    if (!upstream.ok) return upstream.response;

    const parsed = relayParseJson(upstream.body, {
      badCode: "LOG_BAD_RESPONSE",
      failedCode: "LOG_UPSTREAM_FAILED",
      label: "relay-log",
    });
    if (!parsed.ok) return parsed.response;

    const items: RelayLogRecord[] = extractRelayLogItems(parsed.payload)
      .map(normalizeRelayLogItem)
      .filter((item): item is RelayLogRecord => item !== null);

    const picked = pickRelayLog(items, requestIds);
    const currency = await readRelayCurrency(root, proxyUrl);

    return NextResponse.json(
      {
        log: picked.log,
        currency,
        matchedBy: picked.matchedBy,
        scanned: items.length,
      },
      { headers: { "cache-control": "no-store" } }
    );
  } catch (error: unknown) {
    console.error("[relay-log] 处理请求异常:", error);
    return NextResponse.json(
      { error: { code: "UNKNOWN", message: "读取中转站日志时发生未知错误", status: 500 } },
      { status: 500 }
    );
  }
}
