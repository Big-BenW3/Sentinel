#!/usr/bin/env node
/** Build the structured audit report the Worker turns into the Telegram message. */
import { readFileSync, writeFileSync, existsSync } from "node:fs";

export function stripAnsi(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export function buildReport({ repo, sha, results = [], screenshots = [], notes = [] }) {
  const issues = results.filter((r) => !r.pass).map((r) => ({ title: r.name, detail: r.detail ?? r.error ?? "", file: r.file }));
  return {
    repo, sha,
    status: issues.length ? "issues" : "clean",
    issues,
    checksPassed: results.filter((r) => r.pass).length,
    checksTotal: results.length,
    screenshots,
    notes,
    generatedAt: new Date().toISOString(),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const input = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], "utf8")) : {};
  const report = buildReport(input);
  writeFileSync("report.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  void existsSync;
}
