#!/usr/bin/env node
/**
 * Code provenance: how much of this repository FeltKit's generator wrote, how much of that was changed, how much was
 * written for Multiplayer (and, of that, for EVE and deploying), and what the platform supplies.
 *
 *   node scripts/provenance.mjs [--template-version 0.3.18] [--base origin/main] [--json] [--write docs/PROVENANCE.md]
 *
 * Method (reproducible from the repository and npm):
 *   - The generator: `npm pack create-feltkit@<version>` (default: the @feltdb/feltkit version of the repository's first
 *     commit), its default template. A file at the same path in the repository is a scaffold file.
 *   - Lines: language-aware code lines (blank lines and comments removed: // and /* *​/ for TS/JS/CSS/Go, <!-- --> for
 *     HTML, # for shell and ignore files; JSON counts non-blank lines).
 *   - Scaffold files: a longest-common-subsequence match of code lines against the template. Matched lines are
 *     "generated scaffold, unchanged"; the rest are "scaffold, modified or added". A file is never counted as scaffold
 *     as a whole because its first version was generated.
 *   - Other files: original. `git blame` attributes each code line to a commit: commits on this branch and not on
 *     the base ("EVE and deploy") versus the base's history ("Multiplayer").
 *   - Excluded from authored lines: lockfiles, documentation, images, prebuilt binaries, and generated artifacts
 *     (codegen output; FeltKit's generated agent capability list), reported on their own.
 *   - Platform dependencies (FeltKit, AppPort, EVE, unkernel, React, Vite) are measured in node_modules and reported
 *     separately: reused, never authored here.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

// ── Lines of code, by language ───────────────────────────────────────────────────────────────────────────────────

const LANG = { ".ts": "c", ".tsx": "c", ".js": "c", ".mjs": "c", ".cjs": "c", ".css": "c", ".go": "c", ".html": "html", ".json": "json", ".sh": "hash", ".toml": "hash", ".yml": "hash", ".yaml": "hash" };
function language(path) {
  if (/(^|\/)(\.gitignore|_gitignore|\.nvmrc|\.env\.example)$/.test(path)) return "hash";
  if (/^scripts\/fake-vercel\/vercel$/.test(path)) return "hash";
  return LANG[extname(path)] ?? null;
}

/** Each code line with its 1-based line number (comments and blank lines removed). */
function codeLines(text, lang) {
  const out = [];
  const lines = text.split("\n");
  let inBlock = false;
  lines.forEach((raw, i) => {
    let line = raw;
    if (lang === "c") {
      let s = "";
      for (let j = 0; j < line.length; j++) {
        if (inBlock) { if (line.startsWith("*/", j)) { inBlock = false; j++; } continue; }
        if (line.startsWith("/*", j)) { inBlock = true; j++; continue; }
        if (line.startsWith("//", j) && !/:$/.test(line.slice(0, j))) break;
        s += line[j];
      }
      line = s;
    } else if (lang === "html") {
      let s = "";
      for (let j = 0; j < line.length; j++) {
        if (inBlock) { if (line.startsWith("-->", j)) { inBlock = false; j += 2; } continue; }
        if (line.startsWith("<!--", j)) { inBlock = true; j += 3; continue; }
        s += line[j];
      }
      line = s;
    } else if (lang === "hash") {
      line = line.startsWith("#!") ? "" : line.replace(/^\s*#.*$/, "");
    }
    if (line.trim()) out.push({ n: i + 1, text: line.trim() });
  });
  return out;
}

/** Longest common subsequence length of two line lists (dynamic programming; files here are small). */
function lcs(a, b) {
  const prev = new Uint32Array(b.length + 1);
  const cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev.set(cur);
  }
  return prev[b.length];
}

// ── The generator's template ──────────────────────────────────────────────────────────────────────────────────────

const first = git("rev-list", "--max-parents=0", "HEAD").trim().split("\n").pop();
const firstPkg = JSON.parse(git("show", `${first}:package.json`));
const templateVersion = arg("template-version", String(firstPkg.dependencies?.["@feltdb/feltkit"] ?? "").replace(/^[^0-9]*/, ""));
const work = mkdtempSync(join(tmpdir(), "provenance-"));
execFileSync("npm", ["pack", `create-feltkit@${templateVersion}`, "--silent"], { cwd: work, stdio: ["ignore", "ignore", "inherit"] });
execFileSync("tar", ["-xzf", `create-feltkit-${templateVersion}.tgz`], { cwd: work });
const templateDir = join(work, "package", "template");
const template = new Map();
(function walk(dir, rel = "") {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const path = rel ? `${rel}/${name}` : name;
    if (statSync(abs).isDirectory()) walk(abs, path);
    else template.set(path === "_gitignore" ? ".gitignore" : path, readFileSync(abs, "utf8"));
  }
})(templateDir);

