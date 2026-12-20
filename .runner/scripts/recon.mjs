#!/usr/bin/env node
/** Recon (PRD §3.2/§3.7): classify target stack + diff-aware scope. Stdlib only, unit-tested. */
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export function classifyFromFiles(files, readJson = () => null) {
  const has = (p) => files.includes(p);
  const pkg = readJson("package.json") ?? {};
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const apps = files.filter((f) => /^apps\/[^/]+\/package\.json$/.test(f)).map((f) => f.split("/")[1]);

  const stacks = [];
  if (deps.next) stacks.push("nextjs");
  else if (deps.react || deps.vue || deps.svelte || deps.astro) stacks.push("frontend");
  if (deps.express || deps["@nestjs/core"] || deps.fastify) stacks.push("node-api");
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) stacks.push("python");
  if (has("Cargo.toml")) stacks.push("rust");
  if (has("go.mod")) stacks.push("go");
  if (has("Gemfile")) stacks.push("ruby");
  if (has("manage.py")) stacks.push("django");
  if (has("index.html") && !stacks.length) stacks.push("static");

  let kind = "web";
  if (pkg.bin || files.some((f) => /(^|\/)cli\.[cm]?js$/.test(f)) || stacks.includes("rust") || stacks.includes("go")) kind = "cli";
  if (stacks.includes("node-api") && !deps.react && !deps.next) kind = "api";
  if (stacks.includes("python") && has("pyproject.toml") && !has("manage.py")) kind = kind === "web" ? "api_or_cli" : kind;
  if (apps.length > 1) kind = "monorepo";

  return { kind, stacks, apps, hasPackageJson: has("package.json"), scripts: pkg.scripts ?? {}, bin: pkg.bin ?? null };
}

/** Diff-aware scoping (PRD §3.7): docs-only -> skip heavy sandbox; payments/** -> payment flows. */
export function scopeForDiff(changedFiles) {
  if (!changedFiles?.length) return { heavy: true, focus: null, reason: "full scan (no diff)" };
  const docsOnly = changedFiles.every((f) => /\.(md|txt|rst)$/i.test(f) || f.startsWith("docs/"));
  if (docsOnly) return { heavy: false, focus: null, reason: "docs-only diff, skipping browser sandbox" };
  const focus = changedFiles.some((f) => f.startsWith("payments/")) ? "payments" : null;
  return { heavy: true, focus, reason: focus ? "payment paths changed" : "code diff" };
}

export function walk(dir, base = dir, out = [], depth = 0) {
  if (depth > 6) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".git") || entry.name === "node_modules") continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, base, out, depth + 1);
    else out.push(relative(base, p).split("\\").join("/"));
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[2] ?? ".";
  const files = walk(root);
  const readJson = (p) => { try { return JSON.parse(readFileSync(join(root, p), "utf8")); } catch { return null; } };
  const recon = classifyFromFiles(files, readJson);
  const diffFiles = existsSync("/tmp/changed.txt") ? readFileSync("/tmp/changed.txt", "utf8").split("\n").filter(Boolean) : [];
  const scope = scopeForDiff(diffFiles);
  console.log(JSON.stringify({ recon, scope, fileCount: files.length }, null, 2));
}
