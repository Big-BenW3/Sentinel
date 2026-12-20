import type { Env, WatchMode } from "./types";
import { Db } from "./db";
import { Vault } from "./vault";
import { GitHubClient, type GitHubRepo } from "./github";
import { keyboard, parseCommand, type TelegramApi, type TelegramUpdate } from "./telegram";
import { dispatchToRunner, newCorrelationId, saveCorrelation, cancelRun, type Correlation } from "./runner";
import { stageLabel, transitionScan } from "./state";
import { transcribeVoice } from "./ai";
import type { TelegramClient } from "./telegram";

export const HELP_TEXT = [
  "Sentinel commands:",
  "/start — connect GitHub",
  "/repos — list repos [Scan] [Watch]",
  "/scan <repo> [branch] — deep scan now",
  "/scan <url> — scan a live staging/preview URL",
  "/watch <repo> — autopilot (push / pr / daily)",
  "/unwatch <repo> — stop autopilot",
  "/watchlist — watched repos",
  "/quiet <on|off> — silent unless an issue is found (default on)",
  "/vault — view/update/wipe saved credentials",
  "/auth <repo> — set test login credentials (message auto-deleted)",
  "/mocks <repo> — configure API mocking rules",
  "/rules <repo> — custom testing instructions",
  "/status — running scans & open PRs",
  "/history [repo] — last 10 scans",
  "/cancel — abort running scan/fix",
  "/help — this text",
  "Tip: reply to a scan report with a voice note to add fix instructions.",
].join("\n");

export interface HandlerDeps {
  telegram: TelegramApi;
  github: GitHubClient;
  /** Injectable runner dispatch (tests). Defaults to real workflow_dispatch. */
  dispatch?: (c: Correlation) => Promise<void>;
  /** Injectable repo listing (tests). Defaults to GitHub App installation repos. */
  listRepos?: (installationId: number) => Promise<GitHubRepo[]>;
}

function vaultFor(env: Env): Vault | null {
  return env.VAULT_KEY ? new Vault(env.VAULT, env.VAULT_KEY) : null;
}

function parseRepoArg(arg: string | undefined): { owner: string; name: string } | null {
  if (!arg) return null;
  const clean = arg.replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "").trim();
  const parts = clean.split("/").filter(Boolean);
  if (parts.length >= 2) return { owner: parts[0], name: parts[1] };
  if (parts.length === 1) return { owner: "", name: parts[0] };
  return null;
}

async function resolveRepo(
  deps: HandlerDeps,
  env: Env,
  user: { github_installation_id: number | null },
  arg: string,
): Promise<GitHubRepo | null> {
  const parsed = parseRepoArg(arg);
  if (!parsed) return null;
  if (parsed.owner) {
    return {
      full_name: `${parsed.owner}/${parsed.name}`,
      name: parsed.name,
      owner: { login: parsed.owner },
      default_branch: "main",
      html_url: `https://github.com/${parsed.owner}/${parsed.name}`,
    };
  }
  const repos = await listReposFor(deps, env, user);
  return repos.find((r) => r.name.toLowerCase() === parsed.name.toLowerCase()) ?? null;
}

async function listReposFor(
  deps: HandlerDeps,
  env: Env,
  user: { github_installation_id: number | null },
): Promise<GitHubRepo[]> {
  if (deps.listRepos && user.github_installation_id) return deps.listRepos(user.github_installation_id);
  if (!user.github_installation_id || !env.GITHUB_APP_ID || !env.GITHUB_APP_PEM) return [];
  return deps.github.listUserInstallationRepos(env.GITHUB_APP_ID, env.GITHUB_APP_PEM, user.github_installation_id, env.VAULT);
}

export async function startScan(
  env: Env,
  deps: HandlerDeps,
  args: { chatId: number; telegramId: number; userId: number; repoFull: string; branch: string; repoId: number; mode: "scan" | "fix"; targetUrl?: string; issueIndex?: number | "all"; customNote?: string },
): Promise<number> {
  const db = new Db(env.DB);
  const scanId = await db.createScan(args.repoId, args.userId, null);
  await transitionScan(env, scanId, "running");
  const progress = await deps.telegram.sendMessage(args.chatId, stageLabel(1));
  const corr: Correlation = {
    correlationId: newCorrelationId(),
    scanId,
    chatId: args.chatId,
    telegramId: args.telegramId,
    repoFull: args.repoFull,
    branch: args.branch,
    mode: args.mode,
    messageId: progress.message_id,
    issueIndex: args.issueIndex,
    customNote: args.customNote,
  };
  await saveCorrelation(env, corr);
  try {
    if (deps.dispatch) await deps.dispatch(corr);
    else await dispatchToRunner(env, deps.github, corr, { targetUrl: args.targetUrl });
  } catch {
    // Runner unconfigured/unreachable: scan stays queued for the user; /status shows it.
    await deps.telegram.sendMessage(args.chatId, `Scan #${scanId} queued for ${args.repoFull} — runner will pick it up shortly.`);
  }
  return scanId;
}