// ── The repository ────────────────────────────────────────────────────────────────────────────────────────────────

const base = arg("base", "origin/main");
let branchCommits = new Set();
try { branchCommits = new Set(git("rev-list", `${base}..HEAD`).trim().split("\n").filter(Boolean)); } catch { /* no base: everything is "Multiplayer" */ }

const GENERATED = /^(feltkit\/_generated\/|agent\/lib\/feltkit-capabilities\.json$)/;
const EXCLUDED = /(^|\/)(package-lock\.json|LICENSE)$|\.(md|png|jpe?g|svg|gif|ico|webp|txt|tgz)$|^docs\/|^fleet\/guestbin\/|(^|\/)evidence\.json$/;

const files = git("ls-files").trim().split("\n").filter(Boolean);
const totals = { scaffoldKept: 0, scaffoldChanged: 0, multiplayer: 0, eve: 0, generated: 0, tests: { multiplayer: 0, eve: 0 } };
const rows = [];
const unknown = [];
const excluded = { files: 0, lines: 0, kinds: new Set() };

function blameBuckets(path, keep) {
  const porcelain = git("blame", "--line-porcelain", "HEAD", "--", path);
  const commitOf = [];
  let current = null;
  for (const line of porcelain.split("\n")) {
    const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(line);
    if (header) { current = header[1]; commitOf[Number(header[2])] = current; }
  }
  let eve = 0, mp = 0;
  for (const n of keep) (branchCommits.has(commitOf[n]) ? eve++ : mp++);
  return { eve, mp };
}

for (const path of files) {
  if (!existsSync(join(root, path))) continue;
  const lang = language(path);
  const text = readFileSync(join(root, path), "utf8");
  if (EXCLUDED.test(path)) { excluded.files++; excluded.lines += text.split("\n").length; excluded.kinds.add(extname(path) || path.split("/").pop()); continue; }
  if (!lang) { unknown.push(path); continue; }
  const lines = codeLines(text, lang);
  if (GENERATED.test(path)) { totals.generated += lines.length; rows.push({ path, kind: "generated", lines: lines.length }); continue; }
  const test = /^(tests|e2e)\/|^scripts\/(.*-e2e\.mjs|fake-vercel\/)/.test(path);
  if (template.has(path) && !test) {
    const tmpl = codeLines(template.get(path), language(path) ?? lang).map((l) => l.text);
    const kept = lcs(lines.map((l) => l.text), tmpl);
    totals.scaffoldKept += kept;
    totals.scaffoldChanged += lines.length - kept;
    rows.push({ path, kind: "scaffold", lines: lines.length, kept, changed: lines.length - kept });
    continue;
  }
  const { eve, mp } = blameBuckets(path, lines.map((l) => l.n));
  if (test) { totals.tests.eve += eve; totals.tests.multiplayer += mp; rows.push({ path, kind: "test", lines: lines.length, eve, multiplayer: mp }); continue; }
  totals.eve += eve;
  totals.multiplayer += mp;
  rows.push({ path, kind: "original", lines: lines.length, eve, multiplayer: mp });
}

// ── Platform dependencies (reused; never authored here) ───────────────────────────────────────────────────────────

const DEPS = ["@feltdb/feltkit", "@feltdb/core", "@appport", "eve", "@appport/eve-world-feltdb", "unkernel", "react", "react-dom", "vite"];
function measureDir(dir) {
  let files = 0, lines = 0, bytes = 0;
  (function walk(d) {
    for (const name of readdirSync(d)) {
      const abs = join(d, name);
      const st = statSync(abs);
      if (st.isDirectory()) { if (name !== "node_modules") walk(abs); continue; }
      if (!/\.(m?js|cjs)$/.test(name) || /\.min\.js$/.test(name)) continue;
      files++; bytes += st.size; lines += readFileSync(abs, "utf8").split("\n").length;
    }
  })(dir);
  return { files, lines, bytes };
}
const deps = [];
for (const name of DEPS) {
  const dir = join(root, "node_modules", name);
  if (!existsSync(dir)) continue;
  if (name === "@appport") {
    for (const sub of readdirSync(dir)) if (sub !== "eve-world-feltdb") deps.push({ name: `@appport/${sub}`, version: JSON.parse(readFileSync(join(dir, sub, "package.json"), "utf8")).version, ...measureDir(join(dir, sub)) });
    continue;
  }
  deps.push({ name, version: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, ...measureDir(dir) });
}

