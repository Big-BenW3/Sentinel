import { Hono } from "hono";
import type { Env, WatchMode } from "./types";
import { TelegramClient, type TelegramUpdate } from "./telegram";
import { GitHubClient } from "./github";
import { handleUpdate, startScan } from "./handlers";
import { hmacVerify } from "./hmac";
import { loadCorrelation, cancelRun } from "./runner";
import { Db } from "./db";
import { stageLabel, shouldNotify, transitionScan } from "./state";
import { keyboard } from "./telegram";

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.text("ok"));

app.post("/telegram/webhook", async (c) => {
  const env = c.env as Env;
  if (env.TELEGRAM_SECRET) {
    const header = c.req.header("X-Telegram-Bot-Api-Secret-Token");
    if (header !== env.TELEGRAM_SECRET) return c.json({ error: "unauthorized" }, 401);
  }
  const update = (await c.req.json().catch(() => null)) as TelegramUpdate | null;
  if (!update) return c.json({ error: "bad json" }, 400);
  const telegram = new TelegramClient(env.BOT_TOKEN ?? "");
  const github = new GitHubClient();
  await handleUpdate(env, update, { telegram, github });
  return c.json({ ok: true });
});

app.get("/auth/github", (c) => {
  const slug = c.env.GITHUB_APP_SLUG ?? "sentinel";
  const state = c.req.query("state") ?? "";
  const url = `https://github.com/apps/${slug}/installations/new?state=${encodeURIComponent(state)}`;
  return c.redirect(url);
});

/** Runner stage/result callback. HMAC-verified; correlation_id ties it to a scan. */
app.post("/runner/callback", async (c) => {
  const env = c.env as Env;
  const body = await c.req.text();
  if (env.WORKER_HMAC_SECRET && !(await hmacVerify(env.WORKER_HMAC_SECRET, body, c.req.header("x-sentinel-signature") ?? null))) {
    return c.json({ error: "bad signature" }, 401);
  }
  const payload = JSON.parse(body) as {
    correlation_id: string;
    stage?: number;
    status?: string;
    report?: unknown;
    issues?: { title: string; detail?: string }[];
    screenshots?: string[];
    needs?: string[];
    run_id?: number;
    pr?: { number: number; url: string; full_name: string };
    manual?: boolean;
  };
  const corr = await loadCorrelation(env, payload.correlation_id);
  if (!corr) return c.json({ error: "unknown correlation" }, 404);
  const telegram = new TelegramClient(env.BOT_TOKEN ?? "");
  const github = new GitHubClient();
  const db = new Db(env.DB);

  if (payload.run_id) {
    corr.runId = payload.run_id;
    await env.VAULT.put(`corr:${corr.correlationId}`, JSON.stringify(corr), { expirationTtl: 60 * 60 });
  }
  if (payload.stage && corr.messageId) {
    await telegram.editMessageText(corr.chatId, corr.messageId, stageLabel(payload.stage)).catch(() => {});
  }
  if (payload.status === "needs_creds") {
    await transitionScan(env, corr.scanId, "needs_creds", payload.report);
    await telegram.sendMessage(
      corr.chatId,
      `🔍 Pre-flight on ${corr.repoFull}: needs ${[...new Set(payload.needs ?? [])].join(", ") || "credentials"}.\nHow should I proceed?`,
      keyboard([[
        { text: "Enter Test Credentials", callback_data: `creds:${corr.repoFull}` },
        { text: "Auto-Create Dummy Account", callback_data: `dummy:${corr.repoFull}` },
        { text: "Mock Mode", callback_data: `mockmode:${corr.repoFull}` },
      ]]),
    );
    return c.json({ ok: true });
  }
  if (payload.status === "done" || payload.status === "failed") {
    const issues = payload.issues ?? [];
    const isFix = corr.mode === "fix";
    // Verified fix (clean re-test on the fix branch) -> Worker opens the PR (D2: user still approves merge).
    if (isFix && payload.status === "done" && !issues.length && !payload.pr) {
      const fixUser = await db.getUser(corr.telegramId);
      if (fixUser?.github_installation_id && env.GITHUB_APP_ID && env.GITHUB_APP_PEM && corr.branch.startsWith("sentinel/fix-")) {
        try {
          const token = await github.installationToken(env.VAULT, env.GITHUB_APP_ID, env.GITHUB_APP_PEM, fixUser.github_installation_id);
          const [o, n] = corr.repoFull.split("/");
          const base = (await db.findRepo(o, n))?.default_branch ?? "main";
          const pr = await github.createPullRequest(corr.repoFull, `sentinel: verified fix for ${corr.repoFull}`, corr.branch, base, "Opened by Sentinel after a clean re-test (evidence-first, PRD Journey C). Before/after screenshots are in the scan report above.", token);
          payload.pr = { number: pr.number, url: pr.html_url, full_name: corr.repoFull };
          const repoRow = await db.findRepo(o, n);
          if (repoRow) await db.upsertPr(repoRow.id, pr.number, null, null, "open");
        } catch { /* PR creation surfaces as a plain fixed message below */ }
      }
    }
    const finalStatus = payload.status === "failed" ? "failed" : isFix ? (issues.length ? "issues" : "fixed") : issues.length ? "issues" : "clean";
    await transitionScan(env, corr.scanId, finalStatus as never, payload.report ?? { issues });
    const user = await db.getUser(corr.telegramId);
    const notify = shouldNotify(user?.quiet ? true : false, finalStatus as never, payload.manual ?? corr.mode === "scan");
    if (payload.screenshots?.length) {
      await telegram.sendMediaGroup(corr.chatId, payload.screenshots.slice(0, 10).map((s) => ({ type: "photo", media: s }))).catch(() => {});
    }
    if (notify) {
      if (finalStatus === "clean") {
        await telegram.sendMessage(corr.chatId, `✅ All checks passed on ${corr.repoFull}. No fix needed!`);
      } else if (finalStatus === "failed") {
        await telegram.sendMessage(corr.chatId, `❌ Scan failed for ${corr.repoFull}. Run /scan again or check /status.`);
      } else if (finalStatus === "fixed" && payload.pr) {
        await telegram.sendMessage(
          corr.chatId,
          `✅ Verified fix ready: ${payload.pr.url}`,
          keyboard([[
            { text: "Approve & Merge PR", callback_data: `merge:${payload.pr.full_name}:${payload.pr.number}` },
            { text: "View Diff", url: `${payload.pr.url}/files` },
            { text: "Close PR", callback_data: `close:${payload.pr.full_name}:${payload.pr.number}` },
          ]]),
        );
      } else {
        const list = issues.map((i, idx) => `${idx + 1}. ${i.title}`).join("\n");
        await telegram.sendMessage(
          corr.chatId,
          `🚨 Audit Report for ${corr.repoFull} (${issues.length} issue${issues.length === 1 ? "" : "s"}):\n${list}`,
          keyboard([
            [{ text: "One-Tap Fix (All)", callback_data: `fix:${corr.scanId}:all` }],
            ...issues.slice(0, 5).map((_, idx) => [{ text: `Fix #${idx + 1} Only`, callback_data: `fix:${corr.scanId}:${idx}` }]),
            [{ text: "Fix with Custom Note", callback_data: `fixnote:${corr.scanId}` }, { text: "Ignore", callback_data: "ignore" }],
          ]),
        );
      }
    }
    return c.json({ ok: true });
  }
  return c.json({ ok: true });
});

