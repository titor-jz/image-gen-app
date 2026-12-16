import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const CI_WORKFLOW = ".github/workflows/ci.yml";
const ANDROID_WORKFLOW = ".github/workflows/android-apk.yml";
const CI_COMMANDS = [
  "npm ci",
  "npm run lint",
  "npm run typecheck",
  "npm run test",
  "npm run build",
  "npm run build:cf",
];

function runSteps(workflow: string): string[] {
  return [...workflow.matchAll(/^\s*(?:- )?run:\s*(.+?)\s*$/gm)].map((match) => (match[1] ?? "").replace(/^["']|["']$/g, ""));
}

it("[PRJ-01] ci.yml runs lint, typecheck, tests and both builds on push and pull_request", () => {
  const ci = readFileSync(CI_WORKFLOW, "utf8");
  expect(ci).toMatch(/^on:/m);
  expect(ci).toMatch(/^\s+push:/m);
  expect(ci).toMatch(/^\s+pull_request:/m);

  const steps = runSteps(ci);
  const positions = CI_COMMANDS.map((command) => steps.indexOf(command));
  expect(positions.every((position) => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
});

it("[PRJ-01] ci.yml takes the Node version from .nvmrc and caches npm", () => {
  const ci = readFileSync(CI_WORKFLOW, "utf8");
  expect(ci).toMatch(/node-version-file:\s*\.nvmrc/);
  expect(ci).toMatch(/cache:\s*npm/);
});

it("[PRJ-01] android-apk.yml builds the debug APK on push and pull_request", () => {
  const android = readFileSync(ANDROID_WORKFLOW, "utf8");
  expect(android).toMatch(/^\s+push:/m);
  expect(android).toMatch(/^\s+pull_request:/m);
  expect(android).toContain("assembleDebug");
});

it("[PRJ-01] the stale prompt enhancer check script is deleted", () => {
  expect(existsSync("scripts/check-prompt-enhancer.mts")).toBe(false);
});

it("[PRJ-01] .gitignore no longer ignores tests", () => {
  const gitignore = readFileSync(".gitignore", "utf8");
  expect(gitignore).not.toMatch(/^\s*tests\//m);
  expect(gitignore).not.toMatch(/^\s*tests\s*$/m);
  expect(gitignore).not.toMatch(/^\s*\*\*\/tests\//m);
});
