# Sentinel

Autonomous GitHub QA & Fix Agent for Telegram.

Connect GitHub once, scan any repo from chat, get screenshot proof + audit, tap once to get a verified Pull Request.

---

## What it is

Sentinel is a QA engineer that lives in your Telegram chat.

- You connect your GitHub account **once**.
- You pick any repository (or add repos to an autopilot watchlist).
- Sentinel detects what kind of project it is, spins up tests in an isolated sandbox, captures **real screenshot proof**, and sends you a structured audit report.
- If real issues are found, it offers a **One-Tap Fix**: patch, re-test up to 3 times, open a PR with Before/After screenshots, and wait for your approval.

You never copy GitHub Actions YAML into your projects. One central private runner repo handles the heavy testing.

---

## 30-second demo

```text
You:    /start
Sentinel: Connect GitHub → [Authorize]

You:    /repos
Sentinel: my-shop [Scan] [Watch]

You:    /scan my-shop main
Sentinel: [1/4] Cloning... → [4/4] Analyzing...

Sentinel: 📸 [Photo album: 6 screenshots]
Sentinel: 🚨 2 issues found. Fix?
Sentinel: [One-Tap Fix] [Fix #1] [Ignore]

You:    [One-Tap Fix]
Sentinel: ✅ PR opened: https://github.com/you/my-shop/pull/42
Sentinel: [Approve & Merge] [View Diff] [Close]
```

---

## How it works (3 pieces)

```
┌─────────────┐      ┌──────────────────┐      ┌─────────────────┐
│   Telegram  │      │   Cloudflare     │      │   GitHub        │
│   (remote)  │─────▶│   Worker (brain) │─────▶│   Actions       │
│             │      │   (D1 + KV + AI) │      │   (workshop)    │
└─────────────┘      └──────────────────┘      └─────────────────┘
```

1. **Telegram** — your remote control. Commands, buttons, photos, voice notes.
2. **Cloudflare Worker** — the fast brain. Remembers your watchlist, encrypted credentials, scan state, and PR approvals. Never does heavy testing itself.
3. **GitHub Actions (central Runner Repo)** — a temporary workshop that appears for ~10 minutes, clones your code, runs tests, takes screenshots, opens a PR, then disappears.

**You + build agent:** functionality, commands, testing logic, photos, fixes.  
**Your friend:** deploys the Worker, pushes D1 tables, sets up GitHub App + Runner Repo secrets.

---

## Telegram commands

| Command | What it does |
|---------|-------------|
| `/start` | Onboarding + one-click GitHub authorization |
| `/repos` | List your repos with Scan / Watch buttons |
| `/scan <repo> [branch]` | Run an immediate deep scan |
| `/scan <url>` | Scan a live staging or preview URL |
| `/watch <repo>` | Add repo to autopilot (push / PR / daily) |
| `/unwatch <repo>` | Remove from automated scanning |
| `/watchlist` | View watched repos and toggle rules |
| `/quiet <on\|off>` | Silent watchlist scans unless an issue is found |
| `/vault` | View, update, or wipe saved test credentials |
| `/auth <repo>` | Set login credentials for a repo (message auto-deleted) |
| `/mocks <repo>` | Configure API mocking rules |
| `/rules <repo>` | Set custom testing instructions |
| `/status` | Running sandboxes, queue, open PRs awaiting approval |
| `/history [repo]` | Last 10 scan reports with PR links |
| `/cancel` | Abort a running scan or fix job |
| `/help` | Tips and troubleshooting |

---

## Tech stack

| Layer | Technology |
|-------|-----------|
| Bot | TypeScript, grammY + `cloudflare-mod`, Telegram webhook |
| Brain | Cloudflare Workers + Hono, D1 (relational), KV (vault), Queues/Cron |
| AI | Workers AI `@cf/openai/whisper` for voice notes |
| Runner | GitHub Actions central repo (`ubuntu-latest`), Playwright Chromium, schemathesis, Prism 5 |
| Auth | GitHub App JWT → installation token, cached in KV |
| Artifacts | `upload-artifact@v4`, screenshots forwarded to Telegram |

---

## Repository layout

```
spec/
  PRD.md                    # Product specification (this repo's contract)
  HANDOFF.md                # Deploy-only guide for your friend
  IMPLEMENTATION_PLAN.md    # Phased build plan derived from the specs
README.md           # You are here
src/                # Cloudflare Worker source (brain): telegram/, github, db, vault, runner, fix
migrations/         # D1 schema (additive only in v1)
.runner/            # Central runner workflow + scripts (copied into sentinel-runner repo)
tests/              # vitest unit/integration tests
.wrangler/          # Local dev config
.gitignore
LICENSE
```

Implementation status: Phases 0–6 of `spec/IMPLEMENTATION_PLAN.md` are implemented (Worker, vault, Telegram commands, GitHub App client, runner scripts/workflow, fix loop, CI). Remaining before go-live is the infra track in `spec/HANDOFF.md` §6: real D1/KV ids in `wrangler.jsonc`, Worker secrets, GitHub App creation, the `sentinel-runner` repo + `sentinel-e2e` environment, then `wrangler deploy` + Telegram `setWebhook`.

---

## Local development (you)

1. Clone the repo.
2. `npx wrangler dev` — runs the Worker locally for Telegram webhook testing.
3. `npm test` — vitest for routes, vault crypto, HMAC verification.
4. `act` — test GitHub Actions runner locally (recon + screenshots).

Your friend handles `wrangler deploy`, D1 migrations, KV creation, and GitHub App setup. See [`spec/HANDOFF.md`](spec/HANDOFF.md).

---

## Commit style

Conventional Commits, no co-authors, batched by logical change:

```
feat(worker): telegram webhook + live progress card
feat(runner): workflow_dispatch + correlation + callback
fix(vault): auto-delete secret messages after 48h
docs(handoff): friend deploy-only guide
```

Keep the total commit count under 25 for the initial release.

---

## License

MIT