/** GitHub App webhook: push / pull_request on watched repos (PRD Journeys D–E). */
app.post("/github/webhook", async (c) => {
  const env = c.env as Env;
  const body = await c.req.text();
  const event = c.req.header("x-github-event");
  if (env.GITHUB_WEBHOOK_SECRET && !(await hmacVerify(env.GITHUB_WEBHOOK_SECRET, body, c.req.header("x-hub-signature-256") ?? null))) {
    return c.json({ error: "bad signature" }, 401);
  }
  const payload = JSON.parse(body) as Record<string, unknown>;
  const db = new Db(env.DB);
  const telegram = new TelegramClient(env.BOT_TOKEN ?? "");
  const github = new GitHubClient();

  const repo = payload.repository as { full_name?: string; name?: string; owner?: { login?: string }; default_branch?: string } | undefined;
  const fullName = repo?.full_name ?? "";
  const [owner, name] = fullName.split("/");
  if (!owner || !name) return c.json({ ok: true });
  const repoRow = await db.findRepo(owner, name);
  if (!repoRow) return c.json({ ok: true });
  const watchers = await db.watchersForRepo(repoRow.id);

  let triggered = false;
  if (event === "push") {
    const ref = String(payload.ref ?? "");
    const branch = ref.replace("refs/heads/", "");
    triggered = watchers.some((w) => w.mode === "push" && (!w.branch || w.branch === branch));
  } else if (event === "pull_request") {
    const action = String(payload.action ?? "");
    if (action === "opened" || action === "synchronize") {
      triggered = watchers.some((w) => w.mode === "pr");
    }
    const pr = payload.pull_request as { number?: number; head?: { sha?: string }; base?: { sha?: string } } | undefined;
    if (pr?.number) await db.upsertPr(repoRow.id, pr.number, pr.head?.sha ?? null, pr.base?.sha ?? null);
  }
  if (triggered && watchers[0]) {
    const w = watchers[0];
    const branch = event === "pull_request"
      ? String((payload.pull_request as { head?: { ref?: string } })?.head?.ref ?? repoRow.default_branch)
      : String(payload.ref ?? "").replace("refs/heads/", "") || repoRow.default_branch;
    const mode = event === "pull_request" ? "pr" : "push";
    void mode;
    await startScan(env, { telegram, github }, {
      chatId: w.telegram_id, telegramId: w.telegram_id, userId: 0, repoFull: fullName, branch, repoId: repoRow.id, mode: "scan",
    }).catch(() => {});
  }
  return c.json({ ok: true });
});

export async function scheduled(env: Env): Promise<void> {
  const db = new Db(env.DB);
  const telegram = new TelegramClient(env.BOT_TOKEN ?? "");
  const github = new GitHubClient();
  // Daily watchlist scans
  for (const w of await db.dailyWatchers()) {
    const user = await db.getUser(w.telegram_id);
    if (!user) continue;
    const repoId = (await db.findRepo(w.owner!, w.name!))?.id;
    if (repoId === undefined) continue;
    await startScan(env, { telegram, github }, {
      chatId: w.telegram_id, telegramId: w.telegram_id, userId: user.id,
      repoFull: `${w.owner}/${w.name}`, branch: w.default_branch ?? "main", repoId, mode: "scan",
    }).catch(() => {});
  }
  // Stuck-scan sweep: queued/running older scans are left to /status; vault TTL handles expiry.
  void cancelRun;
}

export default {
  fetch: app.fetch,
  scheduled: (_event: unknown, env: Env, _ctx: unknown) => scheduled(env),
};
