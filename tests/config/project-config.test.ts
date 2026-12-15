import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("[PRJ-06] pins Node>=22.19 and defines test/typecheck scripts", async () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  expect(pkg.engines.node).toBe(">=22.19");
  expect(readFileSync(".nvmrc", "utf8").trim()).toBe("22");
  for (const s of ["test","test:coverage","test:e2e","typecheck","loc","loc:gate","perf","perf:ci","check"]) expect(pkg.scripts[s]).toBeTruthy();
  const gi = readFileSync(".gitignore", "utf8");
  expect(gi).not.toMatch(/^tests\//m); expect(gi).not.toMatch(/^test-\*\.js$/m);
});

it("[PRJ-06] ignores local-only assets without re-ignoring test files", () => {
  const gi = readFileSync(".gitignore", "utf8");
  for (const entry of ["design-demos/", "docs/archify/", "public/shots-tmp/", "/scaled_*.png", "/tmp-*.png", ".zcodeignore"]) {
    expect(gi.split(/\r?\n/)).toContain(entry);
  }
  expect(gi).not.toMatch(/^tests\//m);
  expect(gi).not.toMatch(/^test-\*\.js$/m);
  expect(gi).not.toMatch(/^test-\*\.json$/m);
  expect(gi).not.toMatch(/^generate-\*\.js$/m);
});