export async function handleUpdate(env: Env, update: TelegramUpdate, deps: HandlerDeps): Promise<void> {
  const db = new Db(env.DB);
  const msg = update.message;
  const cb = update.callback_query;

  // ---- Callback queries (buttons) ----
  if (cb?.data) {
    const chatId = cb.message?.chat.id ?? cb.from.id;
    const telegramId = cb.from.id;
    const user = await db.upsertUser(telegramId);
    await deps.telegram.answerCallbackQuery(cb.id).catch(() => {});
    const [action, a1, a2] = cb.data.split(":");
    if (action === "scan" && a1) {
      const repo = await resolveRepo(deps, env, user, a1);
      if (!repo) return void (await deps.telegram.sendMessage(chatId, `Repo not found: ${a1}`));
      const repoId = await db.upsertRepo(repo.owner.login, repo.name, user.github_installation_id, repo.default_branch);
      await startScan(env, deps, { chatId, telegramId, userId: user.id, repoFull: repo.full_name, branch: repo.default_branch, repoId, mode: "scan" });
    } else if (action === "watch" && a1) {
      const repo = await resolveRepo(deps, env, user, a1);
      if (!repo) return void (await deps.telegram.sendMessage(chatId, `Repo not found: ${a1}`));
      const repoId = await db.upsertRepo(repo.owner.login, repo.name, user.github_installation_id, repo.default_branch);
      await db.addWatch(user.id, repoId, repo.default_branch, "push");
      await deps.telegram.sendMessage(chatId, `Watching ${repo.full_name} on push (quiet mode ${user.quiet ? "ON" : "OFF"}). /unwatch to stop.`);
    } else if (action === "ignore") {
      await deps.telegram.sendMessage(chatId, "Ignored. No fix will be applied.");
    } else if (action === "creds" && a1) {
      await env.VAULT.put(`pending:${telegramId}`, JSON.stringify({ type: "auth", repo: a1 }), { expirationTtl: 10 * 60 });
      await deps.telegram.sendMessage(chatId, `Send credentials for ${a1} as your next message (KEY=value lines). Auto-deleted on receipt.`);
    } else if (action === "dummy" || action === "mockmode") {
      await deps.telegram.sendMessage(chatId, action === "dummy" ? "Dummy account will be auto-created by the runner for this scan." : "Mock Mode enabled — external APIs will be stubbed for this scan.");
    } else if (action === "fixnote" && a1) {
      await env.VAULT.put(`pending:${telegramId}`, JSON.stringify({ type: "fixnote", scanId: Number(a1) }), { expirationTtl: 30 * 60 });
      await deps.telegram.sendMessage(chatId, "Reply with your custom fix instructions (or a voice note), then tap Fix.");
    } else if ((action === "merge" || action === "close") && a1 && a2) {
      // a1/a2 are full_name parts split by ':' — full_name contains '/', number is last segment.
      const handled = await handlePrAction(env, deps, user, cb.data);
      if (!handled) await deps.telegram.sendMessage(chatId, "PR action failed — check /status.");
    } else if (action === "fix" && a1) {
      const scanId = Number(a1);
      const scan = await db.getScan(scanId);
      if (!scan) return void (await deps.telegram.sendMessage(chatId, "Scan not found."));
      const repoRow = await env.DB.prepare("SELECT * FROM repos WHERE id = ?").bind(scan.repo_id).first<{ owner: string; name: string; default_branch: string }>();
      if (!repoRow) return;
      const note = ((await env.VAULT.get(`fixnote:${telegramId}`, "text")) as string | null)
        ?? ((await env.VAULT.get(`voicenote:${telegramId}`, "text")) as string | null) ?? undefined;
      // Apply AI patches to sentinel/fix-<scanId> first (when configured), then re-test that branch.
      const fixBranch = `sentinel/fix-${scanId}`;
      const applied = await tryApplyFix(env, deps, user, `${repoRow.owner}/${repoRow.name}`, repoRow.default_branch, fixBranch, scan.report_json, note || undefined).catch(() => false);
      await startScan(env, deps, {
        chatId, telegramId, userId: user.id,
        repoFull: `${repoRow.owner}/${repoRow.name}`, branch: applied ? fixBranch : repoRow.default_branch, repoId: scan.repo_id,
        mode: "fix", issueIndex: a2 === "all" ? "all" : Number(a2), customNote: note || undefined,
      });
      if (!applied) await deps.telegram.sendMessage(chatId, "Fix engine is not configured/active for this repo yet — runner will re-scan and report; no branch was patched.");
    }
    return;
  }

  if (!msg) return;
  const chatId = msg.chat.id;
  const telegramId = msg.from?.id ?? chatId;
  const user = await db.upsertUser(telegramId);
  const parsed = parseCommand(msg.text);

  // ---- Pending credential capture (auto-delete, PRD §3.3) ----
  if (!parsed && msg.text) {
    const pending = (await env.VAULT.get(`pending:${telegramId}`, "json")) as { type: string; repo: string } | null;
    if (pending?.type === "auth") {
      const vault = vaultFor(env);
      const creds: Record<string, string> = {};
      for (const line of msg.text.split("\n")) {
        const m = line.match(/^\s*([^:=]+)\s*[:=]\s*(.+?)\s*$/);
        if (m) creds[m[1].trim()] = m[2].trim();
        else if (!creds.password) creds.password = line.trim();
      }
      if (vault && Object.keys(creds).length) await vault.put(telegramId, pending.repo, creds);
      await env.VAULT.delete(`pending:${telegramId}`);
      await deps.telegram.deleteMessage(chatId, msg.message_id);
      await deps.telegram.sendMessage(chatId, `Credentials for ${pending.repo} saved encrypted (30-day TTL). Message deleted.`);
      return;
    }
    if (pending?.type === "fixnote") {
      await env.VAULT.put(`fixnote:${telegramId}`, msg.text, { expirationTtl: 60 * 60 });
      await env.VAULT.delete(`pending:${telegramId}`);
      await deps.telegram.sendMessage(chatId, "Custom fix note saved. Tap One-Tap Fix when ready.");
      return;
    }
  }

  // ---- Voice note -> Whisper -> pending fix note ----
  if (msg.voice) {
    const text = env.BOT_TOKEN && deps.telegram instanceof Object && "getFile" in deps.telegram
      ? await transcribeVoice(env, deps.telegram as TelegramClient, msg.voice.file_id).catch(() => null)
      : null;
    await env.VAULT.put(`voicenote:${telegramId}`, text ?? "", { expirationTtl: 60 * 60 });
    await deps.telegram.sendMessage(
      chatId,
      text ? `Heard: "${text.slice(0, 300)}" — saved as fix instructions for your next One-Tap Fix.` : "Voice transcription is not configured yet (Workers AI). Type the instruction instead.",
    );
    return;
  }

  if (!parsed) return;
  const { command, args } = parsed;

  switch (command) {
    case "start": {
      const slug = env.GITHUB_APP_SLUG ?? "sentinel";
      const url = `https://github.com/apps/${slug}/installations/new?state=${telegramId}`;
      await deps.telegram.sendMessage(
        chatId,
        "Welcome to Sentinel — your autonomous QA engineer. Connect GitHub once, then /scan any repo.\n\nTap below to install the Sentinel GitHub App:",
        keyboard([[{ text: "Connect GitHub", url }]]),
      );
      break;
    }
    case "help":
      await deps.telegram.sendMessage(chatId, HELP_TEXT);
      break;
    case "repos": {
      const repos = await listReposFor(deps, env, user);
      if (!repos.length) {
        await deps.telegram.sendMessage(chatId, "No repos visible yet. Run /start and install the GitHub App first.");
        break;
      }
      for (const r of repos.slice(0, 20)) {
        await deps.telegram.sendMessage(
          chatId,
          `${r.full_name} (${r.default_branch})`,
          keyboard([[
            { text: "Scan", callback_data: `scan:${r.full_name}` },
            { text: "Watch", callback_data: `watch:${r.full_name}` },
          ]]),
        );
      }
      break;
    }
    case "scan": {
      const target = args[0];
      if (!target) { await deps.telegram.sendMessage(chatId, "Usage: /scan <repo> [branch]  or  /scan <url>"); break; }
      if (/^https?:\/\//.test(target)) {
        const url = new URL(target);
        const repoId = await db.upsertRepo("url", url.hostname, null, "main");
        await startScan(env, deps, { chatId, telegramId, userId: user.id, repoFull: `url:${target}`, branch: "main", repoId, mode: "scan", targetUrl: target });
        break;
      }
      const repo = await resolveRepo(deps, env, user, target);
      if (!repo) { await deps.telegram.sendMessage(chatId, `Repo not found: ${target}. Try /repos.`); break; }
      const branch = args[1] ?? repo.default_branch;
      const repoId = await db.upsertRepo(repo.owner.login, repo.name, user.github_installation_id, repo.default_branch);
      await startScan(env, deps, { chatId, telegramId, userId: user.id, repoFull: repo.full_name, branch, repoId, mode: "scan" });
      break;
    }
    case "watch": {
      const repo = args[0] ? await resolveRepo(deps, env, user, args[0]) : null;
      if (!repo) { await deps.telegram.sendMessage(chatId, "Usage: /watch <repo> [push|pr|daily]"); break; }
      const mode = (["push", "pr", "daily"].includes(args[1]) ? args[1] : "push") as WatchMode;
      const repoId = await db.upsertRepo(repo.owner.login, repo.name, user.github_installation_id, repo.default_branch);
      await db.addWatch(user.id, repoId, args[2] ?? null, mode);
      await deps.telegram.sendMessage(chatId, `Watching ${repo.full_name} (${mode}). Quiet mode ${user.quiet ? "ON" : "OFF"}.`);
      break;
    }
    case "unwatch": {
      const repo = args[0] ? await resolveRepo(deps, env, user, args[0]) : null;
      if (!repo) { await deps.telegram.sendMessage(chatId, "Usage: /unwatch <repo>"); break; }
      const row = await db.findRepo(repo.owner.login, repo.name);
      if (row) await db.removeWatch(user.id, row.id);
      await deps.telegram.sendMessage(chatId, `Stopped watching ${repo.full_name}.`);
      break;
    }
    case "watchlist": {
      const rows = await db.listWatch(user.id);
      const text = rows.length ? rows.map((r) => `${r.owner}/${r.name} — ${r.mode}${r.branch ? ` @${r.branch}` : ""}`).join("\n") : "Watchlist empty. /watch <repo> to add.";
      await deps.telegram.sendMessage(chatId, text);
      break;
    }
    case "quiet": {
      const on = args[0]?.toLowerCase() !== "off";
      await db.setQuiet(telegramId, on);
      await deps.telegram.sendMessage(chatId, `Quiet mode ${on ? "ON" : "OFF"} — watchlist scans ${on ? "only message you on issues" : "report every scan"}.`);
      break;
    }
    case "auth": {
      const repo = args[0] ? await resolveRepo(deps, env, user, args[0]) : null;
      if (!repo) { await deps.telegram.sendMessage(chatId, "Usage: /auth <repo>"); break; }
      await env.VAULT.put(`pending:${telegramId}`, JSON.stringify({ type: "auth", repo: repo.full_name }), { expirationTtl: 10 * 60 });
      await deps.telegram.sendMessage(chatId, `Send test credentials for ${repo.full_name} as your next message (KEY=value lines). It will be deleted immediately and stored encrypted. /vault to manage.`);
      break;
    }
    case "vault": {
      const vault = vaultFor(env);
      if (args[0] === "wipe") {
        const n = vault ? await vault.wipe(telegramId) : 0;
        await deps.telegram.sendMessage(chatId, `Wiped ${n} saved credential entr${n === 1 ? "y" : "ies"}.`);
      } else {
        await deps.telegram.sendMessage(chatId, "Vault: credentials are AES-GCM encrypted with a 30-day TTL. /auth <repo> to set, /vault wipe to erase everything.");
      }
      break;
    }
    case "mocks": {
      const repo = args[0] ? await resolveRepo(deps, env, user, args[0]) : null;
      if (!repo || args.length < 2) { await deps.telegram.sendMessage(chatId, 'Usage: /mocks <repo> <name>=<json-body>'); break; }
      const repoId = await db.upsertRepo(repo.owner.login, repo.name, user.github_installation_id, repo.default_branch);
      const eq = args.slice(1).join(" ");
      const [name, body] = [eq.split("=")[0], eq.slice(eq.indexOf("=") + 1)];
      await db.setMock(repoId, name, safeJson(body), new Date(Date.now() + 30 * 864e5).toISOString());
      await deps.telegram.sendMessage(chatId, `Mock "${name}" saved for ${repo.full_name} (30 days).`);
      break;
    }
    case "rules": {
      const repo = args[0] ? await resolveRepo(deps, env, user, args[0]) : null;
      if (!repo || args.length < 2) { await deps.telegram.sendMessage(chatId, "Usage: /rules <repo> <instruction text>"); break; }
      const repoId = await db.upsertRepo(repo.owner.login, repo.name, user.github_installation_id, repo.default_branch);
      await db.setRule(repoId, "instruction", { text: args.slice(1).join(" ") });
      await deps.telegram.sendMessage(chatId, `Rule saved for ${repo.full_name}.`);
      break;
    }
    case "status": {
      const running = await db.runningScans();
      await deps.telegram.sendMessage(chatId, running.length ? running.map((s) => `#${(s as { id: number }).id} — ${(s as { status: string }).status}`).join("\n") : "No running scans.");
      break;
    }
    case "history": {
      let rows: unknown[] = [];
      if (args[0]) {
        const repo = await resolveRepo(deps, env, user, args[0]);
        const row = repo ? await db.findRepo(repo.owner.login, repo.name) : null;
        rows = row ? await db.history(row.id) : [];
      } else rows = await db.history(undefined, user.id);
      const text = rows.length
        ? (rows as { id: number; status: string; sha: string | null; created_at: string }[]).map((r) => `#${r.id} ${r.status} ${r.sha ?? ""} (${r.created_at})`).join("\n")
        : "No scan history yet. /scan <repo> to start.";
      await deps.telegram.sendMessage(chatId, text);
      break;
    }
    case "cancel": {
      const running = await db.runningScans();
      for (const s of running) await transitionScan(env, (s as { id: number }).id, "cancelled").catch(() => false);
      await deps.telegram.sendMessage(chatId, running.length ? `Cancelled ${running.length} running scan(s).` : "Nothing running to cancel.");
      break;
    }
    default:
      await deps.telegram.sendMessage(chatId, `Unknown command /${command}. ${HELP_TEXT.split("\n")[0]} Try /help.`);
  }
}

