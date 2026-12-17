import { allowedLoopback, isWorkersRuntime } from "./env";
import type { Env } from "./env";

export type GuardKind = "upstream" | "proxy";

export type DnsResolver = (
  hostname: string,
) => Promise<Array<{ address: string; family: 4 | 6 }>>;

// [network, prefix length] — every range is written in canonical dotted-quad form.
const BLOCKED_V4: Array<[number, number]> = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0000200, 24],
  [0xc0586300, 24], // 192.88.99.0/24 — deprecated 6to4 relay anycast
  [0xc0a80000, 16],
  [0xc6120000, 15],
  [0xc6336400, 24],
  [0xcb007100, 24],
  [0xe0000000, 4],
  [0xf0000000, 4],
  [0xffffffff, 32],
];

function parseIPv4(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function isBlockedV4(value: number, allowLoopback: boolean): boolean {
  if (allowLoopback && value >>> 24 === 127) return false;
  for (const [base, bits] of BLOCKED_V4) {
    const mask = bits === 32 ? 0xffffffff : (~0 << (32 - bits)) >>> 0;
    if (((value & mask) >>> 0) === ((base & mask) >>> 0)) return true;
  }
  return false;
}

function parseIPv6(input: string): number[] | null {
  let text = input.trim().toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  if (text === "" || !text.includes(":") || text.includes(":::")) return null;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    text =
      text.slice(0, lastColon + 1) +
      ((v4 >>> 16) & 0xffff).toString(16) +
      ":" +
      (v4 & 0xffff).toString(16);
  }
  const firstDouble = text.indexOf("::");
  let parts: string[];
  if (firstDouble >= 0) {
    if (firstDouble !== text.lastIndexOf("::")) return null;
    const head = text.slice(0, firstDouble);
    const after = text.slice(firstDouble + 2);
    const left = head === "" ? [] : head.split(":");
    const right = after === "" ? [] : after.split(":");
    if (left.length + right.length > 7) return null;
    parts = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  } else {
    parts = text.split(":");
    if (parts.length !== 8) return null;
  }
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function isBlockedV6(groups: number[], allowLoopback: boolean): boolean {
  const top = groups[0];
  const lowPrefixZero =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0;
  if (lowPrefixZero && groups[4] === 0 && groups[5] === 0) {
    if (groups[6] === 0 && groups[7] === 0) return true;
    if (groups[6] === 0 && groups[7] === 1) return !allowLoopback;
    // IPv4-compatible ::a.b.c.d
    return isBlockedV4(((groups[6] << 16) | groups[7]) >>> 0, allowLoopback);
  }
  if (lowPrefixZero && groups[4] === 0 && groups[5] === 0xffff) {
    // IPv4-mapped ::ffff:a.b.c.d
    return isBlockedV4(((groups[6] << 16) | groups[7]) >>> 0, allowLoopback);
  }
  if (lowPrefixZero && groups[4] === 0xffff) return true; // IPv4-translatable prefix
  if (top === 0x0064 && groups[1] === 0xff9b) {
    // Well-known NAT64 prefix — only zero-middle forms embed a 32-bit IPv4.
    if (groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
      return isBlockedV4(((groups[6] << 16) | groups[7]) >>> 0, allowLoopback);
    }
    return true;
  }
  if (top === 0x2002) {
    // 6to4: 2002:VVVV:... embeds the IPv4 address in groups 1 and 2.
    return isBlockedV4(((groups[1] << 16) | groups[2]) >>> 0, allowLoopback);
  }
  if (top === 0x2001 && groups[1] === 0) return true; // Teredo 2001::/32
  if (top === 0x2001 && (groups[1] & 0xfff0) === 0x0010) return true; // 2001:10::/28 ORCHID
  if (top === 0x2001 && (groups[1] & 0xfff0) === 0x0020) return true; // 2001:20::/28 ORCHIDv2
  if (top === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 docs
  if (top === 0x2001 && groups[1] === 0x0002 && groups[2] === 0) return true; // benchmarking
  if (top === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return true; // 100::/64 discard-only
  }
  if (top === 0x3fff && (groups[1] & 0xf000) === 0) return true; // 3fff::/20 docs
  if ((top & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((top & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((top & 0xffc0) === 0xfec0) return true; // fec0::/10 site local
  if ((top & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

const URL_CONTROL = /[\s\u0000-\u001f\u007f-\u009f\\]/;

function isForbiddenHost(host: string, allowLoopback: boolean): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return !allowLoopback;
  if (
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "instance-data"
  ) {
    return true;
  }
  return host.endsWith(".local") || host.endsWith(".internal");
}

function urlError(raw: string, env: Env): string | null {
  if (typeof raw !== "string" || raw.length === 0) return "URL 不能为空";
  if (URL_CONTROL.test(raw)) return "URL 不能包含空白、控制字符或反斜杠";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "URL 格式不合法";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "只允许 http/https 协议";
  }
  if (url.username !== "" || url.password !== "") return "URL 不能包含用户信息";
  const authorityMatch = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw);
  if (!authorityMatch) return "URL 格式不合法";
  const authority = authorityMatch[1];
  // WHATWG URL 会把 http:///host、http:////host 归一化成正常 host；这些写法主机位置为空，直接拒绝。
  if (authority === "") return "URL 缺少主机名";
  if (authority.includes("@")) return "URL 不能包含用户信息";
  const hostname = url.hostname.toLowerCase();
  if (hostname === "") return "URL 缺少主机名";
  if (hostname.endsWith("..")) return "主机名不合法";
  const host = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  const allowLoopback = allowedLoopback(env);
  if (host.startsWith("[")) {
    if (!host.endsWith("]")) return "IPv6 地址不合法";
    const groups = parseIPv6(host);
    if (groups === null) return "IPv6 地址不合法";
    return isBlockedV6(groups, allowLoopback) ? "不允许访问该 IPv6 地址" : null;
  }
  if (host.includes(":")) return "主机名不合法";
  const v4 = parseIPv4(host);
  if (v4 !== null) {
    const rawHostPart = authority.split(":")[0].toLowerCase();
    const rawHost = rawHostPart.endsWith(".") ? rawHostPart.slice(0, -1) : rawHostPart;
    if (rawHost !== host) return "IP 地址必须使用规范的十进制点分写法";
    return isBlockedV4(v4, allowLoopback) ? "不允许访问该 IPv4 地址" : null;
  }
  if (/^[0-9.]+$/.test(host) || /^0x/i.test(host)) return "IP 地址写法不合法";
  if (isForbiddenHost(host, allowLoopback)) return "不允许访问该主机";
  return null;
}

export function upstreamUrlError(raw: string, env: Env): string | null {
  return urlError(raw, env);
}

export function proxyUrlError(raw: string, env: Env): string | null {
  return urlError(raw, env);
}

async function nodeDnsResolver(
  hostname: string,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const dns = await import("node:dns/promises");
  const results = await Promise.allSettled([
    dns.resolve4(hostname),
    dns.resolve6(hostname),
  ]);
  const addresses: Array<{ address: string; family: 4 | 6 }> = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      for (const address of result.value) {
        addresses.push({ address, family: index === 0 ? 4 : 6 });
      }
    }
  });
  if (addresses.length === 0) {
    const rejected = results.find((result) => result.status === "rejected");
    if (rejected && rejected.status === "rejected" && rejected.reason instanceof Error) {
      throw rejected.reason;
    }
    throw new Error(`DNS 解析结果为空: ${hostname}`);
  }
  return addresses;
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? "The operation was aborted." : String(reason));
  error.name = "AbortError";
  return error;
}

// Node 的 dns.promises API 不接受 AbortSignal。这里把解析 Promise 与信号竞速，
// 超时/取消时立即失败；底层 Promise 仍挂着处理器，所以迟到的 rejection 不会变成
// unhandledRejection。
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.then(() => undefined, () => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      rejectPromise(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}

/**
 * 校验主机名并返回它的全部地址（A + AAAA）。
 * 只要解析结果中混入任何一个被禁止的地址就整体拒绝。
 */
export async function resolveSafeHost(
  hostname: string,
  env: Env,
  resolve?: DnsResolver,
  signal?: AbortSignal,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  if (signal?.aborted) throw abortReason(signal);
  if (typeof hostname !== "string") throw new Error("主机名不能为空");
  let host = hostname.trim().toLowerCase();
  if (host === "") throw new Error("主机名不能为空");
  if (
    URL_CONTROL.test(host) ||
    host.includes("/") ||
    host.includes("@") ||
    host.includes("?") ||
    host.includes("#")
  ) {
    throw new Error("主机名不合法");
  }
  if (host.endsWith("..")) throw new Error("主机名不合法");
  if (host.endsWith(".")) host = host.slice(0, -1);
  const allowLoopback = allowedLoopback(env);

  if (host.startsWith("[")) {
    if (!host.endsWith("]")) throw new Error("IPv6 地址不合法");
    const groups = parseIPv6(host);
    if (groups === null) throw new Error("IPv6 地址不合法");
    if (isBlockedV6(groups, allowLoopback)) throw new Error("不允许访问该 IPv6 地址");
    const canonical = new URL(`http://${host}/`).hostname.slice(1, -1);
    return [{ address: canonical, family: 6 }];
  }
  if (host.includes(":")) {
    const groups = parseIPv6(host);
    if (groups === null) throw new Error("IPv6 地址不合法");
    if (isBlockedV6(groups, allowLoopback)) throw new Error("不允许访问该 IPv6 地址");
    const canonical = new URL(`http://[${host}]/`).hostname.slice(1, -1);
    return [{ address: canonical, family: 6 }];
  }
  const v4 = parseIPv4(host);
  if (v4 !== null) {
    if (isBlockedV4(v4, allowLoopback)) throw new Error("不允许访问该 IPv4 地址");
    return [{ address: host, family: 4 }];
  }
  if (/^[0-9.]+$/.test(host) || /^0x/i.test(host)) throw new Error("IP 地址写法不合法");
  if (isForbiddenHost(host, allowLoopback)) throw new Error("不允许访问该主机");

  if (!resolve) {
    if (isWorkersRuntime()) return []; // Workers：仅做字面校验，DNS 交给平台 fetch
    if (host === "localhost" || host.endsWith(".localhost")) {
      return [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ];
    }
    resolve = nodeDnsResolver;
  }

  let resolved: Array<{ address: string; family: 4 | 6 }>;
  try {
    resolved = await raceWithAbort(resolve(host), signal);
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal);
    throw new Error(
      `DNS 解析失败: ${host}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (signal?.aborted) throw abortReason(signal);
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error(`DNS 解析结果为空: ${host}`);
  }
  const addresses: Array<{ address: string; family: 4 | 6 }> = [];
  for (const entry of resolved) {
    if (!entry || typeof entry.address !== "string" || entry.address === "") {
      throw new Error("DNS 返回了非法地址");
    }
    let address = entry.address.toLowerCase();
    if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
    const parsed4 = parseIPv4(address);
    if (parsed4 !== null) {
      if (isBlockedV4(parsed4, allowLoopback)) {
        throw new Error(`DNS 解析结果包含被禁止的地址: ${entry.address}`);
      }
      addresses.push({ address, family: 4 });
      continue;
    }
    const parsed6 = parseIPv6(address);
    if (parsed6 !== null) {
      if (isBlockedV6(parsed6, allowLoopback)) {
        throw new Error(`DNS 解析结果包含被禁止的地址: ${entry.address}`);
      }
      addresses.push({ address, family: 6 });
      continue;
    }
    throw new Error(`DNS 返回了非法地址: ${entry.address}`);
  }
  return addresses;
}

export function createGuardedLookup(env: Env, resolve?: DnsResolver) {
  return (
    hostname: string,
    options: unknown,
    callback: (err: Error | null, address?: string, family?: number) => void,
  ): void => {
    const opts = (
      typeof options === "number" ? { family: options } : (options ?? {})
    ) as { family?: number | string; all?: boolean };
    void resolveSafeHost(hostname, env, resolve)
      .then((addresses) => {
        const family = typeof opts.family === "number" ? opts.family : Number(opts.family);
        const filtered =
          family === 4 || family === 6
            ? addresses.filter((entry) => entry.family === family)
            : addresses;
        if (filtered.length === 0) {
          callback(new Error(`无法解析主机: ${hostname}`));
          return;
        }
        if (opts.all) {
          const allCallback = callback as unknown as (
            err: Error | null,
            list: Array<{ address: string; family: number }>,
          ) => void;
          allCallback(null, filtered);
          return;
        }
        callback(null, filtered[0].address, filtered[0].family);
      })
      .catch((error: unknown) => {
        callback(error instanceof Error ? error : new Error(String(error)));
      });
  };
}
