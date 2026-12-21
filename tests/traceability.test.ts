import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const specPath = path.join(root, "docs/superpowers/specs/2026-12-15-zero-based-redesign-design.md");
const spec = readFileSync(specPath, "utf8");

function walk(dir: string, suffix: RegExp): string[] {
  const absolute = path.join(root, dir);
  if (!existsSync(absolute)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const relative = dir + "/" + entry.name;
    if (entry.isDirectory()) files.push(...walk(relative, suffix));
    else if (suffix.test(entry.name)) files.push(relative);
  }
  return files;
}

const testFiles = walk("tests", /\.test\.tsx?$/);
const sourceFiles = ["app", "components", "lib"].flatMap((dir) => walk(dir, /\.(?:ts|tsx)$/));

function testTitles(): { file: string; title: string }[] {
  const titles: { file: string; title: string }[] = [];
  const pattern = /\b(?:it|test)\s*\(\s*(['"`])((?:\\[\s\S]|(?!\1)[\s\S])*?)\1/g;
  for (const file of testFiles) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const match of text.matchAll(pattern)) titles.push({ file, title: match[2] });
  }
  return titles;
}

function section(number: string): string {
  const marker = new RegExp("^##\\s+" + number + "[.\\s]", "m");
  const start = spec.search(marker);
  if (start < 0) return "";
  const rest = spec.slice(start);
  const next = rest.slice(1).search(/^##\s+\d+[.\s]/m);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe("spec traceability", () => {
  it("every bug ID in spec section 6 and every SLO in section 7 is covered by a test title", () => {
    const bugIds = [...section("6").matchAll(/^- \*\*([A-Z]+-\d+) \(P/gm)].map((match) => match[1]);
    const sloIds = [...section("7").matchAll(/^\|\s*(P-\d+)\s*\|/gm)].map((match) => match[1]);
    expect(bugIds.length).toBeGreaterThan(100);
    expect(sloIds.length).toBe(12);
    expect(testFiles.length).toBeGreaterThan(30);

    const titles = testTitles();
    const missingBugs = bugIds.filter((id) => !titles.some(({ title }) => title.includes("[" + id + "]")));
    const missingSlos = sloIds.filter((id) => !titles.some(({ title }) => title.includes("[" + id + "]")));
    expect(missingBugs, "bug IDs missing from test titles").toEqual([]);
    expect(missingSlos, "SLOs missing from test titles").toEqual([]);
  });

  it("every test file path listed in spec section 5 exists", () => {
    const paths = [...new Set([...section("5").matchAll(/tests\/[A-Za-z0-9_./-]+\.tsx?/g)].map((match) => match[0]))];
    expect(paths.length).toBeGreaterThan(20);
    const missing = paths.filter((file) => !existsSync(path.join(root, file)));
    expect(missing).toEqual([]);
  });

  it("tests contain no focused or skipped cases without an explicit skip reason", () => {
    const patterns = [
      { name: "only", pattern: new RegExp("\\.[a-z]*only\\s*\\(") },
      { name: "skip", pattern: new RegExp("\\.[a-z]*skip\\s*\\(") },
      { name: "xit", pattern: new RegExp("\\bxit\\s*\\(") },
      { name: "xdescribe", pattern: new RegExp("\\bxdescribe\\s*\\(") },
      { name: "fit", pattern: new RegExp("\\bfit\\s*\\(") },
    ];
    const offenders: string[] = [];
    for (const file of testFiles) {
      const text = readFileSync(path.join(root, file), "utf8");
      const lines = text.split(/\r?\n/);
      for (const { name, pattern } of patterns) {
        let offset = 0;
        for (const line of lines) {
          if (pattern.test(line)) {
            const lineIndex = text.slice(0, offset).split(/\r?\n/).length - 1;
            const context = lines.slice(Math.max(0, lineIndex - 1), lineIndex + 1).join("\n");
            if (!context.includes("// skip-reason:")) offenders.push(file + ":" + (lineIndex + 1) + " " + name);
          }
          offset += line.length + 1;
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("production sources avoid console.log, debugger, any casts and legacy imports", () => {
    const forbidden = [
      { name: "console.log", pattern: new RegExp("console" + "\\.log\\s*\\(") },
      { name: "debugger", pattern: /\bdebugger\b/ },
      { name: "any", pattern: /(?::\s*any\b|as\s+any\b|<any>)/ },
      {
        name: "legacy import",
        pattern: /(?:from|import|require)\s*\(?\s*["'](?:next-themes|@\/hooks\/|@\/lib\/db(?:\/|["'])|@\/lib\/http-client(?:\/|["']))/,
      },
    ];
    const offenders: string[] = [];
    for (const file of sourceFiles) {
      const text = readFileSync(path.join(root, file), "utf8");
      for (const { name, pattern } of forbidden) {
        if (pattern.test(text)) offenders.push(file + ": " + name);
      }
    }
    expect(offenders).toEqual([]);
  });
});