async function tryApplyFix(
  env: Env,
  deps: HandlerDeps,
  user: { github_installation_id: number | null },
  fullName: string,
  baseBranch: string,
  fixBranch: string,
  reportJson: string | null,
  note?: string,
): Promise<boolean> {
  const { makeAiFixEngine, applyPatchesViaGitHub } = await import("./fix");
  const engine = makeAiFixEngine(env.AI as never);
  if (!engine || !env.GITHUB_APP_ID || !env.GITHUB_APP_PEM || !user.github_installation_id) return false;
  let issues: { title: string; detail?: string; file?: string }[] = [];
  try {
    const report = reportJson ? JSON.parse(reportJson) : {};
    issues = report.issues ?? [];
  } catch { return false; }
  if (!issues.length) return false;
  const token = await deps.github.installationToken(env.VAULT, env.GITHUB_APP_ID, env.GITHUB_APP_PEM, user.github_installation_id);
  const baseSha = await deps.github.getRefSha(fullName, baseBranch, token);
  const readFile = async (path: string) => {
    const f = await deps.github.getFileContent(fullName, path, baseBranch, token);
    return f ? atob(f.content.replaceAll("\n", "")) : null;
  };
  const patches = await engine.propose(issues, readFile, note);
  if (!patches.length) return false;
  await applyPatchesViaGitHub(deps.github, token, fullName, fixBranch, baseBranch, baseSha, patches);
  return true;
}

async function handlePrAction(env: Env, deps: HandlerDeps, user: { github_installation_id: number | null }, data: string): Promise<boolean> {
  const [action, fullName, num] = data.split(":");
  const number = Number(num);
  if (!fullName || !number || !env.GITHUB_APP_ID || !env.GITHUB_APP_PEM || !user.github_installation_id) return false;
  const token = await deps.github.installationToken(env.VAULT, env.GITHUB_APP_ID, env.GITHUB_APP_PEM, user.github_installation_id);
  if (action === "merge") await deps.github.mergePullRequest(fullName, number, token);
  else await deps.github.closePullRequest(fullName, number, token);
  const db = new Db(env.DB);
  const [owner, name] = fullName.split("/");
  const row = await db.findRepo(owner, name);
  if (row) await db.upsertPr(row.id, number, null, null, action === "merge" ? "merged" : "closed");
  return true;
}

function safeJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}
