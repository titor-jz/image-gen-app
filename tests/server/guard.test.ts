import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allowedLoopback,
  envInt,
  isWorkersRuntime,
  platformCapMs,
} from "@/lib/server/env";
import {
  createGuardedLookup,
  proxyUrlError,
  resolveSafeHost,
  upstreamUrlError,
} from "@/lib/server/guard";
import type { DnsResolver } from "@/lib/server/guard";

const production = { NODE_ENV: "production" };
const development = { NODE_ENV: "development" };
const loopbackDev = { NODE_ENV: "development", SSRF_ALLOW_LOOPBACK: "1" };

const publicResolver: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("upstream/proxy URL guard", () => {
  it("[SRV-03] blocks private IPs, metadata hosts and IPv6-embedded IPv4", async () => {
    const env = { NODE_ENV: "production" };
    for (const raw of [
      "http://169.254.169.254/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::1]/",
      "http://localhost./",
      "http://metadata.google.internal./",
      "http://2130706433/",
      "http://[64:ff9b::7f00:1]/",
    ]) {
      expect(upstreamUrlError(raw, env), raw).not.toBeNull();
    }
    expect(upstreamUrlError("https://api.example.com/v1", env)).toBeNull();
  });

  it("[SRV-04] allows loopback only for allowed local/proxy cases", () => {
    expect(proxyUrlError("http://[::1]:7890", { NODE_ENV: "development" })).toBeNull();
    expect(upstreamUrlError("http://127.0.0.1:1", { NODE_ENV: "development", SSRF_ALLOW_LOOPBACK: "1" })).toBeNull();
    expect(upstreamUrlError("http://169.254.169.254", { NODE_ENV: "development", SSRF_ALLOW_LOOPBACK: "1" })).not.toBeNull();
    expect(proxyUrlError("http://[::1]:7890", { NODE_ENV: "production", VERCEL: "1" })).not.toBeNull();
  });

  it("rejects malformed URLs, non-http schemes, userinfo, whitespace, control chars and backslashes", () => {
    for (const raw of [
      "",
      "not a url",
      "ftp://example.com/x",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://user:pass@example.com/",
      "http://user@example.com/",
      "http://@example.com/",
      "http://example.com/a b",
      "http://example.com/\n",
      "http://example.com/\u0000x",
      "http:\\example.com/path\\x",
      "http://",
      "http:///nohost",
      "http:////example.com",
    ]) {
      expect(upstreamUrlError(raw, production), JSON.stringify(raw)).not.toBeNull();
    }
  });

  it("accepts ordinary public https URLs including ports, paths and queries", () => {
    expect(upstreamUrlError("https://api.example.com/v1", production)).toBeNull();
    expect(upstreamUrlError("https://API.Example.com:8443/v1/models?x=1#frag", production)).toBeNull();
    expect(upstreamUrlError("http://example.com:8080/path", production)).toBeNull();
  });

  it("blocks the whole IPv4 reserved-range table from the spec", () => {
    const blocked = [
      "0.0.0.0", "0.255.255.255",
      "10.0.0.0", "10.255.255.255",
      "100.64.0.0", "100.127.255.255",
      "127.0.0.1", "127.255.255.254",
      "169.254.0.1", "169.254.169.254", "169.254.255.255",
      "172.16.0.0", "172.31.255.255",
      "192.0.0.1", "192.0.2.1", "192.168.0.1", "192.168.255.255",
      "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9",
      "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
    ];
    for (const ip of blocked) {
      expect(upstreamUrlError(`http://${ip}/x`, production), ip).not.toBeNull();
    }
  });

  it("allows public IPv4 addresses just outside each blocked range", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "100.128.0.1", "172.32.0.1", "192.0.3.1", "198.20.0.1", "223.255.255.255"]) {
      expect(upstreamUrlError(`https://${ip}/`, production), ip).toBeNull();
    }
  });

  it("blocks IPv6 local, unique-local, link-local, multicast, documentation and embedded forms", () => {
    const blocked = [
      "[::]", "[::1]", "[fc00::1]", "[fd12:3456::1]", "[fe80::1]", "[ff02::1]",
      "[::ffff:127.0.0.1]", "[::ffff:10.0.0.1]", "[::ffff:169.254.169.254]",
      "[::127.0.0.1]", "[::ffff:0:0:0]",
      "[64:ff9b::7f00:1]", "[64:ff9b::a9fe:a9fe]",
      "[2002:7f00:1::]", "[2002:a9fe:a9fe::]",
      "[2001:db8::1]", "[2001::1]", "[100::1]",
    ];
    for (const host of blocked) {
      expect(upstreamUrlError(`http://${host}/x`, production), host).not.toBeNull();
    }
    expect(upstreamUrlError("https://[2606:4700:4700::1111]/", production)).toBeNull();
  });

  it("blocks metadata and internal hostnames and all casing/trailing-dot variants", () => {
    for (const host of [
      "localhost", "LOCALHOST", "localhost.", "foo.localhost",
      "printer.local", "api.internal", "metadata.google.internal",
      "metadata.goog", "instance-data", "instance-data.",
    ]) {
      expect(upstreamUrlError(`http://${host}/`, production), host).not.toBeNull();
    }
  });

  it("rejects decimal/octal/hex and malformed numeric IPv4 spellings instead of resolving them", () => {
    for (const raw of [
      "http://2130706433/", "http://0x7f000001/", "http://0x7f.1/",
      "http://0177.0.0.1/", "http://127.1/", "http://%31%32%37.0.0.1/",
      "http://127.0.0.1../", "http://127.0.0.1./", "http://999.1.1.1/", "http://1.2.3.4.5/",
      "http://１２７.0.0.1/",
    ]) {
      expect(upstreamUrlError(raw, production), raw).not.toBeNull();
    }
  });

  it("loopback is denied in production by default but can be explicitly enabled for self-hosting", () => {
    for (const raw of ["http://127.0.0.1:1/", "http://127.5.5.5/", "http://[::1]:9/", "http://localhost/", "http://a.localhost/"]) {
      expect(upstreamUrlError(raw, production), raw).not.toBeNull();
      expect(upstreamUrlError(raw, development), raw).toBeNull();
      expect(upstreamUrlError(raw, { NODE_ENV: "production", SSRF_ALLOW_LOOPBACK: "1" }), raw).toBeNull();
      expect(upstreamUrlError(raw, { NODE_ENV: "production", SSRF_ALLOW_LOOPBACK: "true" }), raw).not.toBeNull();
      expect(upstreamUrlError(raw, { NODE_ENV: "development", SSRF_ALLOW_LOOPBACK: "0" }), raw).not.toBeNull();
    }
  });

  it("Vercel and Workers never allow loopback even with SSRF_ALLOW_LOOPBACK=1", () => {
    const vercel = { NODE_ENV: "development", SSRF_ALLOW_LOOPBACK: "1", VERCEL: "1" };
    expect(upstreamUrlError("http://127.0.0.1/", vercel)).not.toBeNull();
    expect(proxyUrlError("http://localhost:7890/", vercel)).not.toBeNull();
    expect(upstreamUrlError("http://169.254.169.254/", { ...loopbackDev, VERCEL: "1" })).not.toBeNull();
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    expect(isWorkersRuntime()).toBe(true);
    expect(upstreamUrlError("http://127.0.0.1/", loopbackDev)).not.toBeNull();
  });

  it("proxy URLs use the same host/IP rules but an independent loopback switch", () => {
    expect(proxyUrlError("http://127.0.0.1:7890", development)).toBeNull();
    expect(proxyUrlError("http://127.0.0.1:7890", production)).not.toBeNull();
    expect(proxyUrlError("http://169.254.169.254:80", loopbackDev)).not.toBeNull();
    expect(proxyUrlError("socks5://127.0.0.1:7890", loopbackDev)).not.toBeNull();
    expect(proxyUrlError("", development)).not.toBeNull();
  });
});

