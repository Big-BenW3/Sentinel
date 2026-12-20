import type { Env } from "./types";
import { GitHubClient } from "./github";

export interface Correlation {
  correlationId: string;
  scanId: number;
  chatId: number;
  telegramId: number;
  repoFull: string;
  branch: string;
  mode: "scan" | "fix";
  messageId?: number;
  runId?: number;
  issueIndex?: number | "all";
  customNote?: string;
}

export function newCorrelationId(): string {
  return crypto.randomUUID();
}

export async function saveCorrelation(env: Env, c: Correlation): Promise<void> {
  await env.VAULT.put(`corr:${c.correlationId}`, JSON.stringify(c), { expirationTtl: 60 * 60 });
}

export async function loadCorrelation(env: Env, id: string): Promise<Correlation | null> {
  return (await env.VAULT.get(`corr:${id}`, "json")) as Correlation | null;
}

export async function updateCorrelation(env: Env, c: Correlation): Promise<void> {
  await saveCorrelation(env, c);
}

/**
 * Trigger the central runner via workflow_dispatch.
 * Secrets are NEVER passed as inputs (spec/HANDOFF.md §5.4) — only identifiers.
 * Returns the Actions (?) — dispatch API is fire-and-forget; run id is resolved
 * later by listing runs for the correlation via callback/run lookup.
 */
export async function dispatchToRunner(
  env: Env,
  gh: GitHubClient,
  c: Correlation,
  opts: { sha?: string; targetUrl?: string } = {},
): Promise<void> {
  const runnerRepo = env.RUNNER_REPO ?? "";
  const workflow = env.RUNNER_WORKFLOW ?? "sentinel.yml";
  if (!runnerRepo || !env.GITHUB_APP_ID || !env.GITHUB_APP_PEM || !Number(env.RUNNER_INSTALLATION_ID)) {
    throw new Error("Runner not configured (RUNNER_REPO / GitHub App / RUNNER_INSTALLATION_ID)");
  }
  const token = await gh.installationToken(env.VAULT, env.GITHUB_APP_ID, env.GITHUB_APP_PEM, Number(env.RUNNER_INSTALLATION_ID));
  await gh.dispatchWorkflow(runnerRepo, workflow, "main", {
    correlation_id: c.correlationId,
    repo: c.repoFull,
    branch: c.branch,
    sha: opts.sha ?? "",
    mode: c.mode,
    target_url: opts.targetUrl ?? "",
    issue_index: String(c.issueIndex ?? ""),
    custom_note: c.customNote ?? "",
  }, token);
}

export async function cancelRun(env: Env, gh: GitHubClient, runId: number): Promise<void> {
  const runnerRepo = env.RUNNER_REPO ?? "";
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PEM || !Number(env.RUNNER_INSTALLATION_ID)) throw new Error("Runner not configured");
  const token = await gh.installationToken(env.VAULT, env.GITHUB_APP_ID, env.GITHUB_APP_PEM, Number(env.RUNNER_INSTALLATION_ID));
  await gh.cancelWorkflowRun(runnerRepo, runId, token);
}
