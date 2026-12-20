import { GitHubClient } from "./github";

/**
 * One-Tap Fix engine (PRD Journey C, decision D3 in spec/IMPLEMENTATION_PLAN.md).
 * The fix *loop* (propose -> apply -> re-test, max 3) is implemented here;
 * the patch *proposer* is pluggable: inject an AI-backed engine in production,
 * a deterministic stub in tests. No engine configured => loop reports honestly.
 */

export interface Issue {
  title: string;
  detail?: string;
  file?: string;
}

export interface Patch {
  path: string;
  /** Replace `before` with `after`; if before is empty, the whole file is replaced by embedded content. */
  before: string;
  after: string;
}

export interface FixEngine {
  propose(issues: Issue[], readFile: (path: string) => Promise<string | null>, note?: string): Promise<Patch[]>;
}

/** Workers-AI-backed proposer (decision D3): asks the model for exact string replacements. */
export function makeAiFixEngine(ai: { run: (m: string, i: Record<string, unknown>) => Promise<{ response?: string }> } | undefined): FixEngine | null {
  if (!ai) return null;
  return {
    async propose(issues, readFile, note) {
      const patches: Patch[] = [];
      for (const issue of issues) {
        if (!issue.file) continue;
        const content = await readFile(issue.file);
        if (content === null) continue;
        const prompt = [
          "You fix a bug. Reply with ONLY JSON: {\"before\":\"...\",\"after\":\"...\"}",
          "before must be an exact substring of the file. after is its replacement.",
          `Issue: ${issue.title} ${issue.detail ?? ""}`,
          note ? `User note: ${note}` : "",
          `File ${issue.file}:\n${content.slice(0, 8000)}`,
        ].join("\n");
        const res = await ai.run("@cf/meta/llama-3.1-8b-instruct", { prompt });
        try {
          const parsed = JSON.parse(res.response ?? "{}") as { before?: string; after?: string };
          if (parsed.before && parsed.after !== undefined && content.includes(parsed.before)) {
            patches.push({ path: issue.file, before: parsed.before, after: parsed.after });
          }
        } catch { /* unparsable model output -> no patch for this issue */ }
      }
      return patches;
    },
  };
}

export interface FixAttemptResult {
  ok: boolean;
  attempts: number;
  error?: string;
}

/**
 * Self-correction loop: propose+apply, then verify (re-run tests). Up to 3 tries.
 * In production `verify` is the runner re-dispatch; here it is injected so the
 * loop semantics are unit-testable (see tests/fix.test.ts).
 */
export async function runFixLoop(
  engine: FixEngine,
  issues: Issue[],
  apply: (patches: Patch[]) => Promise<void>,
  verify: () => Promise<{ clean: boolean }>,
  opts: { maxAttempts?: number; note?: string; readFile: (p: string) => Promise<string | null> } ,
): Promise<FixAttemptResult> {
  const max = opts.maxAttempts ?? 3;
  for (let attempt = 1; attempt <= max; attempt++) {
    const patches = await engine.propose(issues, opts.readFile, opts.note);
    if (!patches.length) return { ok: false, attempts: attempt, error: "engine produced no applicable patch" };
    await apply(patches);
    const { clean } = await verify();
    if (clean) return { ok: true, attempts: attempt };
  }
  return { ok: false, attempts: max, error: "still failing after 3 attempts" };
}

/** Apply patches to a fix branch through the GitHub Contents API. */
export async function applyPatchesViaGitHub(
  gh: GitHubClient,
  token: string,
  fullName: string,
  branch: string,
  baseBranch: string,
  baseSha: string,
  patches: Patch[],
): Promise<void> {
  await gh.createRef(fullName, `refs/heads/${branch}`, baseSha, token).catch(() => undefined); // exists -> continue
  for (const patch of patches) {
    const file = await gh.getFileContent(fullName, patch.path, branch, token).catch(() => null);
    if (!file) continue;
    const decoded = atob(file.content.replaceAll("\n", ""));
    if (!decoded.includes(patch.before)) continue;
    const updated = decoded.replace(patch.before, patch.after);
    await gh.updateFileContent(fullName, patch.path, branch, {
      message: `sentinel: fix ${patch.path}`,
      content: btoa(updated),
      sha: file.sha,
    }, token);
  }
  void baseBranch;
}