// ── Report ────────────────────────────────────────────────────────────────────────────────────────────────────────

const authored = totals.scaffoldKept + totals.scaffoldChanged + totals.multiplayer + totals.eve;
const pct = (n) => `${((100 * n) / authored).toFixed(1)}%`;
const depLines = deps.reduce((n, d) => n + d.lines, 0);
const head = git("rev-parse", "--short", "HEAD").trim();
const report = {
  schema: "multiplayer.provenance/1", commit: head, base, templateVersion, template: `create-feltkit@${templateVersion} (template/)`,
  authored: { total: authored, scaffoldUnchanged: totals.scaffoldKept, scaffoldModified: totals.scaffoldChanged, originalMultiplayer: totals.multiplayer, originalEveAndDeploy: totals.eve },
  tests: totals.tests, generatedArtifacts: totals.generated, excluded: { files: excluded.files, lines: excluded.lines }, originUnknown: unknown,
  dependencies: deps, dependencyLines: depLines, files: rows,
};
if (process.argv.includes("--json")) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }

const md = `# Code provenance

Measured by \`node scripts/provenance.mjs\` at commit \`${head}\` (base \`${base}\`), against FeltKit's generator
\`create-feltkit@${templateVersion}\` (the FeltKit version of the repository's first commit). Code lines: language-aware,
blank lines and comments removed. See the script's header for the method.

## Authored code (${authored} code lines)

| Category | Code lines | Share | What it is |
|---|--:|--:|---|
| Generated scaffold, unchanged | ${totals.scaffoldKept} | ${pct(totals.scaffoldKept)} | Lines of FeltKit's template still identical, in the ${rows.filter((r) => r.kind === "scaffold").length} files that started from it |
| Scaffold, modified or added | ${totals.scaffoldChanged} | ${pct(totals.scaffoldChanged)} | Lines changed or added in those files |
| Original: Multiplayer | ${totals.multiplayer} | ${pct(totals.multiplayer)} | Multiplayer's own code, from its history before this work |
| Original: EVE, the fleet and deploying | ${totals.eve} | ${pct(totals.eve)} | This work (commits on this branch, not on \`${base}\`) |

Tests and end-to-end scripts, not counted above: ${totals.tests.multiplayer} lines (Multiplayer) and ${totals.tests.eve} lines (EVE and deploying).

## Not authored here

| Category | Measured |
|---|---|
| Generated artifacts | ${totals.generated} lines (codegen output, FeltKit's generated agent capability list) |
| Excluded | ${excluded.files} files (lockfile, documentation, screenshots, images, prebuilt guest binaries, licence) |
| Platform dependencies | ${depLines.toLocaleString("en-US")} lines of published JavaScript in ${deps.length} packages, reused (below) |

| Package | Version | JS files | Lines |
|---|---|--:|--:|
${deps.sort((a, b) => b.lines - a.lines).map((d) => `| ${d.name} | ${d.version} | ${d.files} | ${d.lines.toLocaleString("en-US")} |`).join("\n")}

Platform code is shown to make the leverage visible, never as code written for this submission. Its line counts are of
published, built JavaScript (some of it bundled), so they size the platform; they do not compare with authored lines.

## Origin not established

${unknown.length ? unknown.map((p) => `- \`${p}\`: no language rule (counted nowhere)`).join("\n") : "None."}
The FX and SSE-sanitizer guest binaries (\`fleet/guestbin/\`) came prebuilt from the earlier EVE-on-unkernel repository;
the sanitizer's source is \`fleet/sse-sanitizer/\`. They are excluded, not counted as authored.

## Per file

| File | Kind | Code lines | Detail |
|---|---|--:|---|
${rows.sort((a, b) => a.path.localeCompare(b.path)).map((r) => `| \`${r.path}\` | ${r.kind} | ${r.lines} | ${r.kind === "scaffold" ? `${r.kept} unchanged, ${r.changed} changed` : r.kind === "generated" ? "" : `${r.multiplayer} Multiplayer, ${r.eve} EVE/deploy`} |`).join("\n")}
`;
const out = arg("write", null);
if (out) { writeFileSync(join(root, out), md); console.log(`wrote ${out}`); } else console.log(md);
