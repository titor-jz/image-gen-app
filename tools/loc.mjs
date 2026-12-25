#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// 2026-12-23 user-approved S1 decision: feature preservation wins over the
// original line-reduction target. Budgets are pinned to the measured actual
// scale (tools/loc.mjs --json at commit f249dad; +64 lines from review-runtime
// fixes) so future growth still fails.
// 2026-12-24 user-approved result-editing upgrade budget: total 20,572 and
// per-file 1,900. The core, server and components/client splits were rebalanced
// within that same total as the new result-edit rules and layer controls landed.
// 2026-12-25 cross-model editing and lazy smart selection rebalanced the same quota.
const BUDGETS = {
  app: 133,
  components: 7232,
  hooks: 100,
  core: 1509,
  server: 3669,
  client: 7954,
};
const TOTAL_BUDGET = 20572;
const LIB_SUBTOTAL_BUDGET = 13439;
const PER_FILE_BUDGET = 1900;

function parseArgs(argv) {
  const out = { root: process.cwd(), json: false, gate: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--gate") out.gate = true;
    else if (arg === "--root") {
      const value = argv[i + 1];
      if (!value) throw new Error("--root requires a directory");
      out.root = path.resolve(value);
      i += 1;
    } else if (arg.startsWith("--root=")) out.root = path.resolve(arg.slice(7));
    else throw new Error("Unknown argument: " + arg);
  }
  return out;
}

function isCountedFile(name) {
  if (!/\.tsx?$/.test(name)) return false;
  if (/\.d\.ts$/.test(name)) return false;
  if (/\.(test|spec)\.[^.]+\.?[^.]*$/.test(name)) return false;
  return true;
}

function moduleOf(rel) {
  if (rel.startsWith("app/")) return "app";
  if (rel.startsWith("components/")) return "components";
  if (rel.startsWith("hooks/")) return "hooks";
  if (rel.startsWith("lib/core/")) return "core";
  if (rel.startsWith("lib/server/")) return "server";
  if (rel.startsWith("lib/client/")) return "client";
  return "libOther";
}

function walk(dir, relDir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.name === "node_modules") continue;
    const abs = path.join(dir, entry.name);
    const rel = relDir ? relDir + "/" + entry.name : entry.name;
    if (entry.isDirectory()) walk(abs, rel, out);
    else if (entry.isFile() && isCountedFile(entry.name)) out.push({ abs, rel });
  }
}

function countCodeLines(text, fileName) {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const lineStarts = sf.getLineStarts();
  const marked = new Uint8Array(lineStarts.length);

  function markRange(start, end) {
    if (end <= start) return;
    const startLine = sf.getLineAndCharacterOfPosition(start).line;
    const endLine = sf.getLineAndCharacterOfPosition(end - 1).line;
    for (let line = startLine; line <= endLine; line += 1) {
      const from = Math.max(start, lineStarts[line]);
      const to = Math.min(end, line < lineStarts.length - 1 ? lineStarts[line + 1] : text.length);
      if (/\S/.test(text.slice(from, to))) marked[line] = 1;
    }
  }

  function walkNode(node) {
    if (node.kind === ts.SyntaxKind.EndOfFileToken) return;
    if (ts.isJSDoc(node)) return;
    const children = node.getChildren(sf);
    if (children.length === 0) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      markRange(start, end);
      return;
    }
    for (const child of children) walkNode(child);
  }
  walkNode(sf);

  let count = 0;
  for (let i = 0; i < marked.length; i += 1) count += marked[i];
  return count;
}

function buildReport(root) {
  const files = [];
  for (const top of ["app", "components", "hooks", "lib"]) {
    walk(path.join(root, top), top, files);
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  const fileList = files.map(({ abs, rel }) => {
    const text = readFileSync(abs, "utf8");
    return { path: rel, module: moduleOf(rel), lines: countCodeLines(text, rel) };
  });
  const byModule = { app: 0, components: 0, hooks: 0, core: 0, server: 0, client: 0, libOther: 0 };
  for (const f of fileList) byModule[f.module] += f.lines;
  const total = Object.values(byModule).reduce((a, b) => a + b, 0);

  const overLimit = [];
  for (const f of fileList) {
    if (f.lines > PER_FILE_BUDGET) {
      overLimit.push(f.path + ": " + f.lines + " > " + PER_FILE_BUDGET + " (+" + (f.lines - PER_FILE_BUDGET) + ")");
    }
  }
  for (const mod of ["app", "components", "hooks", "core", "server", "client"]) {
    if (byModule[mod] > BUDGETS[mod]) {
      overLimit.push(mod + ": " + byModule[mod] + " > " + BUDGETS[mod] + " (+" + (byModule[mod] - BUDGETS[mod]) + ")");
    }
  }
  const libSubtotal = byModule.core + byModule.server + byModule.client + byModule.libOther;
  if (libSubtotal > LIB_SUBTOTAL_BUDGET) {
    overLimit.push("lib subtotal: " + libSubtotal + " > " + LIB_SUBTOTAL_BUDGET + " (+" + (libSubtotal - LIB_SUBTOTAL_BUDGET) + ")");
  }
  if (total > TOTAL_BUDGET) {
    overLimit.push("total: " + total + " > " + TOTAL_BUDGET + " (+" + (total - TOTAL_BUDGET) + ")");
  }

  return {
    total,
    files: fileList.length,
    byModule,
    overLimit,
    libSubtotal,
    fileList,
    budgets: { total: TOTAL_BUDGET, perFile: PER_FILE_BUDGET, modules: BUDGETS, libSubtotal: LIB_SUBTOTAL_BUDGET },
  };
}

function markdown(report) {
  const lines = [];
  lines.push("# LOC report");
  lines.push("");
  lines.push("| Module | Code lines | Budget |");
  lines.push("|---|---:|---:|");
  for (const mod of ["app", "components", "hooks", "core", "server", "client", "libOther"]) {
    lines.push("| " + mod + " | " + report.byModule[mod] + " | " + (BUDGETS[mod] ?? "—") + " |");
  }
  lines.push("| lib subtotal | " + report.libSubtotal + " | " + LIB_SUBTOTAL_BUDGET + " |");
  lines.push("| **Total** | **" + report.total + "** | **" + TOTAL_BUDGET + "** |");
  lines.push("");
  lines.push("Files: " + report.files + " · per-file budget: " + PER_FILE_BUDGET);
  lines.push("");
  lines.push("## Largest files");
  lines.push("");
  lines.push("| File | Lines | Module |");
  lines.push("|---|---:|---|");
  for (const f of [...report.fileList].sort((a, b) => b.lines - a.lines).slice(0, 20)) {
    lines.push("| " + f.path + " | " + f.lines + " | " + f.module + " |");
  }
  if (report.overLimit.length) {
    lines.push("");
    lines.push("## Over budget");
    lines.push("");
    for (const item of report.overLimit) lines.push("- " + item);
  }
  return lines.join("\n");
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(String(err.message ?? err));
  process.exit(2);
}
const report = buildReport(args.root);
if (args.json) console.log(JSON.stringify(report, null, 2));
else console.log(markdown(report));
if (args.gate && report.overLimit.length > 0) process.exit(1);