describe("resolveSafeHost / guarded lookup", () => {
  it("returns the literal address for a public IP without calling DNS", async () => {
    const resolve = vi.fn<DnsResolver>(publicResolver);
    const out = await resolveSafeHost("8.8.8.8", production, resolve);
    expect(out).toEqual([{ address: "8.8.8.8", family: 4 }]);
    expect(resolve).not.toHaveBeenCalled();
    const v6 = await resolveSafeHost("[2606:4700:4700::1111]", production, resolve);
    expect(v6[0].family).toBe(6);
  });

  it("rejects blocked literals before DNS and accepts allowed loopback literals in dev", async () => {
    await expect(resolveSafeHost("169.254.169.254", production, publicResolver)).rejects.toThrow();
    await expect(resolveSafeHost("::ffff:127.0.0.1", production, publicResolver)).rejects.toThrow();
    await expect(resolveSafeHost("127.0.0.1", production, publicResolver)).rejects.toThrow();
    await expect(resolveSafeHost("127.0.0.1", development, publicResolver)).resolves.toEqual([{ address: "127.0.0.1", family: 4 }]);
  });

  it("rejects a hostname if ANY resolved A/AAAA address is blocked", async () => {
    const mixed: DnsResolver = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    await expect(resolveSafeHost("api.example.com", production, mixed)).rejects.toThrow();
    const mixed6: DnsResolver = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "fe80::1", family: 6 },
    ];
    await expect(resolveSafeHost("api.example.com", production, mixed6)).rejects.toThrow();
  });

  it("rejects empty DNS results, DNS errors and blocked hostnames without resolving", async () => {
    await expect(resolveSafeHost("api.example.com", production, async () => [])).rejects.toThrow();
    await expect(resolveSafeHost("api.example.com", production, async () => { throw new Error("ENOTFOUND"); })).rejects.toThrow();
    const resolve = vi.fn<DnsResolver>(publicResolver);
    await expect(resolveSafeHost("metadata.google.internal", production, resolve)).rejects.toThrow();
    await expect(resolveSafeHost("localhost", production, resolve)).rejects.toThrow();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("returns public resolved addresses unchanged for a normal hostname", async () => {
    const addresses = [{ address: "93.184.216.34", family: 4 as const }, { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 as const }];
    await expect(resolveSafeHost("api.example.com", production, async () => addresses)).resolves.toEqual(addresses);
  });

  it("resolveSafeHost accepts an optional AbortSignal and skips DNS when already aborted", async () => {
    const resolve = vi.fn<DnsResolver>(publicResolver);
    const aborted = new AbortController();
    aborted.abort(new Error("aborted before DNS"));
    await expect(resolveSafeHost("api.example.com", production, resolve, aborted.signal))
      .rejects.toThrow("aborted before DNS");
    expect(resolve).not.toHaveBeenCalled();

    await expect(resolveSafeHost(
      "api.example.com",
      production,
      publicResolver,
      new AbortController().signal,
    )).resolves.toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("createGuardedLookup validates on every connection and reports the address/family", async () => {
    const lookup = createGuardedLookup(production, publicResolver);
    const result = await new Promise<{ err: Error | null; address?: string; family?: number }>((resolve) => {
      lookup("api.example.com", {}, (err, address, family) => resolve({ err, address, family }));
    });
    expect(result.err).toBeNull();
    expect(result.address).toBe("93.184.216.34");
    expect(result.family).toBe(4);

    const blocked = createGuardedLookup(production, async () => [{ address: "10.0.0.5", family: 4 }]);
    const failure = await new Promise<{ err: Error | null; address?: string }>((resolve) => {
      blocked("evil.example.com", {}, (err, address) => resolve({ err, address }));
    });
    expect(failure.err).toBeInstanceOf(Error);
    expect(failure.address).toBeUndefined();
  });

  it("createGuardedLookup honors an IPv4 family choice and supports {all:true} result arrays", async () => {
    const lookup = createGuardedLookup(production, async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    const v6 = await new Promise<string | undefined>((resolve) => {
      lookup("api.example.com", { family: 6 }, (err, address) => resolve(err ? undefined : address));
    });
    expect(v6).toBe("2606:2800:220:1:248:1893:25c8:1946");
    const all = await new Promise<unknown>((resolve) => {
      (lookup as unknown as (h: string, o: unknown, cb: (e: Error | null, a: unknown) => void) => void)(
        "api.example.com", { all: true }, (err, address) => resolve(err ? err : address));
    });
    expect(Array.isArray(all)).toBe(true);
  });
});

describe("env helpers", () => {
  it("envInt falls back for missing/empty/invalid/negative values and floors decimals", () => {
    const env = { A: "42", B: " 7.9 ", C: "", D: "abc", E: "-1", F: "Infinity", G: "0" };
    expect(envInt(env, "A", 5)).toBe(42);
    expect(envInt(env, "B", 5)).toBe(7);
    expect(envInt(env, "C", 5)).toBe(5);
    expect(envInt(env, "D", 5)).toBe(5);
    expect(envInt(env, "E", 5)).toBe(5);
    expect(envInt(env, "F", 5)).toBe(5);
    expect(envInt(env, "G", 5)).toBe(0);
    expect(envInt(env, "MISSING", 5)).toBe(5);
  });

  it("platformCapMs reflects Vercel 50s, Workers 90s and self-hosted null", () => {
    expect(platformCapMs({}, "standard")).toBeNull();
    expect(platformCapMs({ VERCEL: "1" }, "standard")).toBe(50_000);
    expect(platformCapMs({ VERCEL: "1" }, "banana")).toBe(50_000);
    expect(platformCapMs({ VERCEL: "1" }, "optimize")).toBe(50_000);
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    expect(platformCapMs({}, "standard")).toBe(90_000);
    expect(platformCapMs({}, "optimize")).toBe(90_000);
  });

  it("isWorkersRuntime only matches the navigator user agent", () => {
    expect(isWorkersRuntime()).toBe(false);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0" });
    expect(isWorkersRuntime()).toBe(false);
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    expect(isWorkersRuntime()).toBe(true);
  });

  it("allowedLoopback is dev-default, explicit in self-hosted prod, and never on Vercel/Workers", () => {
    expect(allowedLoopback({ NODE_ENV: "development" })).toBe(true);
    expect(allowedLoopback({ NODE_ENV: "development", SSRF_ALLOW_LOOPBACK: "0" })).toBe(false);
    expect(allowedLoopback({ NODE_ENV: "production" })).toBe(false);
    expect(allowedLoopback({ NODE_ENV: "production", SSRF_ALLOW_LOOPBACK: "1" })).toBe(true);
    expect(allowedLoopback({ NODE_ENV: "production", SSRF_ALLOW_LOOPBACK: "1", VERCEL: "1" })).toBe(false);
    expect(allowedLoopback({ NODE_ENV: "test" })).toBe(false);
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    expect(allowedLoopback({ NODE_ENV: "development", SSRF_ALLOW_LOOPBACK: "1" })).toBe(false);
  });
});

describe("guard edge cases", () => {
  it("blocks additional IPv6 special-purpose prefixes and non-embedded NAT64 forms", () => {
    for (const host of ["[2001:10::1]", "[2001:20::1]", "[2001:2::1]", "[3fff::1]", "[fec0::1]", "[64:ff9b:1::1]"]) {
      expect(upstreamUrlError("http://" + host + "/", production), host).not.toBeNull();
    }
    expect(upstreamUrlError("http://[2606:4700:4700::1111]/", production)).toBeNull();
  });

  it("resolveSafeHost rejects malformed hostnames and IPv6 literals before DNS", async () => {
    const resolve = vi.fn<DnsResolver>(publicResolver);
    const cases: Array<[unknown, string]> = [
      [123, "主机名不能为空"],
      ["", "主机名不能为空"],
      ["api.example.com/x", "主机名不合法"],
      ["user@example.com", "主机名不合法"],
      ["example.com?a=1", "主机名不合法"],
      ["example.com#frag", "主机名不合法"],
      ["api.example.com..", "主机名不合法"],
      ["[::1", "IPv6 地址不合法"],
      ["[gggg::1]", "IPv6 地址不合法"],
      ["[2001:db8::1]", "不允许访问该 IPv6 地址"],
      ["2001:db8::1", "不允许访问该 IPv6 地址"],
      ["gggg::1", "IPv6 地址不合法"],
      ["1.2.3", "IP 地址写法不合法"],
      ["0x7f.1", "IP 地址写法不合法"],
      ["169.254.169.254", "不允许访问该 IPv4 地址"],
    ];
    for (const [host, message] of cases) {
      await expect(resolveSafeHost(host as string, production, resolve)).rejects.toThrow(message);
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it("resolveSafeHost trims and strips the trailing dot, strips brackets in DNS answers and handles localhost/Workers", async () => {
    const seen: string[] = [];
    const out = await resolveSafeHost("API.Example.COM.", production, async (host) => {
      seen.push(host);
      return [{ address: "[2606:4700:4700::1111]", family: 6 }];
    });
    expect(seen).toEqual(["api.example.com"]);
    expect(out).toEqual([{ address: "2606:4700:4700::1111", family: 6 }]);

    await expect(resolveSafeHost("localhost", development)).resolves.toEqual([
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ]);

    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    await expect(resolveSafeHost("api.example.com", production)).resolves.toEqual([]);
  });

  it("resolveSafeHost reports DNS failures and invalid answers with clear errors", async () => {
    await expect(resolveSafeHost("api.example.com", production, async () => { throw "plain-text"; })).rejects.toThrow("DNS 解析失败");
    await expect(resolveSafeHost("api.example.com", production, (async () => null) as unknown as DnsResolver)).rejects.toThrow("DNS 解析结果为空");
    await expect(resolveSafeHost("api.example.com", production, async () => [{ address: "", family: 4 }])).rejects.toThrow("DNS 返回了非法地址");
    await expect(resolveSafeHost("api.example.com", production, async () => [{ address: "not-an-ip", family: 4 }])).rejects.toThrow("DNS 返回了非法地址");
    await expect(resolveSafeHost("api.example.com", production, async () => [{ address: "2606:4700:4700::1111", family: 6 }]))
      .resolves.toEqual([{ address: "2606:4700:4700::1111", family: 6 }]);
    await expect(resolveSafeHost("api.example.com", production, async () => [{ address: "10.0.0.1", family: 4 }])).rejects.toThrow("DNS 解析结果包含被禁止的地址");
  });

  it("resolveSafeHost aborts in-flight DNS resolution and handles abort reasons", async () => {
    let release: (value: Array<{ address: string; family: 4 }>) => void = () => undefined;
    const pending = new Promise<Array<{ address: string; family: 4 }>>((resolve) => { release = resolve; });
    const controller = new AbortController();
    const call = resolveSafeHost("api.example.com", production, () => pending, controller.signal);
    controller.abort(new Error("stop-now"));
    await expect(call).rejects.toThrow("stop-now");
    release([{ address: "93.184.216.34", family: 4 }]);

    const stringAbort = new AbortController();
    stringAbort.abort("string-reason");
    await expect(resolveSafeHost("api.example.com", production, publicResolver, stringAbort.signal)).rejects.toThrow("string-reason");

    const lateController = new AbortController();
    let rejectLate: (error: Error) => void = () => undefined;
    const late = resolveSafeHost("api.example.com", production, () => new Promise((_, reject) => { rejectLate = reject; }), lateController.signal);
    lateController.abort(new Error("abort-late"));
    await expect(late).rejects.toThrow("abort-late");
    rejectLate(new Error("late-dns-error"));
    await Promise.resolve();
  });

  it("guarded lookup supports numeric/string family filters, empty filters and non-Error failures", async () => {
    const lookup = createGuardedLookup(production, async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    const call = (host: string, options: unknown, resolver = lookup) =>
      new Promise<{ err: Error | null; address?: unknown; family?: unknown }>((resolve) => {
        (resolver as unknown as (h: string, o: unknown, cb: (e: Error | null, a?: unknown, f?: unknown) => void) => void)(
          host, options, (err, address, family) => resolve({ err, address, family }));
      });

    const numeric = await call("api.example.com", 4);
    expect(numeric.err).toBeNull();
    expect(numeric.address).toBe("93.184.216.34");
    expect(numeric.family).toBe(4);

    const stringFamily = await call("api.example.com", { family: "6" });
    expect(stringFamily.address).toBe("2606:2800:220:1:248:1893:25c8:1946");

    const missing = await call("api.example.com", { family: 4 }, createGuardedLookup(production, async () => [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }]));
    expect(missing.err?.message).toContain("无法解析主机");

    const all = await call("api.example.com", { all: true, family: 4 });
    expect(all.address).toEqual([{ address: "93.184.216.34", family: 4 }]);

    const arbitraryFamily = await call("api.example.com", { family: 0 });
    expect(arbitraryFamily.address).toBe("93.184.216.34");

    const failing = createGuardedLookup(production, (async () => { throw "string-dns-failure"; }) as unknown as DnsResolver);
    const failure = await call("api.example.com", {}, failing);
    expect(failure.err).toBeInstanceOf(Error);
    expect(failure.err?.message).toContain("string-dns-failure");
  });
});
