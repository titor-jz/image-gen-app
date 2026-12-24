import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const ci = read(".github/workflows/ci.yml");
const android = read(".github/workflows/android-apk.yml");
const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };

function jobBlock(workflow: string, name: string): string {
  const pattern = new RegExp("\\n  " + name + ":\\n([\\s\\S]*?)(?=\\n  [A-Za-z0-9_-]+:\\n|$)");
  const match = workflow.match(pattern);
  if (!match) throw new Error("missing job " + name);
  return match[1];
}

function expectInOrder(text: string, commands: string[]) {
  let previous = -1;
  for (const command of commands) {
    const index = text.indexOf(command);
    expect(index, "missing " + command).toBeGreaterThanOrEqual(0);
    expect(index, command + " out of order").toBeGreaterThan(previous);
    previous = index;
  }
}

describe("CI workflows", () => {
  it("[PRJ-01][PRJ-05] CI triggers check/build/build:cf on push to main/dev and every pull request", () => {
    expect(ci).toMatch(/^on:/m);
    expect(ci).toContain("pull_request:");
    expect(ci).toContain("branches: [main, dev]");
    expect(ci).toContain("permissions:");
    expect(ci).toContain("contents: read");
    expect(ci).toContain("concurrency:");
    expect(ci).toContain("cancel-in-progress: true");
    const check = jobBlock(ci, "check");
    expect(check).toContain("node-version-file: .nvmrc");
    expect(check).toContain("cache: npm");
    expectInOrder(check, ["npm ci", "npm run check", "npm run build", "npm run build:cf"]);
    expect(ci).toContain("npm run check");
  });

  it("[PRJ-05] e2e job needs check, installs chromium and runs Playwright after a build", () => {
    const e2e = jobBlock(ci, "e2e");
    expect(e2e).toMatch(/needs:\s*check/);
    expect(e2e).toContain("npx playwright install --with-deps chromium");
    expect(e2e).toContain("npm run test:e2e");
    expectInOrder(e2e, ["npm ci", "npm run build", "npx playwright install --with-deps chromium", "npm run test:e2e"]);
    expect(e2e).toContain("actions/upload-artifact@v4");
    expect(e2e).toMatch(/if:\s*failure\(\)/);
    expect(e2e).toContain("test-results/");
  });

  it("[PRJ-05] the npm check script is the lint, typecheck, coverage and loc gate chain", () => {
    expect(pkg.scripts?.check).toBe("npm run lint && npm run typecheck && npm run test:coverage && npm run loc:gate");
  });

  it("[PRJ-05][PRJ-10] Android workflow regenerates cap-www and detects drift before syncing", () => {
    expect(android).toContain("workflow_dispatch:");
    for (const triggerPath of ["android/**", "cap-www/**", "scripts/generate-cap-assets.js", "package.json"]) {
      expect(android).toContain("\"" + triggerPath + "\"");
    }
    expectInOrder(android, ["npm ci", "npm run cap:assets", "git diff --exit-code -- cap-www/index.html", "npx cap sync android"]);
    expect(android).toContain("assembleDebug");
    expect(android).toContain("imagegen-debug-apk");
    expect(android).toContain("actions/upload-artifact@v4");
  });
});
