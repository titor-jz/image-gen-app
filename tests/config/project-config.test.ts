import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const exists = (relative: string) => existsSync(path.join(root, relative));
const ANDROID_SITE_HOST = "117.72.16.110:8443";

const SOURCE_DIRS = ["app", "components", "lib", "scripts", "tools"];
const SOURCE_EXT = /\.(?:ts|tsx|js|mjs|cjs)$/;

function walk(relativeDir: string): string[] {
  if (!exists(relativeDir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(path.join(root, relativeDir), { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const relative = path.join(relativeDir, entry.name).split(path.sep).join("/");
    if (entry.isDirectory()) out.push(...walk(relative));
    else if (entry.isFile() && SOURCE_EXT.test(entry.name)) out.push(relative);
  }
  return out;
}

function importSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  const pattern = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
  for (const match of text.matchAll(pattern)) specifiers.push(match[1]);
  return specifiers;
}

function legacyImport(specifier: string): boolean {
  return (
    specifier === "next-themes" ||
    specifier === "@/lib/db" ||
    specifier.startsWith("@/lib/db/") ||
    specifier === "@/lib/http-client" ||
    specifier.startsWith("@/lib/http-client/") ||
    specifier.startsWith("@/hooks/") ||
    specifier === "@/lib/api-config-context" ||
    specifier.startsWith("@/lib/api-config-context/")
  );
}

const obsoleteFiles = [
  "lib/api-config-context.tsx",
  "lib/api-headers.ts",
  "lib/db.ts",
  "lib/error-messages.ts",
  "lib/http-client.ts",
  "lib/url-guard.ts",
  "lib/size-map.ts",
  "lib/svg-layers.ts",
  "lib/mask-image.ts",
  "hooks/useModels.ts",
  "components/BalanceChip.tsx",
  "components/Header.tsx",
  "components/HistoryDrawer.tsx",
  "components/HistoryList.tsx",
  "components/ImageViewer.tsx",
  "components/NodeSwitcher.tsx",
  "components/PromptGuide.tsx",
  "components/RegionRepaintDialog.tsx",
  "components/RelayLogDialog.tsx",
  "components/ResultCard.tsx",
  "components/ResultGrid.tsx",
  "components/SettingsDialog.tsx",
  "components/TaskList.tsx",
  "components/UnifiedInputCard.tsx",
  "components/ui/bottom-sheet.tsx",
  "components/ui/picker-sheet.tsx",
  "components/ui/dialog.tsx",
  "components/ui/scroll-area.tsx",
];

describe("project config", () => {
  it("[PRJ-06] pins Node >= 22.19 and the check pipeline scripts", () => {
    const pkg = JSON.parse(read("package.json")) as { engines?: { node?: string }; scripts?: Record<string, string> };
    expect(pkg.engines?.node).toBe(">=22.19");
    expect(read(".nvmrc").trim()).toBe("22");
    for (const name of ["test", "test:coverage", "test:e2e", "typecheck", "loc", "loc:gate", "perf", "perf:ci", "check", "cap:assets"]) {
      expect(pkg.scripts?.[name], name).toBeTruthy();
    }
    expect(pkg.scripts?.check).toBe("npm run lint && npm run typecheck && npm run test:coverage && npm run loc:gate");
    expect(pkg.scripts?.["cap:assets"]).toContain("generate-cap-assets.js");
  });

  it("[PRJ-06] keeps generated/local-only assets ignored but tests tracked", () => {
    const raw = read(".gitignore");
    const entries = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
    expect(entries).toContain("design-demos/");
    expect(entries.some((entry) => entry.includes("shots-tmp/"))).toBe(true);
    expect(entries).toContain("/archify/");
    expect(entries).not.toContain("archify/");
    expect(entries).toContain("/.cf-browser-profile/");
    expect(entries).toContain("/scaled_*.png");
    expect(entries).toContain("/tmp-*.png");
    expect(entries).toContain(".zcodeignore");
    expect(entries).toContain("/.ptc-*");
    expect(entries).toContain("*.tmp");
    expect(raw).not.toMatch(/^tests\//m);
    expect(entries.some((entry) => /^test-\*\??\.?/.test(entry) && !entry.includes("tmp"))).toBe(false);
    expect(entries.some((entry) => entry.includes("docs/reports"))).toBe(false);
  });

  it("[PRJ-02] cap-www offline page points at the production host and matches the Android copy", () => {
    const html = read("cap-www/index.html");
    expect(read("capacitor.config.ts")).toContain(`url: "https://${ANDROID_SITE_HOST}"`);
    expect(html).toContain(ANDROID_SITE_HOST);
    expect(html).not.toContain("ineedjz.us.ci");
    expect(html).not.toContain("image-gen-app-rho.vercel.app");
    const anchors = Array.from(html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi));
    expect(anchors.length).toBeGreaterThan(0);
    expect(anchors.some((match) => new URL(match[1]).host === ANDROID_SITE_HOST && match[2].includes("重试"))).toBe(true);
    if (exists("android/app/src/main/assets/public/index.html")) {
      expect(readFileSync(path.join(root, "android/app/src/main/assets/public/index.html")).equals(Buffer.from(html))).toBe(true);
    }
  });

  it("[PRJ-03][PRJ-10] Android backup and cleartext traffic are locked down", () => {
    const manifest = read("android/app/src/main/AndroidManifest.xml");
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    expect(manifest).toContain("android:dataExtractionRules");
    expect(manifest).toContain('android:fullBackupContent="@xml/backup_rules"');
    expect(manifest).toContain('@xml/data_extraction_rules');
    const rules = read("android/app/src/main/res/xml/data_extraction_rules.xml");
    expect(rules).toContain("app_webview");
    expect(rules).toMatch(/<exclude[^>]*path="app_webview"/);
    expect(rules).toContain("cloud-backup");
    expect(rules).toContain("device-transfer");
    expect(read("android/app/src/main/res/xml/backup_rules.xml")).toMatch(/<exclude[^>]*path="app_webview"/);
    const script = read("scripts/generate-cap-assets.js");
    expect(script).toContain("require(");
    expect(script).toContain(ANDROID_SITE_HOST);
    expect(script).not.toContain("ineedjz.us.ci");
    expect(exists("scripts/sync-cap-www.cjs")).toBe(false);
  });

  it("[PRJ-04] local assets are ignored, while tests stay tracked; the APK is not advertised", () => {
    const raw = read(".gitignore");
    expect(raw).toContain("design-demos/");
    expect(raw).toContain("shots-tmp/");
    expect(raw).toContain(".cf-browser-profile");
    expect(raw).not.toMatch(/^tests\//m);
    expect(raw).not.toMatch(/^test-\*\.[^\n]*$/m);
    const readme = read("README.md");
    if (exists("public/apk/app-release.apk")) expect(readme).not.toMatch(/app-release\.apk|public\/apk/);
    else expect(readme).not.toContain("app-release.apk");
  });

  it("[PRJ-05][PRJ-08][PRJ-11][PRJ-14] docs describe the new architecture, env and warnings", () => {
    const docs = { "README.md": read("README.md"), "AGENTS.md": read("AGENTS.md") };
    for (const [name, text] of Object.entries(docs)) {
      for (const token of ["SSRF_ALLOW_LOOPBACK", "OPENAI_API_KEY", "BANANA_TIMEOUT_MS", "tests", "loc:gate", "banana-probe", "未鉴权", "BYO", "开放中继"]) {
        expect(text, name + " missing " + token).toContain(token);
      }
      for (const stale of ["lib/http-client.ts", "lib/api-config-context", "prompt_cache"]) {
        expect(text, name + " contains stale " + stale).not.toContain(stale);
      }
    }
    const readme = docs["README.md"];
    const envNames = [
      "GEN_TIMEOUT_MS", "BANANA_TIMEOUT_MS", "HTTP_GET_TIMEOUT_MS", "HTTP_CONNECT_TIMEOUT_MS",
      "GEN_MAX_BODY_MB", "OPT_TIMEOUT_MS", "OPT_TOTAL_BUDGET_MS", "OPT_MODEL", "OPT_MAX_BODY_MB",
      "NEXT_PUBLIC_REF_COMPRESS_THRESHOLD_KB", "NEXT_PUBLIC_REF_COMPRESS_MAX_EDGE", "NEXT_PUBLIC_ORIGINAL_MAX_MB",
      "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_PROXY_URL", "SSRF_ALLOW_LOOPBACK",
    ];
    for (const envName of envNames) expect(readme, "README missing env " + envName).toContain(envName);
    for (const pathFragment of ["lib/core", "lib/server", "lib/client", "handleApi", "components/app", "components/input", "components/results", "components/overlays", "components/controls", "components/history", "components/settings", "components/probe", "components/ui"]) {
      expect(readme, "README missing architecture path " + pathFragment).toContain(pathFragment);
    }
    const runbook = read("docs/RUNBOOK.md");
    for (const token of ["Turbopack", ".next/dev/logs", "touch", "回滚", "mask"]) expect(runbook, token).toContain(token);
  });

  it("[PRJ-07][PRJ-09] dependency cleanup and obsolete-tool removal", () => {
    const pkg = JSON.parse(read("package.json")) as {
      dependencies?: Record<string, string>; devDependencies?: Record<string, string>; overrides?: Record<string, string>;
    };
    expect(pkg.dependencies?.["next-themes"]).toBeUndefined();
    expect(pkg.dependencies?.shadcn).toBeUndefined();
    expect(pkg.devDependencies?.["next-themes"]).toBeUndefined();
    expect(pkg.devDependencies?.shadcn).toBeUndefined();
    const nodeTypes = pkg.devDependencies?.["@types/node"] ?? "";
    expect(Number(nodeTypes.match(/\d+/)?.[0] ?? 0)).toBeGreaterThanOrEqual(22);
    expect(pkg.overrides?.sharp).toBe("$sharp");
    for (const rel of [".trae", "scripts/check-url-guard.mts", "scripts/test-browser-mode.cjs", "scripts/test-capacitor-bridge.cjs"]) {
      expect(exists(rel), rel + " should be gone").toBe(false);
    }
    const lock = read("package-lock.json");
    expect(lock).not.toContain('"node_modules/next-themes"');
    expect(lock).not.toContain('"node_modules/shadcn"');
    expect(read("app/globals.css")).not.toMatch(/@import\s+["']shadcn\//);
  });

  it("[PRJ-13] old docs live in the archive while this release docs stay in place", () => {
    expect(exists("docs/archify")).toBe(false);
    expect(exists("docs/archive/2026-12-15-pre-redesign/README.md")).toBe(true);
    expect(exists("docs/archive/2026-12-15-pre-redesign/archify")).toBe(true);
    expect(exists("docs/superpowers/plans/2026-12-15-zero-based-redesign.md")).toBe(true);
    expect(exists("docs/superpowers/specs/2026-12-15-zero-based-redesign-design.md")).toBe(true);
    expect(exists("docs/superpowers/plans/2026-07-24-concurrent-task-model.md")).toBe(false);
    expect(exists("docs/archive/2026-12-15-pre-redesign/superpowers/plans/2026-07-24-concurrent-task-model.md")).toBe(true);
    expect(exists("docs/archive/2026-12-15-pre-redesign/superpowers/specs/2026-07-24-multi-image-generation-design.md")).toBe(true);
  });

  it("[PRJ-12] keeps a reproducible old-app performance baseline with anchors and scripts", () => {
    expect(exists("tools/perf/run.mjs")).toBe(true);
    expect(exists("tools/perf/fixtures.ts")).toBe(true);
    const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.perf).toBeTruthy();
    expect(pkg.scripts?.["perf:ci"]).toBeTruthy();
    const baseline = JSON.parse(read("docs/reports/perf/2026-12-15-baseline.json")) as {
      schemaVersion?: number;
      kind?: string;
      generatedAt?: string;
      environment?: { node?: string; commit?: string; chromeChannelUsed?: string };
      methodology?: string[];
      thresholds?: Record<string, { anchor?: boolean; slo?: string }>;
      metrics?: Record<string, unknown>;
    };
    expect(baseline.schemaVersion).toBeGreaterThanOrEqual(1);
    expect(baseline.kind).toBe("perf-baseline-old");
    expect(typeof baseline.generatedAt).toBe("string");
    expect(baseline.environment?.node).toBeTruthy();
    expect(baseline.environment?.commit).toBeTruthy();
    expect(baseline.methodology?.length).toBeGreaterThan(0);
    const sloIds = Array.from({ length: 12 }, (_, index) => "P-" + String(index + 1).padStart(2, "0"));
    expect(Object.keys(baseline.thresholds ?? {})).toEqual(expect.arrayContaining(sloIds));
    expect(Object.keys(baseline.metrics ?? {})).toEqual(expect.arrayContaining(sloIds));
    const anchors = Object.entries(baseline.thresholds ?? {})
      .filter(([, value]) => value?.anchor === true)
      .map(([id]) => id);
    expect(anchors).toEqual(expect.arrayContaining(["P-01", "P-02", "P-12"]));
  });

  it("[DATA-24] legacy implementation is gone and no source imports it", () => {
    for (const rel of obsoleteFiles) expect(exists(rel), rel + " should be gone").toBe(false);
    expect(exists("hooks")).toBe(false);
    expect(statSync(path.join(root, "components")).isDirectory()).toBe(true);
    const leftoverRootComponents = readdirSync(path.join(root, "components"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && SOURCE_EXT.test(entry.name))
      .map((entry) => entry.name);
    expect(leftoverRootComponents).toEqual([]);
    const offenders: string[] = [];
    for (const file of SOURCE_DIRS.flatMap(walk)) {
      for (const specifier of importSpecifiers(read(file))) {
        if (legacyImport(specifier)) offenders.push(file + " -> " + specifier);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("configures baseline security headers for every route", async () => {
    const config = (await import("../../next.config")).default;
    const rules = (await config.headers?.()) ?? [];
    const all = rules.find((rule) => rule.source === "/(.*)");
    expect(all).toBeDefined();
    const headers = new Map((all?.headers ?? []).map((h) => [h.key.toLowerCase(), h.value]));
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
    const csp = headers.get("content-security-policy") ?? "";
    for (const directive of ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'"]) {
      expect(csp).toContain(directive);
    }
  });
});
