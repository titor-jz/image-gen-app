import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const CLI = path.resolve(process.cwd(), "tools/loc.mjs");
const dirs: string[] = [];

function fixtureRoot(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "loc-test-"));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
  return root;
}

function runLoc(root: string, extra: string[] = ["--json"]) {
  const result = spawnSync(process.execPath, [CLI, "--root", root, ...extra], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("tools/loc.mjs [PRJ-12]", () => {
  it("counts physical lines containing code tokens, including strings/templates/JSX text", () => {
    const page = [
      '"use client";',
      '// comment-only line',
      '/* block comment',
      ' * still a comment',
      ' */',
      'export default function Page() {',
      '  const text = "a // not a comment";',
      '  const tpl = `line one',
      '    template line two`;',
      '',
      '  return <div>JSX text</div>;',
      '}',
    ].join("\n");
    const widget = [
      '// comment only',
      'export function Widget() {',
      '  return (',
      '    <button',
      '      type="button"',
      '    >',
      '      点击',
      '    </button>',
      '  );',
      '}',
    ].join("\n");
    const hook = [
      'export const value = 1; // trailing comment does not change the count',
      'export const label = "字符串";',
      '// comment',
      '   ',
    ].join("\n");
    const root = fixtureRoot({
      "app/page.tsx": page,
      "app/page.test.tsx": "export const notCounted = 1;\nexport const also = 2;\n",
      "app/types.d.ts": "export type NotCounted = string;\n",
      "components/Widget.tsx": widget,
      "hooks/useThing.ts": hook,
      "lib/legacy.ts": "export const legacy = 1;\n",
      "lib/core/rules.ts": "export const rules = 1;\n",
      "lib/server/http.ts": "export const http = 1;\n",
      "lib/client/db.ts": "export const client = 1;\n",
      "lib/core/rules.spec.ts": "export const notCountedSpec = 1;\n",
      "app/style.css": ".x { color: red; }\n",
    });

    const { status, stdout, stderr } = runLoc(root);
    expect(stderr).not.toContain("Error");
    expect(status).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.total).toBe(22);
    expect(report.files).toBe(7);
    expect(report.byModule).toEqual({
      app: 7,
      components: 9,
      hooks: 2,
      core: 1,
      server: 1,
      client: 1,
      libOther: 1,
    });
    expect(report.overLimit).toEqual([]);
    expect(Array.isArray(report.fileList)).toBe(true);
    const names = report.fileList.map((f: { path: string }) => f.path);
    expect(names).toContain("app/page.tsx");
    expect(names).not.toContain("app/page.test.tsx");
    expect(names).not.toContain("app/types.d.ts");
  });

  it("--gate exits 0 when within all budgets and 1 on per-file/module violations", () => {
    const small = fixtureRoot({ "lib/core/rules.ts": "export const rules = 1;\n" });
    const pass = runLoc(small, ["--json", "--gate"]);
    expect(pass.status).toBe(0);
    expect(JSON.parse(pass.stdout).overLimit).toEqual([]);

    // Budgets were relaxed to the user-approved actual scale on 2026-12-23:
    // per-file 1775, app module 133.
    const bigFile = Array.from({ length: 1776 }, (_, i) => `export const n${i} = ${i};`).join("\n");
    const appOver = Array.from({ length: 134 }, (_, i) => `export const a${i} = ${i};`).join("\n");
    const root = fixtureRoot({
      "components/Big.tsx": bigFile,
      "app/Over.ts": appOver,
    });
    const fail = runLoc(root, ["--json", "--gate"]);
    expect(fail.status).toBe(1);
    const report = JSON.parse(fail.stdout);
    expect(report.overLimit.join("\n")).toContain("components/Big.tsx");
    expect(report.overLimit.join("\n")).toContain("1776");
    expect(report.overLimit.join("\n")).toContain("app");
    expect(report.overLimit.join("\n")).toContain("133");
  });
});
